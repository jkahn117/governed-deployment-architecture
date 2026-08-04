import { z } from "zod";

/**
 * Shared control-plane contracts for the governed deployment prototype.
 *
 * These schemas are the boundary between the dashboard, MCP/tool adapters,
 * policy logic, build orchestration, and future persistence layer. They model
 * stable domain concepts instead of storage tables so runtime services can
 * validate input/output without coupling to an ORM or Cloudflare binding shape.
 */

// Shared primitives keep identifiers consistent across API and domain contracts.
export const idSchema = z.string().min(1);
export const timestampSchema = z.iso.datetime();
export const appSlugSchema = z
  .string()
  .min(3)
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
export const gitRefSchema = z.string().min(1);
export const gitCommitShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
export const urlSchema = z.url();

// Observability-only metadata propagated across async control-plane boundaries.
export const diagnosticMetadataSchema = z.strictObject({
  correlationId: z.string().min(8).max(128),
});

// Tenant and actor records define the prototype ownership boundary.
export const actorSchema = z.strictObject({
  id: idSchema,
  tenantId: idSchema,
  email: z.email(),
  displayName: z.string().min(1).optional(),
});

export const tenantSchema = z.strictObject({
  id: idSchema,
  name: z.string().min(1),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});

// Templates describe platform-owned application shapes that tenants can choose.
// "static-app" is assets-only (HTML/JS/CSS); "worker-app" additionally ships a
// runnable Worker module (e.g. a Hono API) and may use platform-provisioned
// bindings such as D1. The kind drives which deploy target and artifact shape
// the platform enforces.
export const templateKindSchema = z.enum(["static-app", "worker-app"]);

export const editablePathSchema = z.strictObject({
  path: z.string().min(1),
  kind: z.enum(["directory", "file"]),
});

// The serving runtime a template's built output is deployable to. Drives which
// output shape the artifact contract requires. "wfp-assets" is an assets-only
// WFP User Worker (static-app); "wfp-worker" is a WFP User Worker that runs a
// bundled module (`_worker.js`) and serves static assets through the ASSETS
// binding (worker-app, e.g. a Hono API + SPA backed by D1).
export const artifactDeployTargetSchema = z.enum(["wfp-assets", "wfp-worker"]);

// Data-driven contract for a template's BUILT output (not its source). The
// control plane enforces this against the produced output tree after the build,
// so a template (or tenant edit) that emits the wrong shape fails the build with
// a clear message instead of silently deploying broken/empty output. Paths are
// relative to the build output directory; a trailing "/" marks a directory
// prefix, anything else is an exact file path.
export const artifactContractSchema = z.strictObject({
  deployTarget: artifactDeployTargetSchema,
  // Files that must exist in the output (e.g. "index.html" for assets-only).
  requiredFiles: z.array(z.string().min(1)),
  // Paths/prefixes that must NOT exist (e.g. "server/" rejects SSR-only output
  // incompatible with the assets-only deployer).
  forbiddenPaths: z.array(z.string().min(1)),
});

export const templateSchema = z.strictObject({
  id: idSchema,
  kind: templateKindSchema,
  name: z.string().min(1),
  description: z.string().min(1),
  latestVersionId: idSchema,
});

// Platform-owned runtime bindings a template version can require and an app can
// be granted (ADR-0005). Deliberately a closed enum: new kinds are added one at
// a time as their provisioner is actually built (Bucket A: r2/kv/queue/vectorize;
// Bucket B: ai), not pre-declared ahead of implementation.
export const capabilityKindSchema = z.enum(["d1", "ai"]);

// One platform-provisioned runtime binding granted to an app (ADR-0005). This is
// the generalized replacement for the old single `App.d1DatabaseId` field: every
// capability (D1 today, more later) is tracked as one of these instead of a
// bespoke per-capability field. `resourceRef` is capability-specific (a D1
// database id for the dedicated-resource pattern; an opaque per-app credential
// for the future centralized-gatekeeper pattern). `status: "paused"` is the
// generic kill switch, enforced by dropping the grant from the next deploy's
// bindings rather than a per-capability revoke path.
export const capabilityGrantSchema = z.strictObject({
  capability: capabilityKindSchema,
  resourceRef: z.string().min(1),
  status: z.enum(["enabled", "paused"]),
  grantedAt: timestampSchema,
});

export const templateVersionSchema = z.strictObject({
  id: idSchema,
  templateId: idSchema,
  version: z.string().min(1),
  baselineCommitSha: gitCommitShaSchema,
  buildCommand: z.string().min(1),
  outputDirectory: z.string().min(1),
  editablePaths: z.array(editablePathSchema),
  // Contract for the built output the deployer publishes (see above).
  artifactContract: artifactContractSchema,
  // Platform-provisioned runtime bindings this template version requires (e.g.
  // "d1"). Declared here so promotion can provision exactly what the template
  // needs instead of inferring it from template kind (ADR-0005).
  capabilities: z.array(capabilityKindSchema),
  createdAt: timestampSchema,
});

// Lineage of a per-app source repository back to the platform-owned golden
// template repository it was forked from (ADR-0004). Persisted so every app repo
// traces to its origin template + baseline commit, and so a future
// template-update propagation job can target forks deterministically.
export const sourceRepositoryLineageSchema = z.strictObject({
  // Golden template repository the app repo was forked from (e.g.
  // "template-worker-app-starter").
  templateRepositoryName: z.string().min(1),
  // Commit the golden repository was at when the fork was created, when the
  // fork API/log read makes it available. Optional: best-effort in the prototype.
  baselineCommitSha: gitCommitShaSchema.optional(),
});

// Source repository contracts keep Git deploy credentials separate from apps.
export const sourceRepositorySchema = z.strictObject({
  artifactsNamespace: z.string().min(1),
  // For new apps this equals the slug; for old apps it is the legacy projectName.
  // Optional so new records can omit it when the repo has not been prepared yet.
  repositoryName: z.string().min(1).optional(),
  deployBranch: z.string().min(1),
  gitRemoteUrl: urlSchema,
  // Present once the repo is seeded by forking a golden template repo. Optional
  // because the local-placeholder path (tests/smoke) does not fork (ADR-0004).
  lineage: sourceRepositoryLineageSchema.optional(),
  // Persisted only after durable coordinates and all required push-event wiring
  // are confirmed, so clients can distinguish prepared from retryable state.
  preparationReadyAt: timestampSchema.optional(),
});

export const sourceRepositoryCredentialSchema = z.strictObject({
  username: z.string().min(1),
  password: z.string().min(1),
  expiresAt: timestampSchema,
  scopes: z.array(z.enum(["clone", "pull", "push"])).min(1),
});

// Source and artifact identities are immutable references used for auditability.
export const sourceIdentitySchema = z.strictObject({
  artifactsNamespace: z.string().min(1),
  repositoryName: z.string().min(1),
  ref: gitRefSchema,
  commitSha: gitCommitShaSchema,
  deployBranch: z.string().min(1),
});

export const artifactIdentitySchema = z.strictObject({
  artifactsNamespace: z.string().min(1),
  repositoryName: z.string().min(1),
  ref: gitRefSchema,
  commitSha: gitCommitShaSchema,
  manifestHash: z.string().min(1),
  templateId: idSchema,
  templateVersionId: idSchema,
});

// Archival removes an app from serving and build paths immediately. Resource
// deletion is tracked separately because it runs asynchronously in a Workflow.
export const appArchiveCleanupStatusSchema = z.enum([
  "pending",
  "running",
  "complete",
  "failed",
]);

export const appArchiveCleanupSchema = z.strictObject({
  status: appArchiveCleanupStatusSchema,
  workflowInstanceId: z.string().min(1),
  lastCompletedStage: z.string().min(1).optional(),
  failedStage: z.string().min(1).optional(),
  error: z.string().min(1).optional(),
  updatedAt: timestampSchema,
});

// Apps are long-lived tenant projects; versions are the immutable deployable units.
// `slug` is the canonical naming identity for all external systems. `projectName`
// and `platformHostname` are legacy optional fields kept for backwards
// compatibility with existing records; new records omit them.
export const appSchema = z.strictObject({
  id: idSchema,
  tenantId: idSchema,
  slug: appSlugSchema,
  name: z.string().min(1),
  // `slug` is the canonical naming identity for all external systems (Artifacts
  // repo name, WFP script name, D1 database name, public route URL). `projectName`
  // is a legacy field kept only for backwards-compatible infra-name fallback on
  // apps created before slug became the single naming identity.
  projectName: z.string().optional(),
  templateId: idSchema,
  templateVersionId: idSchema,
  // Legacy stored field: the hostname of the production URL. The read path
  // recomputes the hostname from `slug` + router config (resolveProductionUrl),
  // so new records omit this. Kept optional so old records with the field
  // still parse.
  platformHostname: z.string().optional(),
  sourceRepository: sourceRepositorySchema.optional(),
  // Prototype platform overview needs a human-readable user label. The control
  // plane records the creator email when Access/dev identity provides one; older
  // records remain readable and render without an email until backfilled.
  createdByActorEmail: z.email().optional(),
  // Existing prototype rows normalize to active at the persistence boundary.
  status: z.enum(["active", "archived"]).default("active"),
  archivedAt: timestampSchema.optional(),
  archiveCleanup: appArchiveCleanupSchema.optional(),
  // Platform-provisioned runtime capability grants for this app (ADR-0005) —
  // e.g. the D1 database the platform provisions at first deploy for a
  // worker-app template that declares "d1". Always an array (empty for
  // static-app templates or before the app's declared capabilities are first
  // provisioned); only the platform writes to it, never the tenant.
  capabilityGrants: z.array(capabilityGrantSchema),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});

// Build attempts track canonical control-plane builds triggered by Git pushes.
export const buildAttemptStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "canceled",
]);

// Promotion checkpoints let one Workflow retry resume without minting new
// governed identities or repeating a completed external stage.
export const promotionStageSchema = z.enum([
  "identities-allocated",
  "policy-recorded",
  "app-version-created",
  "capabilities-prepared",
  "migrations-applied",
  "deployment-recorded",
  "terminal-completed",
]);

export const buildAttemptPromotionSchema = z.strictObject({
  policyDecisionId: idSchema,
  appVersionId: idSchema,
  deploymentId: idSchema,
  lastCompletedStage: promotionStageSchema,
});

export const buildAttemptSchema = z.strictObject({
  id: idSchema,
  appId: idSchema,
  tenantId: idSchema,
  sourceIdentity: sourceIdentitySchema,
  status: buildAttemptStatusSchema,
  workflowInstanceId: idSchema.optional(),
  buildSessionId: idSchema.optional(),
  appVersionId: idSchema.optional(),
  // Optional so Build Attempts persisted before retry-safe promotion remain readable.
  promotion: buildAttemptPromotionSchema.optional(),
  failureMessage: z.string().min(1).optional(),
  // Preview fields: populated once the build sandbox is serving the output and
  // the Workflow is waiting for human approval before promoting to production.
  // The artifact identity makes the preview-ready state replayable when the
  // durable Workflow retries after recording preview side effects.
  artifactIdentity: artifactIdentitySchema.optional(),
  previewSandboxName: z.string().min(1).optional(),
  previewUrl: urlSchema.optional(),
  previewExpiresAt: timestampSchema.optional(),
  createdAt: timestampSchema,
  startedAt: timestampSchema.optional(),
  finishedAt: timestampSchema.optional(),
});

// Build sessions expose transient live status without becoming durable truth.
export const buildSessionStatusSchema = z.enum([
  "pending",
  "open",
  "closed",
  "expired",
]);

export const buildSessionSchema = z.strictObject({
  id: idSchema,
  buildAttemptId: idSchema,
  status: buildSessionStatusSchema,
  // Optional until the control plane is exposed on a browser-routable origin.
  websocketUrl: urlSchema.optional(),
  expiresAt: timestampSchema,
});

// Source change summary attached to the "source-change-summary" progress event.
// Lets the dashboard show reviewers what changed before they click Approve.
// "template-baseline" builds have no diff (no before commit); "artifacts-checkout"
// builds compute the diff from the Artifacts repo before..after the push.
export const sourcePolicyBoundarySchema = z.strictObject({
  // Audit record for the source-change policy decision that produced this summary.
  policyDecisionId: idSchema,
  // Human-readable control-plane explanation of what remains platform-owned.
  description: z.string().min(1),
});

export const buildSourceChangeSummarySchema = z.strictObject({
  // How the source was resolved for this build.
  kind: z.enum(["template-baseline", "artifacts-checkout"]),
  // Total number of paths returned by git diff (may exceed changedFiles length).
  filesChanged: z.number().int().nonnegative(),
  // Up to 20 changed file paths for display. Capped to keep the event payload small.
  changedFiles: z.array(z.string().min(1)).max(20),
  // Control-plane-emitted allowlist reviewers can compare against changedFiles.
  // Optional so older persisted events continue to parse without migration.
  allowedEditablePaths: z.array(editablePathSchema).optional(),
  // Context for the source-policy boundary that was enforced server-side.
  // Optional so older persisted events continue to parse without migration.
  sourcePolicyBoundary: sourcePolicyBoundarySchema.optional(),
});

// Build progress events are transient client feedback emitted by the orchestrator.
export const buildProgressEventSchema = z.strictObject({
  id: idSchema,
  buildAttemptId: idSchema,
  sequence: z.number().int().nonnegative(),
  stage: z.string().min(1),
  status: z.enum(["pending", "running", "completed", "failed"]),
  message: z.string().min(1),
  // Present only on events with stage "source-change-summary". Carries the
  // structured diff summary so the dashboard can render a "Source changes" card
  // without parsing the human-readable message field.
  sourceSummary: buildSourceChangeSummarySchema.optional(),
  createdAt: timestampSchema,
});

export const appVersionSchema = z.strictObject({
  id: idSchema,
  appId: idSchema,
  tenantId: idSchema,
  templateId: idSchema,
  templateVersionId: idSchema,
  buildAttemptId: idSchema,
  sourceIdentity: sourceIdentitySchema,
  artifactIdentity: artifactIdentitySchema,
  createdAt: timestampSchema,
});

// The platform-synthesized wrangler config — what the platform actually deployed
// on the tenant's behalf. This is the sanitized version of WfpWorkerMetadata with
// the asset JWT stripped (it is a short-lived upload credential, not config).
// Persisted on the Deployment record at deploy time so the dashboard Config tab
// can show the real bindings (D1, AI service binding), compatibility flags,
// observability, and tags the platform injected from capabilityGrants.
export const wfpDeployedConfigSchema = z.strictObject({
  main_module: z.string(),
  compatibility_date: z.string(),
  compatibility_flags: z.array(z.string()).optional(),
  observability: z.strictObject({ enabled: z.boolean() }).optional(),
  assets: z.strictObject({
    config: z.strictObject({
      not_found_handling: z.string().optional(),
      html_handling: z.string().optional(),
    }).optional(),
  }),
  bindings: z.array(
    z.union([
      z.strictObject({ type: z.literal("assets"), name: z.string() }),
      z.strictObject({ type: z.literal("d1"), name: z.string(), id: z.string() }),
      z.strictObject({
        type: z.literal("service"),
        name: z.string(),
        service: z.string(),
        entrypoint: z.string(),
        props: z.record(z.string(), z.unknown()),
      }),
    ]),
  ),
  tags: z.array(z.string()),
});

// Deployments point the single prototype production target at an app version.
export const deploymentStatusSchema = z.enum([
  "pending",
  "active",
  "failed",
  "rolled-back",
]);

export const deploymentSchema = z.strictObject({
  id: idSchema,
  appId: idSchema,
  tenantId: idSchema,
  appVersionId: idSchema,
  actorId: idSchema,
  status: deploymentStatusSchema,
  target: z.literal("production"),
  policyDecisionId: idSchema,
  url: urlSchema.optional(),
  // Why the deploy failed (set when status is "failed"). Recorded on the durable
  // Deployment so the deploy error is debuggable from the audit record itself,
  // not only as a prefix on the build attempt's failureMessage.
  failureReason: z.string().min(1).optional(),
  // Wall-clock duration the deployer reported for this attempt (success or
  // failure), kept to help debug deploy latency/timeouts.
  durationMs: z.number().int().nonnegative().optional(),
  // Platform-synthesized wrangler config persisted at deploy time. Absent on
  // deployments that predate config persistence or from the stub deployer. Shown
  // on the dashboard Config tab so tenants can see what the platform transformed
  // on their behalf (real D1 id, AI service binding, observability, tags).
  wfpDeployedConfig: wfpDeployedConfigSchema.optional(),
  createdAt: timestampSchema,
  completedAt: timestampSchema.optional(),
});

// Policy decisions record why a write operation was allowed or denied.
export const policyDecisionSchema = z.strictObject({
  id: idSchema,
  tenantId: idSchema,
  appId: idSchema.optional(),
  actorId: idSchema,
  operation: z.string().min(1),
  decision: z.enum(["allow", "deny"]),
  reasons: z.array(z.string().min(1)),
  createdAt: timestampSchema,
});

// Quota dimensions are explicit so overflow denies writes rather than pruning.
export const quotaDimensionsSchema = z.strictObject({
  maxAppsPerTenant: z.number().int().positive(),
  maxRetainedAppVersionsPerApp: z.number().int().positive(),
  maxSourceRepositorySizeBytes: z.number().int().positive(),
  maxBuiltArtifactSizeBytes: z.number().int().positive(),
  maxCanonicalBuildDurationSeconds: z.number().int().positive(),
  maxRetainedDeploymentsPerApp: z.number().int().positive(),
  maxRetainedAuditEventsPerApp: z.number().int().positive(),
});

// Operation contracts are shaped for both HTTP handlers and MCP tool wrappers.
// Note(identity): caller tenant/actor are resolved from the verified Cloudflare
// Access token at the request boundary, so they are intentionally absent from
// these request bodies — clients cannot assert their own identity.

// Lists all apps belonging to the caller's tenant. Empty body: tenant is read
// from the Access token so the client cannot assert a different tenant id.
export const listAppsRequestSchema = z.strictObject({});

// Returns the full app records for the tenant; the caller already has tenancy
// established from the Access token so no further filtering is needed client-side.
export const listAppsResponseSchema = z.strictObject({
  apps: z.array(appSchema),
});

export const listTemplatesRequestSchema = z.strictObject({});

export const listTemplatesResponseSchema = z.strictObject({
  templates: z.array(templateSchema),
  templateVersions: z.array(templateVersionSchema),
});

export const createAppRequestSchema = z.strictObject({
  name: z.string().min(1),
  slug: appSlugSchema,
  templateId: idSchema,
  templateVersionId: idSchema,
});

export const createAppResponseSchema = z.strictObject({
  app: appSchema,
  sourceRepository: sourceRepositorySchema.optional(),
  credential: sourceRepositoryCredentialSchema.optional(),
  policyDecision: policyDecisionSchema,
});

// Archival is human-only and identity is always resolved at the Worker boundary.
export const archiveAppRequestSchema = z.strictObject({
  appId: idSchema,
});

export const archiveAppResponseSchema = z.strictObject({
  app: appSchema,
  policyDecision: policyDecisionSchema,
});

export const getAppDeploymentInstructionsRequestSchema = z.strictObject({
  appId: idSchema,
});

export const getAppDeploymentInstructionsResponseSchema = z.strictObject({
  app: appSchema,
  latestDeployment: deploymentSchema.optional(),
  sourceRepository: sourceRepositorySchema.optional(),
  needsSourceRepositoryPreparation: z.boolean(),
  // The stable public URL the app serves at once a build is approved and
  // promoted. Computed from the configured app-router origin + app slug, so it
  // is correct per environment and available before the first deploy exists.
  // Callers should report this as the live URL, never app.platformHostname.
  productionUrl: urlSchema,
  // Deep link to the dashboard page where a human approves the pending build
  // (`<dashboard-origin>/apps/<appId>`). Promotion to production is gated on
  // that human approval, so the agent shares this link rather than approving.
  dashboardUrl: urlSchema,
});

// Router-facing read contract: app-router asks the control-plane directory to
// resolve a public app slug into the stable WFP User Worker script name.
export const appRouteResolutionResponseSchema = z.strictObject({
  slug: appSlugSchema,
  scriptName: z.string().min(1),
});

export const prepareSourceRepositoryRequestSchema = z.strictObject({
  appId: idSchema,
});

export const prepareSourceRepositoryResponseSchema = z.strictObject({
  app: appSchema,
  sourceRepository: sourceRepositorySchema,
  credential: sourceRepositoryCredentialSchema,
});

export const mintSourceRepositoryCredentialRequestSchema = z.strictObject({
  appId: idSchema,
});

export const mintSourceRepositoryCredentialResponseSchema = z.strictObject({
  sourceRepository: sourceRepositorySchema,
  credential: sourceRepositoryCredentialSchema,
});

// Simulated source pushes let the prototype exercise lifecycle writes before real Artifacts events.
export const simulateSourcePushRequestSchema = z.strictObject({
  appId: idSchema,
  pushedRef: gitRefSchema,
  commitSha: gitCommitShaSchema,
  changedPaths: z.array(z.string().min(1)).min(1),
  sourceRepositorySizeBytes: z.number().int().nonnegative(),
});

// The push is asynchronous: it accepts the build (after the synchronous
// source-change policy gate) and hands off to the canonical-build Workflow. The
// response acknowledges the queued build; the immutable AppVersion, the
// production Deployment, and the build-promotion decision are produced by the
// Workflow and observed afterwards via findBuildAttemptBySource /
// getAppDeploymentInstructions / getBuildSessionSnapshot.
export const simulateSourcePushResponseSchema = z.strictObject({
  status: z.literal("pending"),
  buildAttempt: buildAttemptSchema,
  buildSession: buildSessionSchema,
  buildEvents: z.array(buildProgressEventSchema),
  sourceChangePolicyDecision: policyDecisionSchema,
});

// Mock Artifacts push events unblock queue integration before account support is enabled.
export const mockArtifactsPushEventSchema = z.strictObject({
  artifactsNamespace: z.string().min(1),
  repositoryName: z.string().min(1),
  pushedRef: gitRefSchema,
  commitSha: gitCommitShaSchema,
  changedPaths: z.array(z.string().min(1)).min(1),
  sourceRepositorySizeBytes: z.number().int().nonnegative(),
  diagnostics: diagnosticMetadataSchema.optional(),
});

// Real Artifacts repo pushed event delivered by Queues event subscriptions. The
// payload intentionally has no changedPaths; the build runner checks out the
// commit and computes before..after for source-change policy enforcement.
export const artifactsRepoPushedEventSchema = z.strictObject({
  type: z.string().min(1),
  source: z.strictObject({
    type: z.literal("artifacts.repo"),
    namespace: z.string().min(1),
    repoName: z.string().min(1),
  }),
  payload: z.strictObject({
    ref: gitRefSchema,
    before: gitCommitShaSchema,
    after: gitCommitShaSchema,
    commits: z.array(z.unknown()),
    totalCommitsCount: z.number().int().nonnegative().optional(),
    commitsTruncated: z.boolean().optional(),
  }),
  metadata: z.unknown().optional(),
});

export const enqueueMockArtifactsPushRequestSchema = z.strictObject({
  appId: idSchema,
  pushedRef: gitRefSchema.optional(),
  commitSha: gitCommitShaSchema,
  changedPaths: z.array(z.string().min(1)).min(1),
  sourceRepositorySizeBytes: z.number().int().nonnegative(),
});

export const enqueueMockArtifactsPushResponseSchema = z.strictObject({
  queued: z.literal(true),
  event: mockArtifactsPushEventSchema,
});

export const findBuildAttemptBySourceRequestSchema = z.strictObject({
  appId: idSchema,
  deployBranch: z.string().min(1),
  commitSha: gitCommitShaSchema,
});

export const findBuildAttemptBySourceResponseSchema = z.strictObject({
  buildAttempt: buildAttemptSchema.optional(),
  buildSession: buildSessionSchema.optional(),
  buildEvents: z.array(buildProgressEventSchema),
});

// Build-session snapshots replay transient progress from the Durable Object boundary.
export const getBuildSessionSnapshotRequestSchema = z.strictObject({
  buildAttemptId: idSchema,
});

export const getBuildSessionSnapshotResponseSchema = z.strictObject({
  // buildAttempt is included so callers get previewUrl and status without a
  // separate round-trip (used by watch_build and the dashboard's initial load).
  buildAttempt: buildAttemptSchema.optional(),
  buildSession: buildSessionSchema.optional(),
  buildEvents: z.array(buildProgressEventSchema),
});

// Discovers the current build for an app by app id, with no source coordinates.
// The control plane returns the newest build attempt by `createdAt`, so the
// dashboard can show and refresh build status from the app id alone (no mock
// commit/branch discovery) and always reflect the latest build.
export const getCurrentBuildForAppRequestSchema = z.strictObject({
  appId: idSchema,
});

// Same response shape as getBuildSessionSnapshot so callers reuse one renderer:
// the durable build attempt, its build session, and its progress events.
export const getCurrentBuildForAppResponseSchema = z.strictObject({
  buildAttempt: buildAttemptSchema.optional(),
  buildSession: buildSessionSchema.optional(),
  buildEvents: z.array(buildProgressEventSchema),
});

export const platformOverviewHorizonSchema = z.enum(["1h", "24h", "7d", "30d"]);

export const getPlatformOverviewRequestSchema = z.strictObject({
  horizon: platformOverviewHorizonSchema,
});

// Platform-wide read model for the prototype overview page. This intentionally
// aggregates across tenants and must remain behind the platform auth shim until a
// durable admin role model exists.
export const platformBuildSummarySchema = z.strictObject({
  total: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  canceled: z.number().int().nonnegative(),
});

export const platformBuildRowSchema = z.strictObject({
  buildAttempt: buildAttemptSchema,
  app: appSchema.optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

export const platformUserSummarySchema = z.strictObject({
  tenantId: idSchema,
  email: z.email().optional(),
  appCount: z.number().int().nonnegative(),
  buildCount: z.number().int().nonnegative(),
  lastSeenAt: timestampSchema.optional(),
});

export const getPlatformOverviewResponseSchema = z.strictObject({
  buildSummary: platformBuildSummarySchema,
  builds: z.array(platformBuildRowSchema),
  users: z.array(platformUserSummarySchema),
});

// Governed SQL access to a worker-app's platform-provisioned D1 database.
//
// The database is platform-owned and isolated per app; the only credentialed
// path to it is the control plane. This operation proxies SQL to that database
// so an end user (via the dashboard SQL console) or an agent (via the MCP tool)
// can read and modify the app's data without ever touching platform account
// credentials. Identity is resolved at the request boundary: a tenant may only
// query its own app's database (enforced in the handler), so the blast radius is
// the tenant's own data. See ADR-0003.
export const queryAppDatabaseRequestSchema = z.strictObject({
  appId: idSchema,
  // Raw SQL. May contain multiple statements joined by semicolons (D1 executes
  // them as a batch). Prototype: no statement-level policy is enforced yet.
  sql: z.string().min(1),
  // Optional positional bind parameters for `?` placeholders in the SQL.
  params: z.array(z.string()).optional(),
});

// One executed statement's result. Reads carry `results` rows; writes carry an
// empty `results` array plus row counts in the meta fields.
export const queryAppDatabaseStatementResultSchema = z.strictObject({
  results: z.array(z.record(z.string(), z.unknown())),
  success: z.boolean(),
  rowsRead: z.number().optional(),
  rowsWritten: z.number().optional(),
});

export const queryAppDatabaseResponseSchema = z.strictObject({
  // One entry per executed statement, in order.
  statements: z.array(queryAppDatabaseStatementResultSchema),
});

// Approval request: the human submits this from the dashboard to promote a
// build that has reached preview-ready state. Identity is resolved server-side.
export const approveBuildRequestSchema = z.strictObject({
  buildAttemptId: idSchema,
});

export const approveBuildResponseSchema = z.strictObject({
  status: z.literal("approved"),
  buildAttemptId: idSchema,
});

// Lists the most recent policy decisions recorded for an app. Dashboard-only:
// exposes governance audit history so reviewers can see allow/deny decisions.
export const listAppPolicyDecisionsRequestSchema = z.strictObject({
  appId: idSchema,
});

// Returns decisions newest-first; capped at 20 for the prototype overview.
export const listAppPolicyDecisionsResponseSchema = z.strictObject({
  policyDecisions: z.array(policyDecisionSchema),
});

// One tracked quota dimension: current usage and the enforced limit.
export const quotaUsageDimensionSchema = z.strictObject({
  used: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});

// Dashboard-only read model: current vs. limit for each tenant quota dimension.
// Empty request body: tenant is resolved from the caller identity, same as listApps.
export const getTenantQuotaUsageRequestSchema = z.strictObject({});

// Returns one dimension entry per quota dimension that has an existing count
// query in the repository. Deployment count is the total across all tenant apps.
export const getTenantQuotaUsageResponseSchema = z.strictObject({
  appCount: quotaUsageDimensionSchema,
  deploymentCount: quotaUsageDimensionSchema,
  aiRequestCount: quotaUsageDimensionSchema.optional(),
});

export const tenantAiUsageHorizonSchema = z.enum(["1h", "24h", "7d", "30d"]);

// Dashboard-only AI usage read model. Tenant is resolved from caller identity;
// the optional horizon controls the WAE reporting window and defaults in handler.
export const getTenantAiUsageMetricsRequestSchema = z.strictObject({
  horizon: tenantAiUsageHorizonSchema.optional(),
});

export const tenantAiUsageSummarySchema = z.strictObject({
  requests: z.number().nonnegative(),
  denied: z.number().nonnegative(),
  errors: z.number().nonnegative(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  totalTokens: z.number().nonnegative(),
  avgLatencyMs: z.number().nonnegative().optional(),
});

export const tenantAiUsageAppSchema = tenantAiUsageSummarySchema.extend({
  appId: idSchema,
  slug: appSlugSchema,
});

export const tenantAiUsageModelSchema = z.strictObject({
  model: z.string().min(1),
  requests: z.number().nonnegative(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  totalTokens: z.number().nonnegative(),
});

export const getTenantAiUsageMetricsResponseSchema = z.strictObject({
  windowLabel: z.string().min(1),
  summary: tenantAiUsageSummarySchema,
  apps: z.array(tenantAiUsageAppSchema),
  models: z.array(tenantAiUsageModelSchema),
});

// One log entry returned by getAppLogs. Fields map directly to the gda_app_logs
// WAE schema columns (blob1=appId, blob2=message, blob3=level, double1=timestampMs).
export const appLogEntrySchema = z.strictObject({
  // ISO 8601 timestamp derived from the WAE double1 (milliseconds since epoch).
  timestamp: z.string().min(1),
  message: z.string(),
  // Log level: "log", "error", "warn", "info", "debug", or WAE-returned value.
  level: z.string().min(1),
});

// Dashboard-only operation: read recent log entries for one app from WAE.
// Tenant isolation is enforced by the handler (caller may only query their own app).
export const getAppLogsRequestSchema = z.strictObject({
  appId: idSchema,
  // How many log entries to return. Defaults to 50 in the handler.
  limit: z.number().int().positive().max(200).optional(),
});

export const getAppLogsResponseSchema = z.strictObject({
  // Log entries newest-first (ordered by timestampMs DESC in the WAE SQL query).
  logs: z.array(appLogEntrySchema),
});

// Dashboard Diff tab: one promoted app version plus the path-level source-change
// summary recorded on the build that produced it (when available). Slice 1 of the
// deploy-to-deploy diff feature — file contents arrive in a later slice.
export const appVersionListItemSchema = z.strictObject({
  appVersion: appVersionSchema,
  // Path list from the build's "source-change-summary" event, if that build emitted one.
  sourceSummary: buildSourceChangeSummarySchema.optional(),
});

// Lists retained AppVersions for one app (newest-first). Dashboard Diff tab only.
export const listAppVersionsRequestSchema = z.strictObject({
  appId: idSchema,
  // Cap retained history; defaults to maxRetainedAppVersionsPerApp (20) in the handler.
  limit: z.number().int().positive().max(20).optional(),
});

export const listAppVersionsResponseSchema = z.strictObject({
  // Newest AppVersion first. Bounded by the app version retention quota.
  versions: z.array(appVersionListItemSchema),
  // Latest production deployment's appVersionId, when a deployment exists.
  activeAppVersionId: idSchema.optional(),
});

// Diff tab slice 2: one file's content pair between two source commits.
// Pierre's FileDiff takes before/after text; binary/truncated files omit contents.
export const sourceDiffFileStatusSchema = z.enum([
  "added",
  "deleted",
  "modified",
  "renamed",
]);

export const sourceDiffFileSchema = z.strictObject({
  path: z.string().min(1),
  // Present when git reported a rename (status R*).
  previousPath: z.string().min(1).optional(),
  status: sourceDiffFileStatusSchema,
  // UTF-8 text at base commit; omitted for added files, binary, or unavailable.
  before: z.string().optional(),
  // UTF-8 text at head commit; omitted for deleted files, binary, or unavailable.
  after: z.string().optional(),
  // True when content exceeded the per-file byte cap and was truncated/omitted.
  truncated: z.boolean().optional(),
  // True when the file looks binary (null bytes) or is not valid UTF-8 text.
  binary: z.boolean().optional(),
});

// Compares source trees of two retained AppVersions (commit SHAs). Dashboard Diff
// tab only. Content is produced server-side via Artifacts binding reads
// (readCommit/readTree/readBlob); no Sandbox clone.
export const diffAppSourceRequestSchema = z.strictObject({
  appId: idSchema,
  baseAppVersionId: idSchema,
  headAppVersionId: idSchema,
});

export const diffAppSourceResponseSchema = z.strictObject({
  base: z.strictObject({
    appVersionId: idSchema,
    sourceIdentity: sourceIdentitySchema,
  }),
  head: z.strictObject({
    appVersionId: idSchema,
    sourceIdentity: sourceIdentitySchema,
  }),
  // Total paths reported by git diff (may exceed files.length when capped).
  filesChanged: z.number().int().nonnegative(),
  // Capped file content pairs for the dashboard Pierre renderer.
  files: z.array(sourceDiffFileSchema),
});

// Dashboard Config tab: returns the platform-synthesized wrangler config
// persisted on the latest deployment. Read-only; tenant isolation enforced by
// the handler (caller may only read their own app's config). Not MCP-exposed.
export const getAppConfigRequestSchema = z.strictObject({
  appId: idSchema,
});

export const getAppConfigResponseSchema = z.strictObject({
  // The platform-synthesized config (what the platform deployed). Absent when no
  // deployment exists, the deployment failed, or the deployment predates config
  // persistence (e.g. stub deployer or older prototype records).
  config: wfpDeployedConfigSchema.optional(),
});

// Export inferred types from schemas to avoid drifting runtime and compile-time shapes.
export type Actor = z.infer<typeof actorSchema>;
export type Tenant = z.infer<typeof tenantSchema>;
export type Template = z.infer<typeof templateSchema>;
export type EditablePath = z.infer<typeof editablePathSchema>;
export type CapabilityKind = z.infer<typeof capabilityKindSchema>;
export type CapabilityGrant = z.infer<typeof capabilityGrantSchema>;
export type TemplateVersion = z.infer<typeof templateVersionSchema>;
export type ArtifactContract = z.infer<typeof artifactContractSchema>;
export type ArtifactDeployTarget = z.infer<typeof artifactDeployTargetSchema>;
export type SourceRepository = z.infer<typeof sourceRepositorySchema>;
export type SourceRepositoryLineage = z.infer<typeof sourceRepositoryLineageSchema>;
export type SourceRepositoryCredential = z.infer<
  typeof sourceRepositoryCredentialSchema
>;
export type SourceIdentity = z.infer<typeof sourceIdentitySchema>;
export type ArtifactIdentity = z.infer<typeof artifactIdentitySchema>;
export type AppArchiveCleanupStatus = z.infer<typeof appArchiveCleanupStatusSchema>;
export type AppArchiveCleanup = z.infer<typeof appArchiveCleanupSchema>;
export type App = z.infer<typeof appSchema>;
export type BuildAttemptStatus = z.infer<typeof buildAttemptStatusSchema>;
export type BuildAttempt = z.infer<typeof buildAttemptSchema>;
export type BuildSession = z.infer<typeof buildSessionSchema>;
export type SourcePolicyBoundary = z.infer<typeof sourcePolicyBoundarySchema>;
export type BuildSourceChangeSummary = z.infer<typeof buildSourceChangeSummarySchema>;
export type BuildProgressEvent = z.infer<typeof buildProgressEventSchema>;
export type AppVersion = z.infer<typeof appVersionSchema>;
export type Deployment = z.infer<typeof deploymentSchema>;
export type WfpDeployedConfig = z.infer<typeof wfpDeployedConfigSchema>;
export type PolicyDecision = z.infer<typeof policyDecisionSchema>;
export type QuotaDimensions = z.infer<typeof quotaDimensionsSchema>;
export type ListAppsRequest = z.infer<typeof listAppsRequestSchema>;
export type ListAppsResponse = z.infer<typeof listAppsResponseSchema>;
export type ListTemplatesRequest = z.infer<typeof listTemplatesRequestSchema>;
export type ListTemplatesResponse = z.infer<typeof listTemplatesResponseSchema>;
export type CreateAppRequest = z.infer<typeof createAppRequestSchema>;
export type CreateAppResponse = z.infer<typeof createAppResponseSchema>;
export type ArchiveAppRequest = z.infer<typeof archiveAppRequestSchema>;
export type ArchiveAppResponse = z.infer<typeof archiveAppResponseSchema>;
export type GetAppDeploymentInstructionsRequest = z.infer<
  typeof getAppDeploymentInstructionsRequestSchema
>;
export type GetAppDeploymentInstructionsResponse = z.infer<
  typeof getAppDeploymentInstructionsResponseSchema
>;
export type AppRouteResolutionResponse = z.infer<
  typeof appRouteResolutionResponseSchema
>;
export type PrepareSourceRepositoryRequest = z.infer<
  typeof prepareSourceRepositoryRequestSchema
>;
export type PrepareSourceRepositoryResponse = z.infer<
  typeof prepareSourceRepositoryResponseSchema
>;
export type MintSourceRepositoryCredentialRequest = z.infer<
  typeof mintSourceRepositoryCredentialRequestSchema
>;
export type MintSourceRepositoryCredentialResponse = z.infer<
  typeof mintSourceRepositoryCredentialResponseSchema
>;
export type SimulateSourcePushRequest = z.infer<
  typeof simulateSourcePushRequestSchema
>;
export type SimulateSourcePushResponse = z.infer<
  typeof simulateSourcePushResponseSchema
>;
export type DiagnosticMetadata = z.infer<typeof diagnosticMetadataSchema>;
export type MockArtifactsPushEvent = z.infer<typeof mockArtifactsPushEventSchema>;
export type ArtifactsRepoPushedEvent = z.infer<typeof artifactsRepoPushedEventSchema>;
export type EnqueueMockArtifactsPushRequest = z.infer<
  typeof enqueueMockArtifactsPushRequestSchema
>;
export type EnqueueMockArtifactsPushResponse = z.infer<
  typeof enqueueMockArtifactsPushResponseSchema
>;
export type FindBuildAttemptBySourceRequest = z.infer<
  typeof findBuildAttemptBySourceRequestSchema
>;
export type FindBuildAttemptBySourceResponse = z.infer<
  typeof findBuildAttemptBySourceResponseSchema
>;
export type GetBuildSessionSnapshotRequest = z.infer<
  typeof getBuildSessionSnapshotRequestSchema
>;
export type GetBuildSessionSnapshotResponse = z.infer<
  typeof getBuildSessionSnapshotResponseSchema
>;
export type GetCurrentBuildForAppRequest = z.infer<
  typeof getCurrentBuildForAppRequestSchema
>;
export type GetCurrentBuildForAppResponse = z.infer<
  typeof getCurrentBuildForAppResponseSchema
>;
export type PlatformOverviewHorizon = z.infer<typeof platformOverviewHorizonSchema>;
export type GetPlatformOverviewRequest = z.infer<
  typeof getPlatformOverviewRequestSchema
>;
export type PlatformBuildSummary = z.infer<typeof platformBuildSummarySchema>;
export type PlatformBuildRow = z.infer<typeof platformBuildRowSchema>;
export type PlatformUserSummary = z.infer<typeof platformUserSummarySchema>;
export type GetPlatformOverviewResponse = z.infer<
  typeof getPlatformOverviewResponseSchema
>;
export type QueryAppDatabaseRequest = z.infer<typeof queryAppDatabaseRequestSchema>;
export type QueryAppDatabaseStatementResult = z.infer<
  typeof queryAppDatabaseStatementResultSchema
>;
export type QueryAppDatabaseResponse = z.infer<typeof queryAppDatabaseResponseSchema>;
export type ApproveBuildRequest = z.infer<typeof approveBuildRequestSchema>;
export type ApproveBuildResponse = z.infer<typeof approveBuildResponseSchema>;
export type ListAppPolicyDecisionsRequest = z.infer<typeof listAppPolicyDecisionsRequestSchema>;
export type ListAppPolicyDecisionsResponse = z.infer<typeof listAppPolicyDecisionsResponseSchema>;
export type QuotaUsageDimension = z.infer<typeof quotaUsageDimensionSchema>;
export type GetTenantQuotaUsageRequest = z.infer<typeof getTenantQuotaUsageRequestSchema>;
export type GetTenantQuotaUsageResponse = z.infer<typeof getTenantQuotaUsageResponseSchema>;
export type TenantAiUsageHorizon = z.infer<typeof tenantAiUsageHorizonSchema>;
export type GetTenantAiUsageMetricsRequest = z.infer<
  typeof getTenantAiUsageMetricsRequestSchema
>;
export type TenantAiUsageSummary = z.infer<typeof tenantAiUsageSummarySchema>;
export type TenantAiUsageApp = z.infer<typeof tenantAiUsageAppSchema>;
export type TenantAiUsageModel = z.infer<typeof tenantAiUsageModelSchema>;
export type GetTenantAiUsageMetricsResponse = z.infer<
  typeof getTenantAiUsageMetricsResponseSchema
>;
export type AppLogEntry = z.infer<typeof appLogEntrySchema>;
export type GetAppLogsRequest = z.infer<typeof getAppLogsRequestSchema>;
export type GetAppLogsResponse = z.infer<typeof getAppLogsResponseSchema>;
export type AppVersionListItem = z.infer<typeof appVersionListItemSchema>;
export type ListAppVersionsRequest = z.infer<typeof listAppVersionsRequestSchema>;
export type ListAppVersionsResponse = z.infer<typeof listAppVersionsResponseSchema>;
export type SourceDiffFileStatus = z.infer<typeof sourceDiffFileStatusSchema>;
export type SourceDiffFile = z.infer<typeof sourceDiffFileSchema>;
export type DiffAppSourceRequest = z.infer<typeof diffAppSourceRequestSchema>;
export type DiffAppSourceResponse = z.infer<typeof diffAppSourceResponseSchema>;
export type GetAppConfigRequest = z.infer<typeof getAppConfigRequestSchema>;
export type GetAppConfigResponse = z.infer<typeof getAppConfigResponseSchema>;
