import { listTemplatesResponseSchema } from "@gda/contracts";
import { type OperationId, operationCatalog } from "@gda/operations";
import { listTemplates } from "@gda/template-registry";
import type { z } from "zod";
import {
  createApp,
  getAppDeploymentInstructions,
  listApps,
  mintSourceRepositoryCredential,
  prepareSourceRepository,
} from "../apps/application-manager.js";
import { archiveApp } from "../apps/archive/archive-app.js";
import { diffAppSource } from "../apps/source-diff.js";
import { getAppLogs } from "../apps/get-app-logs.js";
import { getAppConfig } from "../apps/get-app-config.js";
import { getTenantAiUsageMetrics } from "../apps/tenant-ai-usage-metrics.js";
import { getTenantQuotaUsage } from "../apps/tenant-quota.js";
import { getPlatformOverview } from "../apps/platform-overview.js";
import { queryAppDatabase } from "../apps/query-app-database.js";
import type { ControlPlaneHono } from "./auth.js";
import { getCaller, getDiagnostics, getRepository, getServices } from "./auth.js";
import { type JsonResult, parseJsonBody, validationError } from "./json.js";
import type { CallerContext } from "../identity.js";
import { logger } from "../lib.js";
import type { OperationDiagnostics } from "../diagnostics.js";
import { approveBuild } from "../builds/approve-build.js";
import {
  findBuildAttemptBySource,
  getBuildSessionSnapshot,
  getCurrentBuildForApp,
  listAppPolicyDecisions,
  listAppVersions,
} from "../builds/build-queries.js";
import { enqueueMockArtifactsPush } from "../builds/enqueue-mock-artifacts-push.js";
import { simulateSourcePush } from "../builds/start-build.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import type { Services } from "../compose.js";

/**
 * Operation registry: the Worker-bound half of the operation catalog.
 *
 * The shared `@gda/operations` catalog declares which operations exist, their
 * request/response contracts, and how non-HTTP surfaces present them. Here we
 * bind each operation id to its request handler and generate the HTTP routes,
 * replacing the per-resource route modules and their repeated
 * parse -> validate -> getCaller -> service -> respond boilerplate.
 *
 * The single source of "what operations exist" is the catalog; the
 * `operationHandlers` mapped type below forces a handler for every catalog id and
 * ties each handler's request type to that operation's request schema.
 */

// Every operation handler shares this shape; the auth/repository middlewares
// supply `caller`/`repository`, the generator supplies the validated `request`,
// and `services` carries all resolved Cloudflare bindings. Handlers may accept a
// subset (e.g. read operations that ignore `request`/`services`).
type OperationHandler<Request> = (input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: Request;
  diagnostics: OperationDiagnostics;
  services: Services;
  executionCtx?: { waitUntil(promise: Promise<unknown>): void };
}) => JsonResult | Promise<JsonResult>;

// listTemplates has no service of its own: it returns the platform-owned catalog
// directly. Wrapped here so it fits the uniform handler shape.
function listTemplatesOperation(): JsonResult {
  return { status: 200, body: listTemplatesResponseSchema.parse(listTemplates()) };
}

// Requires exactly one handler per catalog id, each typed to that operation's
// request contract. Missing or mistyped handlers are compile errors.
type OperationHandlers = {
  [Id in OperationId]: OperationHandler<
    z.infer<(typeof operationCatalog)[Id]["requestSchema"]>
  >;
};

const operationHandlers: OperationHandlers = {
  listTemplates: listTemplatesOperation,
  listApps,
  createApp,
  archiveApp,
  getAppDeploymentInstructions,
  prepareSourceRepository,
  mintSourceRepositoryCredential,
  simulateSourcePush,
  queryAppDatabase,
  findBuildAttemptBySource,
  getCurrentBuildForApp,
  getPlatformOverview,
  approveBuild,
  getBuildSessionSnapshot,
  enqueueMockArtifactsPush,
  listAppPolicyDecisions,
  listAppVersions,
  diffAppSource,
  getTenantQuotaUsage,
  getTenantAiUsageMetrics,
  getAppLogs,
  getAppConfig,
};

// Mounts `POST /operations/<id>` for every catalog entry with the shared
// validate -> dispatch -> respond wrapper. Identity and the request-scoped
// repository come from the context (set by the auth/repository middlewares),
// never from the request body.
export function registerOperations(app: ControlPlaneHono): void {
  for (const id of Object.keys(operationCatalog) as OperationId[]) {
    const entry = operationCatalog[id];
    // The loop cannot prove the correlated id->handler relationship to the type
    // checker, so erase the request type here. The `operationHandlers` mapped
    // type above already guarantees each handler matches its schema.
    const handler = operationHandlers[id] as OperationHandler<unknown>;

    app.post(`/operations/${id}`, async (context) => {
      // Stamp the operation id onto the wide event for the canonical log line.
      const event = context.get("wideEvent");
      event?.set({ operation: id });

      const payloadResult = await parseJsonBody(context.req.raw);
      if (!payloadResult.success) {
        event?.set({ status: 400 });
        return context.json(
          validationError([{ path: [], message: "request body must be valid JSON" }]),
          400,
        );
      }

      const requestResult = entry.requestSchema.safeParse(payloadResult.data);

      if (!requestResult.success) {
        event?.set({ status: 400 });
        return context.json(validationError(requestResult.error.issues), 400);
      }

      const executionCtx = getOptionalExecutionContext(context);
      try {
        // Services were composed once per request by the repository middleware
        // and stored on the context. Handlers read them via getServices.
        const services = getServices(context);

        const result = await handler({
          repository: getRepository(context),
          caller: getCaller(context),
          request: requestResult.data,
          diagnostics: getDiagnostics(context),
          services,
          ...(executionCtx !== undefined ? { executionCtx } : {}),
        });

        event?.set({ status: result.status });
        if (result.status >= 200 && result.status < 300) {
          // The HTTP seam enforces the catalog response contract even when a
          // service forgets to validate its own successful result.
          return context.json(entry.responseSchema.parse(result.body), result.status);
        }

        return context.json(result.body, result.status);
      } catch (error) {
        // Log unhandled exceptions with full request context so the error is
        // visible instead of disappearing into a bare 500. The wide event
        // emits with status: 500 after this rethrow.
        event?.set({ status: 500 });
        logger.error("operation handler threw", {
          error: error instanceof Error ? error : new Error(String(error)),
          why: "Unhandled exception in operation handler",
        });
        throw error;
      }
    });
  }
}

// Hono test requests may not carry a Workers ExecutionContext; reading the
// accessor throws in that environment, while deployed Workers provide it.
function getOptionalExecutionContext(context: {
  executionCtx?: { waitUntil(promise: Promise<unknown>): void };
}): { waitUntil(promise: Promise<unknown>): void } | undefined {
  try {
    return context.executionCtx;
  } catch {
    return undefined;
  }
}
