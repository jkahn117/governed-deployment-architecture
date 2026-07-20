import { Metrics, MetricUnit } from "@workers-powertools/metrics";
import { AnalyticsEngineBackend } from "@workers-powertools/metrics/analytics-engine";
import {
  appRouteResolutionResponseSchema,
  appSlugSchema,
} from "@gda/contracts";

const METRICS_NAMESPACE = "governed-deployment";
const METRICS_SERVICE_NAME = "app-router";
const USER_WORKER_DISPATCH_TIMEOUT_MS = 10_000;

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
    const url = new URL(request.url);
    // Subdomain-per-app routing: the slug is the leftmost hostname label
    // (`<slug>.<operator-host>`). The full request path is served through to
    // the User Worker unchanged (no `/apps/<slug>` prefix rewrite), so apps own
    // their root path and emit correct asset/link URLs.
    const route = parseAppHost(url.hostname, env.APP_HOST_SUFFIX);
    const routePath = url.pathname;

    if (route === undefined) {
      return respondWithMetrics(
        request,
        env,
        ctx,
        startTime,
        new Response("not found", { status: 404 }),
        {
          appSlug: "unknown",
          scriptName: "unknown",
          routePath: url.pathname,
          outcome: "invalid-route",
        },
      );
    }

    const routeResolution = await resolveRoute(
      env.APP_DIRECTORY as AppDirectoryService,
      route.slug,
    );

    if (routeResolution.status === "not-found") {
      return respondWithMetrics(
        request,
        env,
        ctx,
        startTime,
        new Response("app not found", { status: 404 }),
        {
          appSlug: route.slug,
          scriptName: "unknown",
          routePath: routePath,
          outcome: "app-not-found",
        },
      );
    }

    if (routeResolution.status === "unavailable") {
      return respondWithMetrics(
        request,
        env,
        ctx,
        startTime,
        new Response("app directory unavailable", { status: 502 }),
        {
          appSlug: route.slug,
          scriptName: "unknown",
          routePath: routePath,
          outcome: "app-directory-unavailable",
        },
      );
    }

    const userWorker = env.USER_WORKERS.get(routeResolution.scriptName);
    // Serve the full original path through. Subdomain routing does not strip a
    // path prefix, so the User Worker sees its real public path.
    const dispatchStartedAt = performance.now();

    try {
      const response = await fetchUserWorkerWithTimeout(userWorker, request);
      const routedResponse = withDispatchDebugHeaders(response, {
        appSlug: route.slug,
        scriptName: routeResolution.scriptName,
        routePath: routePath,
        dispatchMs: performance.now() - dispatchStartedAt,
      });

      return respondWithMetrics(request, env, ctx, startTime, routedResponse, {
        appSlug: route.slug,
        scriptName: routeResolution.scriptName,
        routePath: routePath,
        outcome: response.status === 504 ? "dispatch-timeout" : "dispatched",
      });
    } catch (error) {
      const response = withDispatchDebugHeaders(
        new Response("user worker dispatch failed", { status: 502 }),
        {
          appSlug: route.slug,
          scriptName: routeResolution.scriptName,
          routePath: routePath,
          dispatchMs: performance.now() - dispatchStartedAt,
        },
      );

      return respondWithMetrics(request, env, ctx, startTime, response, {
        appSlug: route.slug,
        scriptName: routeResolution.scriptName,
        routePath: routePath,
        outcome: "dispatch-error",
      });
    }
  },
};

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

type RouterMetricContext = {
  appSlug: string;
  scriptName: string;
  routePath: string;
  outcome: string;
};

type RouterMetricEvent = RouterMetricContext & {
  status: number;
  contentType: string;
};

// Returns the original response after queueing telemetry so routing behavior stays
// unchanged while the prototype collects app-level and platform-level metrics.
function respondWithMetrics(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  startTime: number,
  response: Response,
  metricContext: RouterMetricContext,
): Response {
  emitAppRouterMetrics(request, env, ctx, startTime, {
    ...metricContext,
    status: response.status,
    contentType: response.headers.get("content-type")?.split(";")[0] ?? "unknown",
  });

  return response;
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
  event: RouterMetricEvent,
): void {
  const metrics = new Metrics({
    namespace: METRICS_NAMESPACE,
    serviceName: METRICS_SERVICE_NAME,
  });
  const statusClass = `${String(Math.floor(event.status / 100))}xx`;
  const dimensions = {
    app_slug: event.appSlug,
    script_name: event.scriptName,
    route_path: event.routePath,
    method: request.method,
    status: String(event.status),
    status_class: statusClass,
    outcome: event.outcome,
    content_type: event.contentType,
  };

  metrics.setBackend(new AnalyticsEngineBackend({ binding: env.APP_ROUTER_METRICS }));
  metrics.addMetric("requests", MetricUnit.Count, 1, dimensions);
  metrics.addMetric(
    "requestLatency",
    MetricUnit.Milliseconds,
    Math.max(0, performance.now() - startTime),
    dimensions,
  );

  if (event.status >= 500) {
    metrics.addMetric("errors", MetricUnit.Count, 1, dimensions);
  }

  if (isPageView(request, event)) {
    metrics.addMetric("pageViews", MetricUnit.Count, 1, dimensions);
  }

  ctx.waitUntil(metrics.flush());
}

// Page views are successful HTML navigations through tenant apps, not asset or
// API requests. Unique paths can be queried from route_path on pageViews.
function isPageView(request: Request, event: RouterMetricEvent): boolean {
  return (
    request.method === "GET" &&
    event.outcome === "dispatched" &&
    event.status < 400 &&
    event.contentType.toLowerCase() === "text/html"
  );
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
  | { status: "not-found" }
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
      return { status: "not-found" };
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
  } catch {
    return { status: "unavailable" };
  }
}
