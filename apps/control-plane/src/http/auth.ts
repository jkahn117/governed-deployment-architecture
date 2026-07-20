import type { Hono, MiddlewareHandler } from "hono";
import type { WideEventVariables } from "@workers-powertools/hono/logger";
import { type CallerContext, resolveCallerContext } from "../identity.js";
import { errorBody } from "./json.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";
import type { OperationDiagnostics } from "../util/diagnostics.js";

/**
 * Authentication wiring for the control-plane HTTP API.
 *
 * The middleware resolves a trustworthy {@link CallerContext} once per request
 * (verifying the Cloudflare Access token, or dev headers locally) and stores it
 * on the Hono context. Route handlers then read identity via {@link getCaller}
 * instead of trusting the request body. Requests that cannot be authenticated
 * are rejected before any service logic runs.
 *
 * A companion middleware resolves the {@link ControlPlaneRepository} from the
 * request `env` and stores it on the context (Step 3). The repository is backed
 * by a shared-store Durable Object that needs `env`, which is only available per
 * request, so handlers read it via {@link getRepository} instead of a value
 * injected at app construction time.
 */

// Resolves the per-request repository from the Worker env (the shared-store DO).
export type ControlPlaneRepositoryResolver = (env: unknown) => ControlPlaneRepository;

// Hono variable map: authenticated routes can read the caller and the repository.
// WideEventVariables (added by injectLogger middleware) gives handlers typed
// access to the request-scoped wide event for canonical log line enrichment.
export type ControlPlaneVariables = {
  caller: CallerContext;
  diagnostics: OperationDiagnostics;
  repository: ControlPlaneRepository;
} & WideEventVariables;

// Typed Hono app/router so `context.get("caller")` is known to handlers.
export type ControlPlaneHono = Hono<{ Variables: ControlPlaneVariables }>;

// Middleware that authenticates the request and attaches the caller context.
export function createAuthMiddleware(): MiddlewareHandler<{
  Variables: ControlPlaneVariables;
}> {
  return async (context, next) => {
    const resolution = await resolveCallerContext({
      request: context.req.raw,
      env: context.env,
    });

    if (!resolution.ok) {
      return context.json(errorBody(resolution.message), resolution.status);
    }

    context.set("caller", resolution.caller);

    // Stamp caller identity onto the wide event so the canonical log line
    // includes tenantId and actorId for every authenticated request.
    context.get("wideEvent")?.set({
      tenantId: resolution.caller.tenantId,
      actorId: resolution.caller.actorId,
    });

    await next();
    return undefined;
  };
}

// Reads the caller that the auth middleware guaranteed to be present.
export function getCaller(context: { get(key: "caller"): CallerContext }): CallerContext {
  return context.get("caller");
}

// Reads observability-only metadata attached at the HTTP boundary.
export function getDiagnostics(
  context: { get(key: "diagnostics"): OperationDiagnostics },
): OperationDiagnostics {
  return context.get("diagnostics");
}

// Middleware that resolves the request-scoped repository and attaches it so
// every governed handler shares one store instance per request.
export function createRepositoryMiddleware(
  resolveRepository: ControlPlaneRepositoryResolver,
): MiddlewareHandler<{ Variables: ControlPlaneVariables }> {
  return async (context, next) => {
    context.set("repository", resolveRepository(context.env));
    await next();
  };
}

// Reads the repository that the repository middleware attached for this request.
export function getRepository(
  context: { get(key: "repository"): ControlPlaneRepository },
): ControlPlaneRepository {
  return context.get("repository");
}
