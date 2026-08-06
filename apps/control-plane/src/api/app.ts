import { Hono, type MiddlewareHandler } from "hono";

import { createHttpDiagnostics } from "../diagnostics.js";
import { logger } from "../lib.js";
import {
  type ControlPlaneHono,
  type ControlPlaneRepositoryResolver,
  type ControlPlaneVariables,
  createAuthMiddleware,
  createRepositoryMiddleware,
} from "./auth.js";
import { handleControlPlaneMcpRequest } from "./mcp.js";
import { registerOperations } from "./registry.js";

/**
 * Hono HTTP shell for the governed deployment control plane prototype.
 *
 * This module only assembles the route graph. Every governed `/operations/<id>`
 * route is generated from the shared `@gda/operations` catalog by
 * `registerOperations` (one validate -> service -> respond wrapper, no per-route
 * boilerplate); the policy/persistence/side-effect sequencing lives in the
 * Application Manager and Build Orchestrator services those handlers call. Two
 * middlewares run on every governed `/operations/*` route: the auth middleware
 * resolves the trusted caller, and the repository middleware composes all
 * Cloudflare bindings into Services (calling `compose(env)` once per request)
 * and attaches them to the context. The optional `resolveRepository` parameter
 * overrides the repository for test injection; in production, `compose(env)`
 * resolves the repository from the shared-store Durable Object binding.
 */

export function createControlPlaneApp(
  resolveRepository?: ControlPlaneRepositoryResolver,
): ControlPlaneHono {
  const controlPlane: ControlPlaneHono = new Hono<{ Variables: ControlPlaneVariables }>();

  // Health stays public; every governed operation must authenticate first and
  // then resolve its request-scoped repository. The logger middleware runs on
  // all routes (including health/MCP) so every request gets a correlation ID
  // and a canonical log line with duration_ms.
  controlPlane.get("/health", (context) => {
    return context.json({ ok: true });
  });
  controlPlane.use("*", createLoggerMiddleware());
  controlPlane.use("/operations/*", createAuthMiddleware());
  controlPlane.use("/operations/*", createRepositoryMiddleware(resolveRepository));

  // All governed operations (templates, apps, source repos, builds, and the
  // Artifacts push shim) are generated from the shared catalog.
  registerOperations(controlPlane);

  // Exposes the governed operations as an MCP server co-located with the
  // control plane.
  controlPlane.all("/mcp", async (context) => {
    const honoContext = context as typeof context & { executionCtx?: ExecutionContext };

    return handleControlPlaneMcpRequest({
      controlPlane: controlPlane,
      request: context.req.raw,
      env: context.env,
      executionCtx: honoContext.executionCtx,
    });
  });

  return controlPlane;
}

// Logger middleware: enriches the logger with correlation ID + CF properties
// per request and creates a request-scoped wide event. Wraps the same logic as
// @workers-powertools/hono's injectLogger, but guards c.executionCtx access
// because Hono test requests (app.request()) don't have a Workers ExecutionContext
// and the getter throws. TODO: replace with injectLogger once the upstream
// ExecutionContext handling is fixed.
function createLoggerMiddleware(): MiddlewareHandler<{ Variables: ControlPlaneVariables }> {
  return async (context, next) => {
    logger.resetContext();
    const diagnostics = createHttpDiagnostics(context.req.raw);
    context.set("diagnostics", diagnostics);

    // ExecutionContext is only available in the Workers runtime, not in Hono's
    // test app.request() helper. Guard the access so tests work.
    let executionCtx: unknown;
    try {
      executionCtx = context.executionCtx;
    } catch {
      // No ExecutionContext available (test environment).
    }

    logger.addContext(
      context.req.raw,
      executionCtx as Parameters<typeof logger.addContext>[1],
      context.env as Record<string, unknown>,
    );
    logger.appendTemporaryKeys({ correlationId: diagnostics.correlationId });

    // Create the request-scoped wide event for the canonical log line. Use the
    // concrete URL path: in global middleware Hono's routePath is still `/*`,
    // which makes every operation log look identical in Observability.
    const eventPath = new URL(context.req.url).pathname;
    const event = logger.createEvent(`${context.req.method} ${eventPath}`);
    event.set({ correlationId: diagnostics.correlationId });
    context.set("wideEvent", event);

    try {
      await next();
      if (!event.isEmitted) {
        event.set({ status: context.res.status });
        event.emit();
      }
    } finally {
      logger.clearTemporaryKeys();
    }
  };
}
