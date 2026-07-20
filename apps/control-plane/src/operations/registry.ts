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
import { diffAppSource } from "../apps/source-diff.js";
import { getAppLogs } from "../apps/get-app-logs.js";
import { getTenantAiUsageMetrics } from "../apps/tenant-ai-usage-metrics.js";
import { getTenantQuotaUsage } from "../apps/tenant-quota.js";
import { getPlatformOverview } from "../apps/platform-overview.js";
import { queryAppDatabase } from "../apps/query-app-database.js";
import type { ControlPlaneHono } from "../http/auth.js";
import { getCaller, getDiagnostics, getRepository } from "../http/auth.js";
import { type JsonResult, parseJsonBody, validationError } from "../http/json.js";
import type { CallerContext } from "../identity.js";
import { logger } from "../util/logger.js";
import type { OperationDiagnostics } from "../util/diagnostics.js";
import { approveBuild } from "../orchestrator/approve-build.js";
import {
  findBuildAttemptBySource,
  getBuildSessionSnapshot,
  getCurrentBuildForApp,
  listAppPolicyDecisions,
  listAppVersions,
} from "../orchestrator/build-queries.js";
import { enqueueMockArtifactsPush } from "../orchestrator/enqueue-mock-artifacts-push.js";
import { simulateSourcePush } from "../builds/start-build.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";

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
// and `env` carries Cloudflare bindings. Handlers may accept a subset (e.g. read
// operations that ignore `request`/`env`).
type OperationHandler<Request> = (input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: Request;
  diagnostics: OperationDiagnostics;
  env: unknown;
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
};

// Mounts `POST /operations/<id>` for every catalog entry with the shared
// validate -> dispatch -> respond wrapper. Identity and the request-scoped
// repository come from the context (set by the auth/repository middlewares),
// never from the request body.
export function registerOperations(app: ControlPlaneHono): void {
  for (const id of Object.keys(operationHandlers) as OperationId[]) {
    const entry = operationCatalog[id];
    // The loop cannot prove the correlated id->handler relationship to the type
    // checker, so erase the request type here. The `operationHandlers` mapped
    // type above already guarantees each handler matches its schema.
    const handler = operationHandlers[id] as OperationHandler<unknown>;

    app.post(`/operations/${id}`, async (context) => {
      // Stamp the operation id onto the wide event for the canonical log line.
      const event = context.get("wideEvent");
      event?.set({ operation: id });

      // Default missing/invalid bodies to {} so operations with empty request
      // contracts (listApps, listTemplates) behave as the former routes did:
      // they ignored the body entirely.
      const payload = (await parseJsonBody(context.req.raw)) ?? {};
      const requestResult = entry.requestSchema.safeParse(payload);

      if (!requestResult.success) {
        event?.set({ status: 400 });
        return context.json(validationError(requestResult.error.issues), 400);
      }

      const executionCtx = getOptionalExecutionContext(context);
      try {
        const result = await handler({
          repository: getRepository(context),
          caller: getCaller(context),
          request: requestResult.data,
          diagnostics: getDiagnostics(context),
          env: context.env,
          ...(executionCtx !== undefined ? { executionCtx } : {}),
        });

        event?.set({ status: result.status });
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
