/**
 * Cloudflare Worker entry point for the dashboard.
 *
 * Thin delegate to vinext's App Router handler. We keep this in-repo (rather than
 * pointing wrangler `main` at `vinext/server/app-router-entry` directly) so the
 * dashboard owns its `Env` shape — notably the `CONTROL_PLANE` service binding,
 * which server components read via `import { env } from "cloudflare:workers"`.
 * No image-optimization branch: the prototype serves its only SVG asset directly.
 *
 * Wide-event logging: this is a vanilla Worker (no Hono), so it uses the
 * @workers-powertools/logger directly — resetContext → addContext → createEvent
 * → emit — to produce one canonical log line per request (see ADR-0008, applied
 * here the same way the app-router does). The event carries the request
 * signature (method + path) as its message, with tenantId/actorId (mirroring the
 * control-plane auth middleware), outcome, status, cache, and durationMs as
 * structured fields so dashboard requests are queryable in Workers Observability.
 */
import { Logger } from "@workers-powertools/logger";
import handler from "vinext/server/app-router-entry";

import {
  consumeRequestCacheStatus,
  decodeAccessJwtSubject,
  runWithRequestStore,
} from "@/lib/server-cache";

// Singleton logger for the dashboard Worker. The fetch handler calls
// resetContext()/addContext() per request to enrich with a correlation ID
// (extracted from x-request-id / x-correlation-id / cf-ray, or auto-generated)
// and CF properties (colo, country, asn). Each request then creates a wide
// event that emits a single canonical log line with duration_ms on completion.
const logger = new Logger({
  serviceName: "gda-dashboard",
  logLevel: "INFO",
  persistentKeys: { system: "gda" },
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Wrap the request in a per-request AsyncLocalStorage store carrying ctx
    // (so the cache layer can ctx.waitUntil the populate — read-through,
    // non-blocking — without ctx threaded through every server component) and
    // the per-request cache-hit flag (for the wide event's `cache` field).
    return runWithRequestStore(ctx, () => handleRequest(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;

async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const startTime = performance.now();
  // resetContext() prevents correlation IDs and temporary keys from leaking
  // between requests on this vanilla Worker (no Hono middleware to do it).
  logger.resetContext();
  // The generated Env interface has no index signature; addContext reads
  // runtime env vars (log level overrides) by key, so cast to the expected
  // shape rather than tightening the generated binding types.
  logger.addContext(request, ctx, env as unknown as Record<string, unknown>);

  const url = new URL(request.url);
  const routePath = url.pathname;

  // One wide event per request. The message is the request signature
  // (`${method} ${path}`) so each log line is self-describing and groupable by
  // route without expanding fields (mirrors the control-plane's
  // `${method} ${eventPath}` convention). outcome/status/cache/duration land as
  // structured fields, stamped in finalize.
  const event = logger.createEvent(`${request.method} ${routePath}`);

  // Stamp caller identity (tenantId/actorId) onto the wide event, mirroring the
  // control plane's auth middleware (auth.ts). Dev headers take precedence
  // (matches the cache layer's getTenantId), then the Access JWT subject is
  // decoded to `tenant_${sub}` / `actor_${sub}` — exactly what the control
  // plane's deriveCallerFromSubject produces. Email is intentionally not logged
  // (PII); the control plane doesn't either.
  stampCallerIdentity(event, request);

  const agentProxyResponse = await proxyBuildSessionAgentRequest(request, env);

  if (agentProxyResponse !== undefined) {
    event.set({ outcome: "agent-proxy", status: agentProxyResponse.status });
    return finalize(startTime, agentProxyResponse, event);
  }

  try {
    const response = await handler.fetch(request, env, ctx);
    event.set({ outcome: "handled", status: response.status });
    return finalize(startTime, response, event);
  } catch (error) {
    logger.error("vinext handler threw", {
      error: error instanceof Error ? error : new Error(String(error)),
      why: "The vinext App Router entry threw before returning a response",
    });
    event.set({ outcome: "handler-error", status: 500 });
    return finalize(startTime, new Response("internal error", { status: 500 }), event);
  }
}

// Stamps tenantId and actorId onto the wide event, mirroring the control
// plane's auth middleware. Dev headers (`x-gda-tenant-id` / `x-gda-actor-id`)
// take precedence; otherwise both are derived from the Access JWT subject as
// `tenant_${sub}` / `actor_${sub}` (identity.ts deriveCallerFromSubject). No-op
// when neither is available (e.g. unauthenticated asset request).
function stampCallerIdentity(event: ReturnType<Logger["createEvent"]>, request: Request): void {
  const devTenantId = request.headers.get("x-gda-tenant-id");
  const devActorId = request.headers.get("x-gda-actor-id");
  if (devTenantId !== null || devActorId !== null) {
    event.set({
      tenantId: devTenantId ?? undefined,
      actorId: devActorId ?? undefined,
    });
    return;
  }
  const token = request.headers.get("cf-access-jwt-assertion");
  if (token !== null) {
    const subject = decodeAccessJwtSubject(token);
    if (subject !== undefined) {
      event.set({ tenantId: `tenant_${subject}`, actorId: `actor_${subject}` });
    }
  }
}

// Emits the canonical wide event (with duration_ms) and returns the response.
// Centralizing this ensures every code path — including the agent proxy branch
// and the handler-error branch — emits exactly one log line per request.
function finalize(
  startTime: number,
  response: Response,
  event: ReturnType<Logger["createEvent"]>,
): Response {
  // Stamp the per-request cache outcome: "HIT" if any cached read was served
  // from the Cache API this request, "MISS" otherwise. Read from the
  // per-request AsyncLocalStorage store (no reset needed — each request gets
  // its own store via runWithRequestStore).
  event.set({ cache: consumeRequestCacheStatus() });
  event.set({ durationMs: Math.round(performance.now() - startTime) });
  event.emit();
  return response;
}

// Same-origin proxy for live build-session Agent WebSockets. The browser cannot
// attach the dashboard's forwarded Access/dev identity headers to a direct
// control-plane WebSocket, so only this Agent route is relayed over the service
// binding where the control plane still performs the authoritative auth check.
async function proxyBuildSessionAgentRequest(
  request: Request,
  env: Env,
): Promise<Response | undefined> {
  const url = new URL(request.url);

  if (!url.pathname.startsWith("/agents/build-sessions/")) {
    return undefined;
  }

  const controlPlaneUrl = new URL(request.url);
  controlPlaneUrl.protocol = "https:";
  controlPlaneUrl.hostname = "control-plane";
  controlPlaneUrl.port = "";

  return env.CONTROL_PLANE.fetch(new Request(controlPlaneUrl, request));
}
