import type { Hono, MiddlewareHandler } from "hono";
import type { WideEventVariables } from "@workers-powertools/hono/logger";
import { type CallerContext, resolveCallerContext } from "../identity.js";
import { errorBody } from "./json.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import type { OperationDiagnostics } from "../diagnostics.js";
import { compose, type Services } from "../compose.js";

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

// Hono variable map: authenticated routes can read the caller, the composed
// services, and the request-scoped repository. WideEventVariables (added by
// injectLogger middleware) gives handlers typed access to the request-scoped
// wide event for canonical log line enrichment.
export type ControlPlaneVariables = {
  caller: CallerContext;
  diagnostics: OperationDiagnostics;
  services: Services;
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

// Middleware that composes all Cloudflare bindings into Services once per
// request and attaches them to the context. The optional resolver overrides
// services.repository for test injection (tests that supply a custom in-memory
// repository). After this middleware, handlers read services via getServices
// instead of reaching into env or bindings.ts.
export function createRepositoryMiddleware(
  resolveRepository?: ControlPlaneRepositoryResolver,
): MiddlewareHandler<{ Variables: ControlPlaneVariables }> {
  return async (context, next) => {
    const services = await compose(context.env);
    if (services === undefined) {
      return context.json(errorBody("control plane services could not be resolved"), 503);
    }

    // Test injection: override the repository with the custom resolver's
    // result so tests can supply their own in-memory store.
    const repository = resolveRepository !== undefined
      ? resolveRepository(context.env)
      : services.repository;

    context.set("services", services);
    context.set("repository", repository);
    await next();
  };
}

// Reads the composed Services that the repository middleware attached for this request.
export function getServices(
  context: { get(key: "services"): Services },
): Services {
  return context.get("services");
}

// Reads the repository that the repository middleware attached for this request.
export function getRepository(
  context: { get(key: "repository"): ControlPlaneRepository },
): ControlPlaneRepository {
  return context.get("repository");
}
