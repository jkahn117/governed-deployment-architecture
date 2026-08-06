import { appRouteResolutionResponseSchema, appSlugSchema } from "@gda/contracts";
import { Logger } from "@workers-powertools/logger";
import { Metrics, MetricUnit } from "@workers-powertools/metrics";
import { AnalyticsEngineBackend } from "@workers-powertools/metrics/analytics-engine";

const METRICS_NAMESPACE = "governed-deployment";
const METRICS_SERVICE_NAME = "app-router";
const USER_WORKER_DISPATCH_TIMEOUT_MS = 10_000;

// Singleton logger for the app-router Worker. The fetch handler calls
// addContext() per request to enrich with a correlation ID (extracted from
// x-request-id / x-correlation-id / cf-ray, or auto-generated) and CF
// properties (colo, country, asn). Each request then creates a wide event
// that accumulates routing context and emits a single canonical log line
// with duration_ms on completion. See ADR-0008 for the pattern (applied here
// to the app-router, a vanilla Worker, using createEvent() directly rather
// than the @workers-powertools/hono middleware used by the control-plane).
const logger = new Logger({
  serviceName: METRICS_SERVICE_NAME,
  logLevel: "INFO",
  persistentKeys: { system: "gda" },
});

/**
 * Subdomain-per-app router for the Workers for Platforms prototype.
 *
 * The router is intentionally tiny: it maps the request hostname label
 * (`<slug>.<operator-host>`) to a User Worker script name from the
 * control-plane app directory and dispatches through the shared WFP namespace,
 * serving the full request path through unchanged. The directory is reached over
 * a Workers service binding so app creation/deploys do not require app-router
 * redeploys.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const startTime = performance.now();
    // resetContext() prevents correlation IDs and temporary keys from leaking
    // between requests on this vanilla Worker (no Hono middleware to do it).
    logger.resetContext();
    // The generated Env interface has no index signature; addContext reads
    // runtime env vars (log level overrides) by key, so cast to the expected
    // shape rather than tightening the generated binding types.
    logger.addContext(request, ctx, env as unknown as Record<string, unknown>);

    const url = new URL(request.url);
    // Subdomain-per-app routing: the slug is the leftmost hostname label
    // (`<slug>.<operator-host>`). The full request path is served through to
    // the User Worker unchanged (no `/apps/<slug>` prefix rewrite), so apps own
    // their root path and emit correct asset/link URLs.
    const route = parseAppHost(url.hostname, env.APP_HOST_SUFFIX);
    const routePath = url.pathname;

    // One wide event per request accumulates routing context and emits a single
    // canonical log line on completion. This is the "canonical log line" pattern
    // from ADR-0008: one information-dense entry instead of scattered console
    // calls that must be correlated by timestamp guesswork.
    const event = logger.createEvent("app-router request handled");
    event.set({ method: request.method, routePath });

    if (route === undefined) {
      const response = new Response("not found", { status: 404 });
      event.set({
        appSlug: "unknown",
        scriptName: "unknown",
        outcome: "invalid-route",
        status: 404,
      });
      return finalize(request, env, ctx, startTime, response, event);
    }

    event.set({ appSlug: route.slug });

    const routeResolution = await resolveRoute(
      env.APP_DIRECTORY as AppDirectoryService,
      route.slug,
    );

    if (routeResolution.status === "not-found") {
      const response = new Response("app not found", { status: 404 });
      event.set({
        scriptName: "unknown",
        outcome: "app-not-found",
        status: 404,
        ...(routeResolution.reason !== undefined ? { notFoundReason: routeResolution.reason } : {}),
      });
      return finalize(request, env, ctx, startTime, response, event);
    }

    if (routeResolution.status === "unavailable") {
      const response = new Response("app directory unavailable", { status: 502 });
      event.set({
        scriptName: "unknown",
        outcome: "app-directory-unavailable",
        status: 502,
      });
      return finalize(request, env, ctx, startTime, response, event);
    }

    event.set({ scriptName: routeResolution.scriptName });

    const userWorker = env.USER_WORKERS.get(routeResolution.scriptName);
    // Serve the full original path through. Subdomain routing does not strip a
    // path prefix, so the User Worker sees its real public path.
    const dispatchStartedAt = performance.now();

    try {
      const response = await fetchUserWorkerWithTimeout(userWorker, request);
      const dispatchMs = performance.now() - dispatchStartedAt;
      const routedResponse = withDispatchDebugHeaders(response, {
        appSlug: route.slug,
        scriptName: routeResolution.scriptName,
        routePath: routePath,
        dispatchMs,
      });

      event.set({
        outcome: response.status === 504 ? "dispatch-timeout" : "dispatched",
        status: response.status,
        dispatchMs: Math.round(dispatchMs),
        contentType: response.headers.get("content-type")?.split(";")[0] ?? "unknown",
      });

      return finalize(request, env, ctx, startTime, routedResponse, event);
    } catch (error) {
      const dispatchMs = performance.now() - dispatchStartedAt;
      const response = withDispatchDebugHeaders(
        new Response("user worker dispatch failed", { status: 502 }),
        {
          appSlug: route.slug,
          scriptName: routeResolution.scriptName,
          routePath: routePath,
          dispatchMs,
        },
      );

      // Structured error shape gives actionable diagnostics in the log entry.
      logger.error("user worker dispatch failed", {
        error: error instanceof Error ? error : new Error(String(error)),
        why: "The WFP dispatch() to the User Worker threw before returning a response",
        fix: "Check that the promoted script name exists in the gda-production namespace and that the latest version is active",
      });

      event.set({
        outcome: "dispatch-error",
        status: 502,
        dispatchMs: Math.round(dispatchMs),
      });

      return finalize(request, env, ctx, startTime, response, event);
    }
  },
};

// Emits the canonical wide event (with duration_ms) and queues Analytics Engine
// metrics, then returns the response. Centralizing this ensures every code
// path — including early 404s and error branches — emits exactly one log line
// and one metric batch per request.
function finalize(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  startTime: number,
  response: Response,
  event: ReturnType<Logger["createEvent"]>,
): Response {
  event.emit();
  emitAppRouterMetrics(request, env, ctx, startTime, response, event);
  return response;
}

// Dispatches to the dynamically uploaded WFP User Worker, but bounds failure so
// app-router returns a debuggable 504 instead of an opaque zone-level timeout.
async function fetchUserWorkerWithTimeout(
  userWorker: Fetcher,
  request: Request,
): Promise<Response> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      userWorker.fetch(request),
      new Promise<Response>((resolve) => {
        timeoutId = setTimeout(() => {
          resolve(new Response("user worker dispatch timed out", { status: 504 }));
        }, USER_WORKER_DISPATCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

// Adds temporary routing diagnostics to every dispatched response. These headers
// identify whether public traffic reached app-router and which WFP script it used.
function withDispatchDebugHeaders(
  response: Response,
  input: { appSlug: string; scriptName: string; routePath: string; dispatchMs: number },
): Response {
  const debugResponse = new Response(response.body, response);

  debugResponse.headers.set("cache-control", "no-store");
  debugResponse.headers.set("x-gda-app-slug", input.appSlug);
  debugResponse.headers.set("x-gda-script-name", input.scriptName);
  debugResponse.headers.set("x-gda-route-path", input.routePath);
  debugResponse.headers.set("x-gda-dispatch-ms", String(Math.round(input.dispatchMs)));

  return debugResponse;
}

// Analytics Engine stores blob dimensions positionally through the powertools
// backend. Keep this literal order stable or update every dashboard SQL alias:
// blob1 namespace, blob2 service, blob3 metric_name, blob4 metric_unit,
// blob5 app_slug, blob6 script_name, blob7 route_path, blob8 method,
// blob9 status, blob10 status_class, blob11 outcome, blob12 content_type.
function emitAppRouterMetrics(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  startTime: number,
  response: Response,
  event: ReturnType<Logger["createEvent"]>,
): void {
  const metrics = new Metrics({
    namespace: METRICS_NAMESPACE,
    serviceName: METRICS_SERVICE_NAME,
  });
  const status = response.status;
  const statusClass = `${String(Math.floor(status / 100))}xx`;
  // Read context off the wide event so metrics and the canonical log line share
  // one source of truth. Defaults handle fields not set on early-exit paths.
  // Routed responses carry these values in headers written immediately before
  // finalization. Prefer them over the logger's private event storage so metric
  // dimensions remain stable across logger package versions.
  const appSlug = readHeaderOrEvent(response, "x-gda-app-slug", event, "appSlug") ?? "unknown";
  const scriptName =
    readHeaderOrEvent(response, "x-gda-script-name", event, "scriptName") ?? "unknown";
  const routePath =
    readHeaderOrEvent(response, "x-gda-route-path", event, "routePath") ?? request.url;
  const outcome = readEventKey(event, "outcome") ?? "unknown";
  const contentType = response.headers.get("content-type")?.split(";")[0] ?? "unknown";
  const dimensions = {
    app_slug: appSlug,
    script_name: scriptName,
    route_path: routePath,
    method: request.method,
    status: String(status),
    status_class: statusClass,
    outcome,
    content_type: contentType,
  };

  metrics.setBackend(new AnalyticsEngineBackend({ binding: env.APP_ROUTER_METRICS }));
  metrics.addMetric("requests", MetricUnit.Count, 1, dimensions);
  metrics.addMetric(
    "requestLatency",
    MetricUnit.Milliseconds,
    Math.max(0, performance.now() - startTime),
    dimensions,
  );

  if (status >= 500) {
    metrics.addMetric("errors", MetricUnit.Count, 1, dimensions);
  }

  if (isPageView(request, status, contentType)) {
    metrics.addMetric("pageViews", MetricUnit.Count, 1, dimensions);
  }

  ctx.waitUntil(metrics.flush());
}

// The powertools WideEvent type is not exported, so read accumulated keys back
// through a minimal structural access. This keeps metrics derived from the same
// context the canonical log line carries, avoiding a parallel context object.
function readEventKey(event: ReturnType<Logger["createEvent"]>, key: string): string | undefined {
  const stored = (event as unknown as { _data?: Record<string, unknown> })._data;
  const value = stored?.[key];
  return typeof value === "string" ? value : undefined;
}

function readHeaderOrEvent(
  response: Response,
  headerName: string,
  event: ReturnType<Logger["createEvent"]>,
  eventKey: string,
): string | undefined {
  return response.headers.get(headerName) ?? readEventKey(event, eventKey);
}

// Page views are successful HTML navigations through tenant apps, not asset or
// API requests. Unique paths can be queried from route_path on pageViews.
function isPageView(request: Request, status: number, contentType: string): boolean {
  return request.method === "GET" && status < 400 && contentType.toLowerCase() === "text/html";
}

// Resolves the app slug from the request hostname. The bare suffix host (no
// slug label) and any deeper/foreign host are not app routes.
function parseAppHost(hostname: string, appHostSuffix: string): { slug: string } | undefined {
  const suffix = `.${appHostSuffix}`;

  if (!hostname.endsWith(suffix)) {
    return undefined;
  }

  const slug = hostname.slice(0, -suffix.length);

  // Require exactly one label before the suffix and a valid slug shape.
  if (slug.length === 0 || slug.includes(".") || !appSlugSchema.safeParse(slug).success) {
    return undefined;
  }

  return { slug };
}

type RouteResolution =
  | { status: "found"; scriptName: string }
  | { status: "not-found"; reason?: string }
  | { status: "unavailable" };

type AppDirectoryService = Service;

async function resolveRoute(
  appDirectory: AppDirectoryService,
  slug: string,
): Promise<RouteResolution> {
  try {
    // Fetch is required for Workers Cache on the AppDirectoryEntrypoint (ADR-0006).
    const response = await appDirectory.fetch(
      new Request(`https://app-directory.internal/route/${encodeURIComponent(slug)}`),
    );

    if (response.status === 404) {
      // The directory returns a structured reason in the 404 body
      // (app-not-found, app-archived, missing-repository-name) so the canonical
      // log line can distinguish "never existed" from "archived" from
      // "script-name derivation mismatch" without a second round-trip.
      const reason = await readNotFoundReason(response).catch(() => undefined);
      return { status: "not-found", ...(reason !== undefined ? { reason } : {}) };
    }

    if (!response.ok) {
      return { status: "unavailable" };
    }

    const routeResolution = await response.json();

    const parseResult = appRouteResolutionResponseSchema.safeParse(routeResolution);

    if (!parseResult.success) {
      return { status: "unavailable" };
    }

    return { status: "found", scriptName: parseResult.data.scriptName };
  } catch (error) {
    logger.warn("app directory lookup failed", {
      component: "route-resolution",
      appSlug: slug,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return { status: "unavailable" };
  }
}

// Extracts the `reason` field from the directory's structured 404 body so the
// canonical log line carries the specific not-found cause. Best-effort — any
// parse failure leaves the reason unset rather than failing the route.
async function readNotFoundReason(response: Response): Promise<string | undefined> {
  const body = (await response.json()) as { error?: { reason?: unknown } };
  const reason = body?.error?.reason;
  return typeof reason === "string" ? reason : undefined;
}
