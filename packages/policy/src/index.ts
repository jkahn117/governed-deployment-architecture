import {
  type App,
  type ArtifactIdentity,
  type BuildAttempt,
  type CapabilityKind,
  type PolicyDecision,
  type QuotaDimensions,
  type Template,
  type TemplateVersion,
  policyDecisionSchema,
} from "@gda/contracts";

/**
 * Pure policy evaluators for the governed deployment prototype.
 *
 * The future control plane owns state loading, persistence, credentials, and side
 * effects. This package only evaluates supplied facts and returns auditable
 * allow/deny decisions, keeping the policy boundary easy to test and import from
 * HTTP handlers, MCP tools, queue consumers, and Workflow steps.
 */

// The prototype intentionally supports one production target. Two template
// kinds are now supported: assets-only static apps and worker apps that ship a
// runnable module (and may use a platform-provisioned D1 binding).
export const prototypeDeploymentTarget = "production";
export const staticAppTemplateKind = "static-app";
export const workerAppTemplateKind = "worker-app";

// SHIM(capability-entitlement): placeholder allowlist standing in for real
// tenant-level capability entitlement (e.g. plan-gated access), which does not
// exist yet in the prototype (ADR-0005 "Open questions"). Every capability
// listed here is unconditionally available to every tenant until that
// entitlement data model is built; a capability not listed here denies the
// whole build promotion (see evaluateCapabilityEntitlement below).
export const supportedCapabilities: CapabilityKind[] = ["d1", "ai"];

// The build command and output directory are platform-owned for every template
// kind in the prototype: tenants choose a template but never the build shape.
const platformOwnedBuildCommand = "pnpm run build";

// Documentation-only paths that are editable in every template regardless of the
// template's own editablePaths. These never affect the dependency, build, or
// deploy shape, so a tenant (or an LLM acting for one) editing them must not be
// denied. Platform-shape files (package.json, build config, etc.) are still
// rejected because they are not in this list and not in any template's
// editablePaths. Prefix-matched the same way as template editablePaths.
//
// Exported because the build runner's platform-owned overlay must skip the same
// tenant-editable surface (template editablePaths + this docs allowlist) when it
// refreshes platform files onto a checkout, so overlaying never clobbers a
// tenant's doc edits. Keeping this the single source of truth avoids the two
// lists drifting apart.
export const alwaysEditablePaths = ["README.md", "docs/", "LICENSE", ".gitignore"];

// Each supported template kind has one platform-owned package and serving shape.
const artifactShapeByTemplateKind: Record<
  string,
  { outputDirectory: string; deployTarget: string }
> = {
  [staticAppTemplateKind]: {
    outputDirectory: "dist/client",
    deployTarget: "wfp-assets",
  },
  [workerAppTemplateKind]: {
    outputDirectory: "dist",
    deployTarget: "wfp-worker",
  },
};

// Context is supplied by the control plane so policy stays stateless and auditable.
export type PolicyEvaluationContext = {
  decisionId: string;
  tenantId: string;
  actorId: string;
  operation: string;
  createdAt: string;
  appId?: string;
};

// Usage values are optional because not every operation needs every quota dimension.
export type QuotaUsage = {
  appCountForTenant?: number;
  retainedAppVersionCountForApp?: number;
  sourceRepositorySizeBytes?: number;
  builtArtifactSizeBytes?: number;
  canonicalBuildDurationSeconds?: number;
  retainedDeploymentCountForApp?: number;
  retainedAuditEventCountForApp?: number;
};

// App creation checks template selection and tenant-level app quota only.
export type CreateAppPolicyInput = {
  context: PolicyEvaluationContext;
  requestedTemplateId: string;
  requestedTemplateVersionId: string;
  template: Template;
  templateVersion: TemplateVersion;
  quotaLimits: QuotaDimensions;
  quotaUsage: Pick<QuotaUsage, "appCountForTenant">;
};

// Repository preparation checks ownership and template compatibility before side effects.
export type PrepareSourceRepositoryPolicyInput = {
  context: PolicyEvaluationContext;
  app: App;
  template: Template;
  templateVersion: TemplateVersion;
};

// Source changes model the Artifacts push-event gate before build orchestration starts.
export type SourceChangePolicyInput = {
  context: PolicyEvaluationContext;
  app: App;
  template: Template;
  templateVersion: TemplateVersion;
  changedPaths: string[];
  pushedRef: string;
  quotaLimits: QuotaDimensions;
  quotaUsage: Pick<QuotaUsage, "sourceRepositorySizeBytes">;
};

// Build promotion is the final gate before creating AppVersion and Deployment records.
export type BuildPromotionPolicyInput = {
  context: PolicyEvaluationContext;
  app: App;
  template: Template;
  templateVersion: TemplateVersion;
  buildAttempt: BuildAttempt;
  artifactIdentity: ArtifactIdentity;
  buildCommand: string;
  outputDirectory: string;
  target: typeof prototypeDeploymentTarget;
  quotaLimits: QuotaDimensions;
  quotaUsage: Pick<
    QuotaUsage,
    | "builtArtifactSizeBytes"
    | "canonicalBuildDurationSeconds"
    | "retainedAppVersionCountForApp"
    | "retainedDeploymentCountForApp"
    | "retainedAuditEventCountForApp"
  >;
};

// Governed SQL access checks the tenant-owned app boundary before the control
// plane proxies SQL to the app's platform-provisioned database (ADR-0003).
export type QueryAppDatabasePolicyInput = {
  context: PolicyEvaluationContext;
  app: App | undefined;
};

// App archival authorizes the lifecycle transition and cleanup retry together.
export type ArchiveAppPolicyInput = {
  context: PolicyEvaluationContext;
  app: App | undefined;
};

// Evaluates whether a tenant may create an app from the selected template version.
export function evaluateCreateAppPolicy(
  input: CreateAppPolicyInput,
): PolicyDecision {
  const reasons = [
    ...evaluateTemplateSelection({
      requestedTemplateId: input.requestedTemplateId,
      requestedTemplateVersionId: input.requestedTemplateVersionId,
      template: input.template,
      templateVersion: input.templateVersion,
    }),
    ...evaluateTemplateContract(input.template, input.templateVersion),
    ...denyWhenAtOrAboveQuota(
      input.quotaUsage.appCountForTenant,
      input.quotaLimits.maxAppsPerTenant,
      "tenant app quota exceeded",
    ),
  ];

  return createPolicyDecision(input.context, reasons);
}

// Evaluates lazy Artifacts repository provisioning for an existing app.
export function evaluatePrepareSourceRepositoryPolicy(
  input: PrepareSourceRepositoryPolicyInput,
): PolicyDecision {
  const reasons = [
    ...evaluateOwnedApp(input.context, input.app),
    ...evaluateAppTemplate(input.app, input.template, input.templateVersion),
    ...evaluateTemplateContract(input.template, input.templateVersion),
  ];

  return createPolicyDecision(input.context, reasons);
}

// Archived apps remain eligible so an authenticated tenant can retry cleanup.
export function evaluateArchiveAppPolicy(input: ArchiveAppPolicyInput): PolicyDecision {
  return createPolicyDecision(input.context, evaluateOwnedApp(input.context, input.app));
}

// Evaluates whether an Artifacts push should become a canonical build attempt.
export function evaluateSourceChangePolicy(
  input: SourceChangePolicyInput,
): PolicyDecision {
  const reasons = [
    ...evaluateOwnedApp(input.context, input.app),
    ...evaluateActiveApp(input.app),
    ...evaluateAppTemplate(input.app, input.template, input.templateVersion),
    ...evaluateTemplateContract(input.template, input.templateVersion),
    ...evaluateDeployBranch(input.app, input.pushedRef),
    ...evaluateEditablePaths(input.templateVersion, input.changedPaths),
    ...denyWhenAboveQuota(
      input.quotaUsage.sourceRepositorySizeBytes,
      input.quotaLimits.maxSourceRepositorySizeBytes,
      "source repository size quota exceeded",
    ),
  ];

  return createPolicyDecision(input.context, reasons);
}

// Evaluates whether a successful canonical build may be promoted to production.
export function evaluateBuildPromotionPolicy(
  input: BuildPromotionPolicyInput,
): PolicyDecision {
  const reasons = [
    ...evaluateOwnedApp(input.context, input.app),
    ...evaluateActiveApp(input.app),
    ...evaluateAppTemplate(input.app, input.template, input.templateVersion),
    ...evaluateTemplateContract(input.template, input.templateVersion),
    ...evaluateBuildAttempt(input.app, input.buildAttempt),
    ...evaluateArtifactIdentity(input.template, input.templateVersion, input.artifactIdentity),
    ...evaluateBuildContract(input.templateVersion, input.buildCommand, input.outputDirectory),
    ...evaluateDeploymentTarget(input.target),
    ...evaluateCapabilityEntitlement(input.templateVersion),
    ...denyWhenAtOrAboveQuota(
      input.quotaUsage.retainedAppVersionCountForApp,
      input.quotaLimits.maxRetainedAppVersionsPerApp,
      "retained app version quota exceeded",
    ),
    ...denyWhenAtOrAboveQuota(
      input.quotaUsage.retainedDeploymentCountForApp,
      input.quotaLimits.maxRetainedDeploymentsPerApp,
      "retained deployment quota exceeded",
    ),
    ...denyWhenAtOrAboveQuota(
      input.quotaUsage.retainedAuditEventCountForApp,
      input.quotaLimits.maxRetainedAuditEventsPerApp,
      "retained audit event quota exceeded",
    ),
    ...denyWhenAboveQuota(
      input.quotaUsage.builtArtifactSizeBytes,
      input.quotaLimits.maxBuiltArtifactSizeBytes,
      "built artifact size quota exceeded",
    ),
    ...denyWhenAboveQuota(
      input.quotaUsage.canonicalBuildDurationSeconds,
      input.quotaLimits.maxCanonicalBuildDurationSeconds,
      "canonical build duration quota exceeded",
    ),
  ];

  return createPolicyDecision(input.context, reasons);
}

// Evaluates whether the caller may query the app's platform-owned database.
// Prototype SQL policy is intentionally app-level only: arbitrary statements are
// allowed after tenant ownership and database existence pass (ADR-0003).
export function evaluateQueryAppDatabasePolicy(
  input: QueryAppDatabasePolicyInput,
): PolicyDecision {
  const reasons = [
    ...evaluateOwnedApp(input.context, input.app),
    ...evaluateProvisionedDatabase(input.app),
  ];

  return createPolicyDecision(input.context, reasons);
}

// Confirms user-selected template ids match the resolved catalog entries.
function evaluateTemplateSelection(input: {
  requestedTemplateId: string;
  requestedTemplateVersionId: string;
  template: Template;
  templateVersion: TemplateVersion;
}): string[] {
  const reasons: string[] = [];

  if (input.requestedTemplateId !== input.template.id) {
    reasons.push("requested template does not match resolved template");
  }

  if (input.requestedTemplateVersionId !== input.templateVersion.id) {
    reasons.push("requested template version does not match resolved version");
  }

  return reasons;
}

// Named owned-app seam: every app-scoped policy first proves the app exists,
// belongs to the caller's tenant, and matches any app id already stamped into the
// policy context. This keeps tenant ownership semantics consistent across ops.
function evaluateOwnedApp(context: PolicyEvaluationContext, app: App | undefined): string[] {
  if (app === undefined) {
    return ["app was not found"];
  }

  return evaluateAppOwnership(context, app);
}

// Archived apps remain readable for history but cannot enter build or promotion paths.
function evaluateActiveApp(app: App | undefined): string[] {
  return app?.status === "archived" ? ["app is archived"] : [];
}

// Prevents cross-tenant access and mismatched app targets at the policy boundary.
function evaluateAppOwnership(context: PolicyEvaluationContext, app: App): string[] {
  const reasons: string[] = [];

  if (context.tenantId !== app.tenantId) {
    reasons.push("app does not belong to tenant");
  }

  if (context.appId !== undefined && context.appId !== app.id) {
    reasons.push("policy context app does not match target app");
  }

  return reasons;
}

// Governed SQL requires a D1 capability grant that the platform has already
// provisioned for this app (ADR-0005). Static apps and not-yet-deployed
// worker-apps fail here.
function evaluateProvisionedDatabase(app: App | undefined): string[] {
  if (app === undefined || app.capabilityGrants.some((grant) => grant.capability === "d1")) {
    return [];
  }

  return ["app has no provisioned database"];
}

// Ensures the app remains pinned to the template version recorded at creation time.
function evaluateAppTemplate(
  app: App,
  template: Template,
  templateVersion: TemplateVersion,
): string[] {
  const reasons: string[] = [];

  if (app.templateId !== template.id) {
    reasons.push("app template does not match resolved template");
  }

  if (app.templateVersionId !== templateVersion.id) {
    reasons.push("app template version does not match resolved version");
  }

  if (templateVersion.templateId !== template.id) {
    reasons.push("template version does not belong to template");
  }

  return reasons;
}

// Enforces the platform-owned build shape and kind->deploy-target consistency
// for any supported template kind. Tenants may pick a template but never its
// build command, output directory, or serving target; a template (or future
// registry edit) that drifts from the platform contract is denied here.
function evaluateTemplateContract(
  template: Template,
  templateVersion: TemplateVersion,
): string[] {
  const reasons: string[] = [];

  const expectedShape = artifactShapeByTemplateKind[template.kind];

  // An unknown kind has no platform contract to check against, so stop here.
  if (expectedShape === undefined) {
    reasons.push("unsupported template kind");
    return reasons;
  }

  if (templateVersion.buildCommand !== platformOwnedBuildCommand) {
    reasons.push("template build command must be platform-owned");
  }

  if (templateVersion.outputDirectory !== expectedShape.outputDirectory) {
    reasons.push("template output directory must be platform-owned");
  }

  // The artifact contract's deploy target must match the kind's required target.
  if (templateVersion.artifactContract.deployTarget !== expectedShape.deployTarget) {
    reasons.push("template deploy target does not match template kind");
  }

  return reasons;
}

// Keeps the Git-push trigger scoped to the app's configured deploy branch.
function evaluateDeployBranch(app: App, pushedRef: string): string[] {
  if (app.sourceRepository === undefined) {
    return ["app source repository is not prepared"];
  }

  const expectedRef = `refs/heads/${app.sourceRepository.deployBranch}`;

  if (pushedRef !== expectedRef && pushedRef !== app.sourceRepository.deployBranch) {
    return ["push ref is not the app deploy branch"];
  }

  return [];
}

// Enforces the tenant-editable surface defined by the template registry.
function evaluateEditablePaths(
  templateVersion: TemplateVersion,
  changedPaths: string[],
): string[] {
  // Template-declared editable surface plus the shared documentation allowlist.
  const editablePaths = [
    ...templateVersion.editablePaths.map((editablePath) => normalizePath(editablePath.path)),
    ...alwaysEditablePaths.map((path) => normalizePath(path)),
  ];

  return changedPaths.flatMap((changedPath) => {
    const normalizedPath = normalizePath(changedPath);

    if (normalizedPath.length === 0 || normalizedPath.includes("../")) {
      return [`unsupported changed path: ${changedPath}`];
    }

    const isEditable = editablePaths.some((editablePath) =>
      normalizedPath.startsWith(editablePath),
    );

    return isEditable ? [] : [`unsupported changed path: ${changedPath}`];
  });
}

// Validates the build attempt is the successful canonical build for this app.
function evaluateBuildAttempt(app: App, buildAttempt: BuildAttempt): string[] {
  const reasons: string[] = [];

  if (buildAttempt.appId !== app.id) {
    reasons.push("build attempt does not belong to app");
  }

  if (buildAttempt.tenantId !== app.tenantId) {
    reasons.push("build attempt does not belong to tenant");
  }

  if (buildAttempt.status !== "succeeded") {
    reasons.push("build attempt has not succeeded");
  }

  if (
    app.sourceRepository !== undefined &&
    buildAttempt.sourceIdentity.deployBranch !== app.sourceRepository.deployBranch
  ) {
    reasons.push("build attempt source branch is not the app deploy branch");
  }

  return reasons;
}

// Ensures produced artifacts still identify the selected template contract.
function evaluateArtifactIdentity(
  template: Template,
  templateVersion: TemplateVersion,
  artifactIdentity: ArtifactIdentity,
): string[] {
  const reasons: string[] = [];

  if (artifactIdentity.templateId !== template.id) {
    reasons.push("artifact template does not match resolved template");
  }

  if (artifactIdentity.templateVersionId !== templateVersion.id) {
    reasons.push("artifact template version does not match resolved version");
  }

  return reasons;
}

// Guards against tenant- or runner-supplied build settings replacing the template contract.
function evaluateBuildContract(
  templateVersion: TemplateVersion,
  buildCommand: string,
  outputDirectory: string,
): string[] {
  const reasons: string[] = [];

  if (buildCommand !== templateVersion.buildCommand) {
    reasons.push("build command does not match template contract");
  }

  if (outputDirectory !== templateVersion.outputDirectory) {
    reasons.push("output directory does not match template contract");
  }

  return reasons;
}

// The prototype only promotes to the single production deployment target.
function evaluateDeploymentTarget(target: string): string[] {
  return target === prototypeDeploymentTarget ? [] : ["unsupported deployment target"];
}

// Denies promotion if the template declares a capability the platform has no
// entitlement support for yet (ADR-0005 section 7). Capability grants are
// all-or-nothing per promotion: one unsupported capability denies the whole
// build, the same way a quota breach does, rather than silently omitting it.
function evaluateCapabilityEntitlement(templateVersion: TemplateVersion): string[] {
  return templateVersion.capabilities
    .filter((capability) => !supportedCapabilities.includes(capability))
    .map((capability) => `template declares unsupported capability: ${capability}`);
}

// Count-based retention quotas deny the next write when the limit is already full.
function denyWhenAtOrAboveQuota(
  usage: number | undefined,
  limit: number,
  reason: string,
): string[] {
  return usage !== undefined && usage >= limit ? [reason] : [];
}

// Measured resource quotas deny only after the observed usage exceeds the limit.
function denyWhenAboveQuota(
  usage: number | undefined,
  limit: number,
  reason: string,
): string[] {
  return usage !== undefined && usage > limit ? [reason] : [];
}

// Normalizes check results into the shared PolicyDecision contract.
function createPolicyDecision(
  context: PolicyEvaluationContext,
  denialReasons: string[],
): PolicyDecision {
  const decision = {
    id: context.decisionId,
    tenantId: context.tenantId,
    actorId: context.actorId,
    operation: context.operation,
    decision: denialReasons.length === 0 ? "allow" : "deny",
    reasons: denialReasons.length === 0 ? ["policy checks passed"] : denialReasons,
    createdAt: context.createdAt,
  } satisfies Omit<PolicyDecision, "appId">;

  if (context.appId === undefined) {
    return policyDecisionSchema.parse(decision);
  }

  return policyDecisionSchema.parse({
    ...decision,
    appId: context.appId,
  });
}

// Treat paths as directory prefixes so editable areas apply to nested files.
function normalizePath(path: string): string {
  const normalizedPath = path.replace(/^\.\//, "").replace(/^\/+/, "");
  return normalizedPath.endsWith("/") ? normalizedPath : `${normalizedPath}/`;
}
