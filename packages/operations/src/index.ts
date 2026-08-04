import {
  approveBuildRequestSchema,
  approveBuildResponseSchema,
  archiveAppRequestSchema,
  archiveAppResponseSchema,
  createAppRequestSchema,
  createAppResponseSchema,
  diffAppSourceRequestSchema,
  diffAppSourceResponseSchema,
  enqueueMockArtifactsPushRequestSchema,
  enqueueMockArtifactsPushResponseSchema,
  findBuildAttemptBySourceRequestSchema,
  findBuildAttemptBySourceResponseSchema,
  getAppConfigRequestSchema,
  getAppConfigResponseSchema,
  getAppDeploymentInstructionsRequestSchema,
  getAppDeploymentInstructionsResponseSchema,
  getAppLogsRequestSchema,
  getAppLogsResponseSchema,
  getBuildSessionSnapshotRequestSchema,
  getBuildSessionSnapshotResponseSchema,
  getCurrentBuildForAppRequestSchema,
  getCurrentBuildForAppResponseSchema,
  getPlatformOverviewRequestSchema,
  getPlatformOverviewResponseSchema,
  getTenantAiUsageMetricsRequestSchema,
  getTenantAiUsageMetricsResponseSchema,
  getTenantQuotaUsageRequestSchema,
  getTenantQuotaUsageResponseSchema,
  listAppPolicyDecisionsRequestSchema,
  listAppPolicyDecisionsResponseSchema,
  listAppVersionsRequestSchema,
  listAppVersionsResponseSchema,
  listAppsRequestSchema,
  listAppsResponseSchema,
  listTemplatesRequestSchema,
  listTemplatesResponseSchema,
  mintSourceRepositoryCredentialRequestSchema,
  mintSourceRepositoryCredentialResponseSchema,
  prepareSourceRepositoryRequestSchema,
  prepareSourceRepositoryResponseSchema,
  queryAppDatabaseRequestSchema,
  queryAppDatabaseResponseSchema,
  simulateSourcePushRequestSchema,
  simulateSourcePushResponseSchema,
} from "@gda/contracts";
import { z } from "zod";

/**
 * Shared operation catalog.
 *
 * This is the single, pure list of governed control-plane operations and the one
 * place that says, per operation: its request/response contracts, whether it is
 * human-only (and therefore never exposed to the LLM), and how each non-HTTP
 * surface presents it.
 *
 * It is intentionally Worker-free: it depends only on `@gda/contracts` + Zod, so
 * the MCP adapter, the CLI, and the dashboard client can all import it without
 * pulling in control-plane app code. The Worker-bound request handlers live in
 * the control plane and are joined to this catalog there (by operation id).
 */

// Per-surface presentation for an operation exposed to the LLM as an MCP tool.
// `inputSchema` is the caller-facing shape (a Zod raw shape, consumed directly by
// the MCP SDK's registerTool); `toRequestBody` maps the validated caller input
// onto the full operation request contract, injecting platform-owned fields the
// caller must not set (e.g. `pushedRef`) and applying defaults.
export type McpToolSpec = {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  toRequestBody: (input: Record<string, unknown>) => Record<string, unknown>;
};

// Surfaces an operation is exposed on, beyond HTTP (which every operation gets).
// Absence of a key means the operation is not exposed on that surface.
export type OperationSurfaces = {
  mcp?: McpToolSpec;
};

// A single catalog entry. `requestSchema`/`responseSchema` keep their concrete
// Zod types so the control plane can infer the exact request type when binding a
// handler. `human` marks operations that only a verified human actor may call
// (e.g. build approval); such operations must never get an `mcp` spec.
export type OperationDefinition<
  RequestSchema extends z.ZodTypeAny,
  ResponseSchema extends z.ZodTypeAny,
> = {
  requestSchema: RequestSchema;
  responseSchema: ResponseSchema;
  human: boolean;
  surfaces: OperationSurfaces;
};

// Identity helper that preserves each entry's concrete schema types (a plain
// object literal would otherwise widen them and break per-handler request typing
// in the control plane).
function defineOperation<
  RequestSchema extends z.ZodTypeAny,
  ResponseSchema extends z.ZodTypeAny,
>(
  definition: OperationDefinition<RequestSchema, ResponseSchema>,
): OperationDefinition<RequestSchema, ResponseSchema> {
  return definition;
}

// Forty-character lowercase hex commit SHA; mirrors the contract's gitCommitSha.
const commitShaPattern = /^[0-9a-f]{40}$/;

// The catalog. Order here is the order surfaces iterate; it does not affect
// behavior. Operations with an `mcp` spec are LLM-exposed; simulateSourcePush,
// getCurrentBuildForApp, approveBuild (human-only), getBuildSessionSnapshot
// (used by the composite watch_build tool), and the Artifacts shim are HTTP-only.
export const operationCatalog = {
  listTemplates: defineOperation({
    requestSchema: listTemplatesRequestSchema,
    responseSchema: listTemplatesResponseSchema,
    human: false,
    surfaces: {
      mcp: {
        name: "list_templates",
        title: "List Templates",
        description:
          "List platform-owned application templates available to the current tenant. " +
          "Templates differ by kind: static-app (assets-only sites) and worker-app " +
          "(a runnable API plus UI, e.g. backed by a D1 database). Each template " +
          "version declares its own editablePaths and artifact contract, so read " +
          "those from the result before creating an app or building changedPaths.",
        inputSchema: {},
        toRequestBody: () => ({}),
      },
    },
  }),
  listApps: defineOperation({
    requestSchema: listAppsRequestSchema,
    responseSchema: listAppsResponseSchema,
    human: false,
    surfaces: {
      // Exposed so the LLM can enumerate the tenant's existing apps to find an
      // app id, read its slug/template, and distinguish app kinds (e.g. which
      // apps are worker-app vs static-app) before acting on them.
      mcp: {
        name: "list_apps",
        title: "List Apps",
        description:
          "List the current tenant's apps, including each app's id, slug, and the " +
          "template it was created from.",
        inputSchema: {},
        toRequestBody: () => ({}),
      },
    },
  }),
  createApp: defineOperation({
    requestSchema: createAppRequestSchema,
    responseSchema: createAppResponseSchema,
    human: false,
    surfaces: {
      mcp: {
        name: "create_app",
        title: "Create App",
        description:
          "Create a governed app for the current tenant from a selected template " +
          "version (see list_templates). worker-app templates additionally get an " +
          "isolated D1 database provisioned by the platform at first deploy; the " +
          "app is otherwise created the same way for every template kind. The " +
          "input slug is the app's user-facing route; do not invent another slug.",
        inputSchema: {
          name: z.string().describe("Human-readable app name."),
          slug: z.string().describe(
            "User-chosen URL-safe app slug, for example customer-demo. This is the public route identity.",
          ),
          templateId: z.string().describe("Template id returned by list_templates."),
          templateVersionId: z
            .string()
            .describe("Template version id returned by list_templates."),
        },
        toRequestBody: (input) => ({
          name: input.name,
          slug: input.slug,
          templateId: input.templateId,
          templateVersionId: input.templateVersionId,
        }),
      },
    },
  }),
  // Archival irreversibly removes serving infrastructure, so it requires a
  // verified human and is deliberately absent from MCP surfaces.
  archiveApp: defineOperation({
    requestSchema: archiveAppRequestSchema,
    responseSchema: archiveAppResponseSchema,
    human: true,
    surfaces: {},
  }),
  getAppDeploymentInstructions: defineOperation({
    requestSchema: getAppDeploymentInstructionsRequestSchema,
    responseSchema: getAppDeploymentInstructionsResponseSchema,
    human: false,
    surfaces: {
      mcp: {
        name: "get_deployment_instructions",
        title: "Get Deployment Instructions",
        description:
          "Read source repository and deployment state for one governed app. " +
          "Returns productionUrl (the live URL the app serves once a build is " +
          "approved and promoted \u2014 report THIS as the live URL, never " +
          "app.platformHostname) and dashboardUrl (the page where a human approves " +
          "the pending build). After you push source, the platform builds and " +
          "validates it in a sandbox server-side; do not build locally. To deploy: " +
          "push a commit to the prepared repo, then find_build_attempt_by_source " +
          "and watch_build, then share dashboardUrl so a human can approve.",
        inputSchema: {
          appId: z.string().describe("App id returned by create_app."),
        },
        toRequestBody: (input) => ({ appId: input.appId }),
      },
    },
  }),
  prepareSourceRepository: defineOperation({
    requestSchema: prepareSourceRepositoryRequestSchema,
    responseSchema: prepareSourceRepositoryResponseSchema,
    human: false,
    surfaces: {
      mcp: {
        name: "prepare_source_repository",
        title: "Prepare Source Repository",
        description:
          "Prepare the app source repository after deployment instructions say preparation is needed. " +
          "Returned repositoryName is an infrastructure repository handle, not an app slug.",
        inputSchema: {
          appId: z.string().describe("App id returned by create_app."),
        },
        toRequestBody: (input) => ({ appId: input.appId }),
      },
    },
  }),
  mintSourceRepositoryCredential: defineOperation({
    requestSchema: mintSourceRepositoryCredentialRequestSchema,
    responseSchema: mintSourceRepositoryCredentialResponseSchema,
    human: false,
    surfaces: {
      mcp: {
        name: "mint_source_repository_credential",
        title: "Mint Source Repository Credential",
        description:
          "Mint a fresh short-lived Git credential for an already-prepared app source repository. " +
          "Use this when a checkout or push token has expired; call prepare_source_repository first only if deployment instructions say preparation is still needed.",
        inputSchema: {
          appId: z.string().describe("App id whose source repository is already prepared."),
        },
        toRequestBody: (input) => ({ appId: input.appId }),
      },
    },
  }),
  simulateSourcePush: defineOperation({
    requestSchema: simulateSourcePushRequestSchema,
    responseSchema: simulateSourcePushResponseSchema,
    human: false,
    surfaces: {},
  }),
  findBuildAttemptBySource: defineOperation({
    requestSchema: findBuildAttemptBySourceRequestSchema,
    responseSchema: findBuildAttemptBySourceResponseSchema,
    human: false,
    surfaces: {
      mcp: {
        name: "find_build_attempt_by_source",
        title: "Find Build Attempt By Source",
        description:
          "Find the build attempt the platform started for a commit you pushed to " +
          "the app's source repository. The platform builds and validates pushed " +
          "source in a sandbox \u2014 you do not build locally. Use the returned " +
          "buildAttemptId with watch_build to follow it to preview-ready.",
        inputSchema: {
          appId: z.string().describe("App id returned by create_app."),
          deployBranch: z
            .string()
            .default("main")
            .describe("Deploy branch that received the pushed commit."),
          commitSha: z
            .string()
            .regex(commitShaPattern)
            .describe("Forty-character lowercase hexadecimal commit SHA."),
        },
        toRequestBody: (input) => ({
          appId: input.appId,
          deployBranch: input.deployBranch,
          commitSha: input.commitSha,
        }),
      },
    },
  }),
  queryAppDatabase: defineOperation({
    requestSchema: queryAppDatabaseRequestSchema,
    responseSchema: queryAppDatabaseResponseSchema,
    human: false,
    surfaces: {
      // Exposed to the LLM so an agent can read and modify the data of a
      // worker-app it (or its tenant) owns. The database is platform-owned and
      // isolated per app; this governed operation is the only credentialed path
      // to it, so the agent never needs account credentials. See ADR-0003.
      mcp: {
        name: "query_app_database",
        title: "Query App Database",
        description:
          "Run SQL against a worker-app's platform-provisioned D1 database to read " +
          "or modify its data. Only works for worker-app apps that have been " +
          "deployed at least once (the platform provisions the database at first " +
          "deploy). The tenant may only query its own app's database. The SQL may " +
          "contain multiple statements joined by semicolons; use ? placeholders " +
          "with params for values.",
        inputSchema: {
          appId: z.string().describe("App id of a deployed worker-app (see list_apps)."),
          sql: z
            .string()
            .describe("SQL to execute; multiple statements may be joined by semicolons."),
          params: z
            .array(z.string())
            .optional()
            .describe("Positional bind parameters for ? placeholders in the SQL."),
        },
        toRequestBody: (input) => ({
          appId: input.appId,
          sql: input.sql,
          ...(input.params !== undefined ? { params: input.params } : {}),
        }),
      },
    },
  }),
  getCurrentBuildForApp: defineOperation({
    requestSchema: getCurrentBuildForAppRequestSchema,
    responseSchema: getCurrentBuildForAppResponseSchema,
    human: false,
    surfaces: {},
  }),
  getPlatformOverview: defineOperation({
    requestSchema: getPlatformOverviewRequestSchema,
    responseSchema: getPlatformOverviewResponseSchema,
    human: false,
    surfaces: {},
  }),
  // Human-only: only a verified human actor (Cloudflare Access) may approve a
  // build. The LLM has no approval tool, so this carries no `mcp` spec.
  approveBuild: defineOperation({
    requestSchema: approveBuildRequestSchema,
    responseSchema: approveBuildResponseSchema,
    human: true,
    surfaces: {},
  }),
  getBuildSessionSnapshot: defineOperation({
    requestSchema: getBuildSessionSnapshotRequestSchema,
    responseSchema: getBuildSessionSnapshotResponseSchema,
    human: false,
    surfaces: {},
  }),
  // SHIM(artifacts): mock Artifacts push entry point; HTTP-only, removed when
  // real Artifacts push events reach the queue.
  enqueueMockArtifactsPush: defineOperation({
    requestSchema: enqueueMockArtifactsPushRequestSchema,
    responseSchema: enqueueMockArtifactsPushResponseSchema,
    human: false,
    surfaces: {},
  }),
  // Dashboard-only governance audit read: returns the last 20 policy decisions
  // for an app, newest-first. Not MCP-exposed (human review surface only);
  // not human-only (read-only, no approval action).
  listAppPolicyDecisions: defineOperation({
    requestSchema: listAppPolicyDecisionsRequestSchema,
    responseSchema: listAppPolicyDecisionsResponseSchema,
    human: false,
    surfaces: {},
  }),
  // Dashboard-only quota visualization: current usage vs. limit for each tracked
  // quota dimension. Tenant is resolved from the Access token; no input needed.
  // Not MCP-exposed (read-only human review surface; LLM has no quota UI).
  getTenantQuotaUsage: defineOperation({
    requestSchema: getTenantQuotaUsageRequestSchema,
    responseSchema: getTenantQuotaUsageResponseSchema,
    human: false,
    surfaces: {},
  }),
  // Dashboard-only AI metrics read: aggregates WAE rows emitted by the platform AI
  // gatekeeper. Tenant is resolved from Access/dev identity and enforced by the
  // control-plane handler before querying; not MCP-exposed (observability UI only).
  getTenantAiUsageMetrics: defineOperation({
    requestSchema: getTenantAiUsageMetricsRequestSchema,
    responseSchema: getTenantAiUsageMetricsResponseSchema,
    human: false,
    surfaces: {},
  }),
  // Dashboard-only log read: returns recent console.log / exception entries for one
  // app from the gda_app_logs WAE dataset written by the Tail Worker. Not
  // MCP-exposed (observability surface only); not human-only (read-only). Tenant
  // isolation is enforced by the handler (caller may only query their own app).
  getAppLogs: defineOperation({
    requestSchema: getAppLogsRequestSchema,
    responseSchema: getAppLogsResponseSchema,
    human: false,
    surfaces: {},
  }),
  // Dashboard Diff tab: retained AppVersions for one app (source commit history)
  // plus path-level source-change summaries when the producing build emitted them.
  // Not MCP-exposed (human review surface); not human-only (read-only).
  listAppVersions: defineOperation({
    requestSchema: listAppVersionsRequestSchema,
    responseSchema: listAppVersionsResponseSchema,
    human: false,
    surfaces: {},
  }),
  // Dashboard Diff tab: true base..head source content pairs for Pierre.
  // Read-only; uses Artifacts binding content reads (readCommit/readTree/readBlob).
  // Not MCP-exposed (human review surface).
  diffAppSource: defineOperation({
    requestSchema: diffAppSourceRequestSchema,
    responseSchema: diffAppSourceResponseSchema,
    human: false,
    surfaces: {},
  }),
  // Dashboard Config tab: returns the platform-synthesized wrangler config
  // persisted on the latest deployment. Shows what the platform actually
  // deployed on the tenant's behalf (bindings, compatibility flags, tags).
  // Not MCP-exposed (human review surface); not human-only (read-only).
  getAppConfig: defineOperation({
    requestSchema: getAppConfigRequestSchema,
    responseSchema: getAppConfigResponseSchema,
    human: false,
    surfaces: {},
  }),
};

// Stable union of operation ids; the control plane uses this to require a handler
// for every catalog entry.
export type OperationId = keyof typeof operationCatalog;

// Catalog-derived adapter types keep operation identity and payload contracts
// correlated without making callers repeat contract names beside operation ids.
export type OperationRequest<Id extends OperationId> = z.input<
  (typeof operationCatalog)[Id]["requestSchema"]
>;
export type OperationResponse<Id extends OperationId> = z.output<
  (typeof operationCatalog)[Id]["responseSchema"]
>;
