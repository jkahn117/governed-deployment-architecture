import {
  type CanonicalBuildWorkflowResult,
  createPromotionCompletedEvent,
  createSuccessfulBuildUpdate,
} from "@gda/build-lifecycle";
import type { App, AppVersion, BuildAttempt, BuildSession, Deployment } from "@gda/contracts";
import { evaluateBuildPromotionPolicy, prototypeDeploymentTarget } from "@gda/policy";

import { findTemplateFacts } from "../apps/app-access.js";
import { deploymentQuotaWindowHours, prototypeQuotaLimits } from "../config.js";
import { createId } from "../lib.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import { withPolicyGate } from "../policy.js";
import { persistBuildAttemptTransition } from "./build-attempt-transition.js";
import { destroyBuildExecutionState } from "./destroy-build-execution-state.js";
import { recordFailedBuildState } from "./terminal-failure.js";
import type { ExecutePromotionInput } from "./types.js";

/**
 * Promotion phase after human approval (ADR-0009).
 *
 * Policy audit is durable before any AppVersion / capability / deploy side
 * effect. Deploy consumes ArtifactStore identity (ADR-0002), not runner
 * snapshots. Stage cursors make retries idempotent (one AppVersion + one
 * Deployment). Terminal cleanup destroys the review sandbox via
 * reviewSandboxManager when wired (operational handle only).
 *
 * Worker-app and static-app share this phase after the same approve gate
 * (`artifactIdentity` + preview window). Worker extras (capability provision,
 * D1 migration follow-up, `wfp-worker` adapter selection) run only from the
 * template's declared capabilities/deployTarget — never a second intake or
 * runner-owned publication. Deployment authority stays on control-plane
 * deployer adapters (ADR-0001 / ADR-0005).
 */
export async function executePromotion(
  input: ExecutePromotionInput,
): Promise<CanonicalBuildWorkflowResult> {
  const {
    repository,
    buildSession: sessionObject,
    deployerForTarget,
    payload,
    buildResult,
    reviewSandboxManager,
  } = input;
  const now = payload.now;

  let buildAttempt = await repository.getBuildAttempt(payload.buildAttemptId);
  const buildSession = await repository.getBuildSession(payload.buildSessionId);

  if (buildAttempt === undefined || buildSession === undefined) {
    throw new Error(`promotion build records were not found: ${payload.buildAttemptId}`);
  }

  if (buildAttempt.promotion?.lastCompletedStage === "terminal-completed") {
    return replayTerminalPromotion({
      repository,
      sessionObject,
      buildAttempt,
      buildSession,
      now,
    });
  }

  let appRecord = await repository.getApp(payload.appId);

  if (appRecord === undefined) {
    throw new Error(`promotion app was not found: ${payload.appId}`);
  }

  // Reuse the shared registry lookup, but keep the throwing behavior: this runs
  // inside the Workflow, not an HTTP handler, so there is no JsonResult to return.
  const templateFacts = findTemplateFacts(appRecord);

  if (templateFacts === undefined) {
    throw new Error(`promotion template metadata was not found: ${appRecord.id}`);
  }

  const { template, templateVersion } = templateFacts;

  if (buildAttempt.promotion === undefined) {
    // Allocate every promotion identity before governed work. A lost save
    // response is recovered by re-reading this Build Attempt on the next retry.
    buildAttempt = {
      ...buildAttempt,
      promotion: {
        policyDecisionId: createId("policy"),
        appVersionId: createId("version"),
        deploymentId: createId("deployment"),
        lastCompletedStage: "identities-allocated",
      },
    };
    await repository.saveBuildAttempt(buildAttempt);
  }

  const promotion = buildAttempt.promotion;

  if (promotion === undefined) {
    throw new Error(`promotion identities were not persisted: ${buildAttempt.id}`);
  }

  let buildPromotionPolicyDecision = await repository.getPolicyDecision(promotion.policyDecisionId);

  if (!hasCompletedPromotionStage(buildAttempt, "policy-recorded")) {
    if (buildPromotionPolicyDecision === undefined) {
      const succeeded = createSuccessfulBuildUpdate({ buildAttempt, buildSession, now });
      buildPromotionPolicyDecision = evaluateBuildPromotionPolicy({
        context: {
          decisionId: promotion.policyDecisionId,
          tenantId: appRecord.tenantId,
          actorId: payload.actorId,
          operation: "canonicalBuildWorkflow.buildPromotion",
          appId: appRecord.id,
          createdAt: now,
        },
        app: appRecord,
        template,
        templateVersion,
        buildAttempt: succeeded.buildAttempt,
        artifactIdentity: buildResult.artifactIdentity,
        buildCommand: templateVersion.buildCommand,
        outputDirectory: templateVersion.outputDirectory,
        target: prototypeDeploymentTarget,
        quotaLimits: prototypeQuotaLimits,
        quotaUsage: {
          builtArtifactSizeBytes: 1024,
          canonicalBuildDurationSeconds: 1,
          retainedAppVersionCountForApp: await repository.countAppVersionsForApp(appRecord.id),
          // Rolling window counts let deployment quota recover instead of becoming lifetime-only.
          retainedDeploymentCountForApp: await repository.countDeploymentsForApp(
            appRecord.id,
            new Date(Date.parse(now) - deploymentQuotaWindowHours * 60 * 60 * 1000).toISOString(),
          ),
          retainedAuditEventCountForApp: await repository.countPolicyDecisionsForApp(appRecord.id),
        },
      });
      // PROTECTED POLICY BOUNDARY: this audit fact is durable before any
      // AppVersion, capability, migration, or deployment side effect begins.
      await withPolicyGate({ repository, decision: buildPromotionPolicyDecision });
    }

    buildAttempt = await completePromotionStage(repository, buildAttempt, "policy-recorded");
  } else if (buildPromotionPolicyDecision === undefined) {
    throw new Error(`promotion policy checkpoint is missing: ${promotion.policyDecisionId}`);
  }

  if (buildPromotionPolicyDecision === undefined) {
    throw new Error(`promotion policy decision was not recovered: ${buildAttempt.id}`);
  }

  if (buildPromotionPolicyDecision.decision === "deny") {
    await cleanupBuildSandbox({ reviewSandboxManager, buildAttempt });
    return finishPromotionFailure({
      repository,
      sessionObject,
      buildAttempt,
      buildSession,
      now,
      failureMessage: `policy denied build promotion: ${buildPromotionPolicyDecision.reasons.join(", ")}`,
    });
  }

  let appVersion = await repository.getAppVersion(promotion.appVersionId);

  if (!hasCompletedPromotionStage(buildAttempt, "app-version-created")) {
    if (appVersion === undefined) {
      appVersion = {
        id: promotion.appVersionId,
        appId: appRecord.id,
        tenantId: appRecord.tenantId,
        templateId: template.id,
        templateVersionId: templateVersion.id,
        buildAttemptId: buildAttempt.id,
        sourceIdentity: payload.sourceIdentity,
        artifactIdentity: buildResult.artifactIdentity,
        createdAt: now,
      };
      await repository.saveAppVersion(appVersion);
    }

    buildAttempt = await completePromotionStage(repository, buildAttempt, "app-version-created");
  } else if (appVersion === undefined) {
    throw new Error(`promotion App Version checkpoint is missing: ${promotion.appVersionId}`);
  }

  if (appVersion === undefined) {
    throw new Error(`promotion App Version was not recovered: ${buildAttempt.id}`);
  }

  // Archival can race with approval; re-read before any capability side effect.
  appRecord = await requireActivePromotionApp({
    repository,
    appId: payload.appId,
  });

  const priorDeployment = await repository.getDeployment(promotion.deploymentId);

  if (priorDeployment?.status === "failed") {
    await cleanupBuildSandbox({ reviewSandboxManager, buildAttempt });
    return finishPromotionFailure({
      repository,
      sessionObject,
      buildAttempt,
      buildSession,
      now,
      failureMessage: deploymentFailureMessage(priorDeployment),
    });
  }

  // Provision (and later, migrate/bind) exactly the capabilities the template
  // version declares (ADR-0005) — not "every worker-app gets D1", which was the
  // pre-ADR-0005 hardcoded rule. `capabilityGrants` accumulates across the loop
  // below so the eventual deploy call carries every grant, old and new.
  let capabilityGrants = appRecord.capabilityGrants;
  const appCapabilities = input.appCapabilities;
  const declaredCapabilityKinds = [...new Set(templateVersion.capabilities)];

  if (!hasCompletedPromotionStage(buildAttempt, "capabilities-prepared")) {
    for (const capabilityKind of declaredCapabilityKinds) {
      const existingGrant = capabilityGrants.find((grant) => grant.capability === capabilityKind);

      if (existingGrant === undefined) {
        const grant = await appCapabilities[capabilityKind].provision({
          app: appRecord,
          grantedAt: now,
        });
        capabilityGrants = [...capabilityGrants, grant];
        appRecord = { ...appRecord, capabilityGrants, updatedAt: now };
        if (!(await repository.saveAppIfActive(appRecord))) {
          throw new Error(`promotion app is archived: ${appRecord.id}`);
        }
      }
    }

    buildAttempt = await completePromotionStage(repository, buildAttempt, "capabilities-prepared");
  } else if (
    declaredCapabilityKinds.some(
      (kind) => !capabilityGrants.some((grant) => grant.capability === kind),
    )
  ) {
    throw new Error(`promotion capability checkpoint is incomplete: ${buildAttempt.id}`);
  }

  // Follow-up work runs only after every declared capability has a durable grant.
  // D1 uses this hook for migrations; capabilities without follow-up are skipped.
  if (!hasCompletedPromotionStage(buildAttempt, "migrations-applied")) {
    for (const capabilityKind of declaredCapabilityKinds) {
      const capability = appCapabilities[capabilityKind];
      const grant = capabilityGrants.find((candidate) => candidate.capability === capabilityKind);

      if (grant === undefined || capability.followUp === undefined) {
        continue;
      }

      try {
        await capability.followUp({
          appId: appRecord.id,
          grant,
          artifactIdentity: buildResult.artifactIdentity,
        });
      } catch (error: unknown) {
        const failureReason = `${capability.followUpFailureMessage ?? "capability follow-up failed"}: ${
          error instanceof Error ? error.message : "unknown migration error"
        }`;
        await repository.saveDeployment(
          buildFailedDeployment({
            deploymentId: promotion.deploymentId,
            appRecord,
            appVersion,
            actorId: payload.actorId,
            policyDecisionId: buildPromotionPolicyDecision.id,
            failureReason,
            durationMs: 0,
            createdAt: now,
            completedAt: new Date().toISOString(),
          }),
        );
        await cleanupBuildSandbox({ reviewSandboxManager, buildAttempt });
        return finishPromotionFailure({
          repository,
          sessionObject,
          buildAttempt,
          buildSession,
          now,
          failureMessage: failureReason,
        });
      }
    }

    buildAttempt = await completePromotionStage(repository, buildAttempt, "migrations-applied");
  }

  let deployment = priorDeployment;

  if (!hasCompletedPromotionStage(buildAttempt, "deployment-recorded")) {
    if (deployment === undefined) {
      // Re-read after capability follow-up so an archival cannot reach deployment.
      appRecord = await requireActivePromotionApp({
        repository,
        appId: payload.appId,
      });
      capabilityGrants = appRecord.capabilityGrants;
      // Select the publish adapter from the template's declared deploy target:
      // static-apps publish assets only, worker-apps publish a module Worker
      // plus its D1 binding. Resolved here (not at compose) because the target
      // is app data, and lazily so replayed promotions skip the adapter import.
      // Publication is always through this deployer adapter — the CI runner never
      // deploys (ADR-0009 worker path preserves control-plane deployment authority).
      const deployer = await deployerForTarget(templateVersion.artifactContract.deployTarget);
      const deployResult = await deployer
        .deploy({
          deploymentId: promotion.deploymentId,
          tenantId: appRecord.tenantId,
          actorId: payload.actorId,
          ...(payload.actorUsername !== undefined ? { actorUsername: payload.actorUsername } : {}),
          ...(payload.diagnostics !== undefined ? { diagnostics: payload.diagnostics } : {}),
          appId: appRecord.id,
          appSlug: appRecord.slug,
          appVersionId: appVersion.id,
          artifactIdentity: buildResult.artifactIdentity,
          capabilityGrants,
        })
        .catch((error: unknown) => ({
          status: "failed" as const,
          message: error instanceof Error ? error.message : "deploy threw an unknown error",
          durationMs: 0,
        }));

      if (deployResult.status === "failed") {
        deployment = buildFailedDeployment({
          deploymentId: promotion.deploymentId,
          appRecord,
          appVersion,
          actorId: payload.actorId,
          policyDecisionId: buildPromotionPolicyDecision.id,
          failureReason: deployResult.message,
          durationMs: deployResult.durationMs,
          createdAt: now,
          completedAt: new Date().toISOString(),
        });
      } else {
        deployment = {
          id: promotion.deploymentId,
          appId: appRecord.id,
          tenantId: appRecord.tenantId,
          appVersionId: appVersion.id,
          actorId: payload.actorId,
          status: "active",
          target: prototypeDeploymentTarget,
          policyDecisionId: buildPromotionPolicyDecision.id,
          url: deployResult.url,
          durationMs: deployResult.durationMs,
          // Persist sanitized platform config for the dashboard when the adapter supplies it.
          ...(deployResult.wfpDeployedConfig !== undefined
            ? { wfpDeployedConfig: deployResult.wfpDeployedConfig }
            : {}),
          createdAt: now,
          // Real wall-clock completion, not `payload.now`. `now` is stamped once
          // at the start of the promotion step and reused for every write in it;
          // reusing it here made Started === Completed and Duration always 0.
          // This write happens exactly once (guarded by the
          // "deployment-recorded" stage checkpoint), so a fresh clock read stays
          // replay-safe.
          completedAt: new Date().toISOString(),
        };
      }
      await repository.saveDeployment(deployment);
    }

    if (deployment.status === "failed") {
      await cleanupBuildSandbox({ reviewSandboxManager, buildAttempt });
      return finishPromotionFailure({
        repository,
        sessionObject,
        buildAttempt,
        buildSession,
        now,
        failureMessage: deploymentFailureMessage(deployment),
      });
    }

    buildAttempt = await completePromotionStage(repository, buildAttempt, "deployment-recorded");
  } else if (deployment === undefined || deployment.status !== "active") {
    throw new Error(`promotion Deployment checkpoint is missing: ${promotion.deploymentId}`);
  }

  // Route cache invalidation is best-effort after the active deployment exists;
  // the one-hour TTL is the prototype safety net if purge enqueueing fails.
  await input.appRouteCacheInvalidator?.purgeAppRoute(appRecord.slug).catch(() => undefined);
  await cleanupBuildSandbox({ reviewSandboxManager, buildAttempt });
  const succeeded = createSuccessfulBuildUpdate({
    buildAttempt: withTerminalPromotionStage(buildAttempt),
    buildSession,
    now,
    appVersionId: appVersion.id,
  });
  await persistPromotedTransition({
    repository,
    sessionObject,
    buildAttempt: succeeded.buildAttempt,
    buildSession: succeeded.buildSession,
    now,
  });

  return { buildAttemptId: succeeded.buildAttempt.id, status: succeeded.buildAttempt.status };
}

// Promotion reloads lifecycle state at side-effect boundaries to stop archival races.
async function requireActivePromotionApp(input: {
  repository: ControlPlaneRepository;
  appId: string;
}): Promise<App> {
  const appRecord = await input.repository.getApp(input.appId);

  if (appRecord === undefined) {
    throw new Error(`promotion app was not found: ${input.appId}`);
  }

  if (appRecord.status !== "active") {
    throw new Error(`promotion app is archived: ${input.appId}`);
  }

  return appRecord;
}

type PromotionStage = NonNullable<BuildAttempt["promotion"]>["lastCompletedStage"];

const promotionStages: PromotionStage[] = [
  "identities-allocated",
  "policy-recorded",
  "app-version-created",
  "capabilities-prepared",
  "migrations-applied",
  "deployment-recorded",
  "terminal-completed",
];

/** Advances only the durable promotion cursor; governed work always precedes this write. */
async function completePromotionStage(
  repository: ExecutePromotionInput["repository"],
  buildAttempt: BuildAttempt,
  stage: PromotionStage,
): Promise<BuildAttempt> {
  if (buildAttempt.promotion === undefined) {
    throw new Error(`promotion identities are missing: ${buildAttempt.id}`);
  }

  const updatedAttempt: BuildAttempt = {
    ...buildAttempt,
    promotion: { ...buildAttempt.promotion, lastCompletedStage: stage },
  };
  await repository.saveBuildAttempt(updatedAttempt);
  return updatedAttempt;
}

function hasCompletedPromotionStage(buildAttempt: BuildAttempt, stage: PromotionStage): boolean {
  if (buildAttempt.promotion === undefined) {
    return false;
  }

  return (
    promotionStages.indexOf(buildAttempt.promotion.lastCompletedStage) >=
    promotionStages.indexOf(stage)
  );
}

function withTerminalPromotionStage(buildAttempt: BuildAttempt): BuildAttempt {
  if (buildAttempt.promotion === undefined) {
    throw new Error(`promotion identities are missing: ${buildAttempt.id}`);
  }

  return {
    ...buildAttempt,
    promotion: { ...buildAttempt.promotion, lastCompletedStage: "terminal-completed" },
  };
}

async function persistPromotedTransition(input: {
  repository: ExecutePromotionInput["repository"];
  sessionObject: ExecutePromotionInput["buildSession"];
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  now: string;
}): Promise<void> {
  await persistBuildAttemptTransition({
    repository: input.repository,
    sessionObject: input.sessionObject,
    transition: "promoted",
    buildAttempt: input.buildAttempt,
    buildSession: input.buildSession,
    createEvent: ({ id, sequence }) =>
      createPromotionCompletedEvent({
        id,
        buildAttemptId: input.buildAttempt.id,
        sequence,
        now: input.now,
      }),
  });
}

async function finishPromotionFailure(input: {
  repository: ExecutePromotionInput["repository"];
  sessionObject: ExecutePromotionInput["buildSession"];
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  now: string;
  failureMessage: string;
}): Promise<CanonicalBuildWorkflowResult> {
  return recordFailedBuildState({
    repository: input.repository,
    sessionObject: input.sessionObject,
    buildAttempt: withTerminalPromotionStage(input.buildAttempt),
    buildSession: input.buildSession,
    now: input.now,
    failureMessage: input.failureMessage,
  });
}

/** Repairs a partially persisted terminal transition, then returns its prior outcome. */
async function replayTerminalPromotion(input: {
  repository: ExecutePromotionInput["repository"];
  sessionObject: ExecutePromotionInput["buildSession"];
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  now: string;
}): Promise<CanonicalBuildWorkflowResult> {
  if (input.buildAttempt.status === "failed") {
    return recordFailedBuildState({
      ...input,
      failureMessage: input.buildAttempt.failureMessage ?? "promotion failed",
    });
  }

  if (input.buildAttempt.status !== "succeeded") {
    throw new Error(`terminal promotion has non-terminal build status: ${input.buildAttempt.id}`);
  }

  const succeeded = createSuccessfulBuildUpdate({
    buildAttempt: input.buildAttempt,
    buildSession: input.buildSession,
    now: input.now,
    ...(input.buildAttempt.promotion === undefined
      ? {}
      : { appVersionId: input.buildAttempt.promotion.appVersionId }),
  });
  await persistPromotedTransition({
    ...input,
    buildAttempt: succeeded.buildAttempt,
    buildSession: succeeded.buildSession,
  });
  return { buildAttemptId: succeeded.buildAttempt.id, status: succeeded.buildAttempt.status };
}

function deploymentFailureMessage(deployment: Deployment): string {
  const failureReason = deployment.failureReason ?? "deployment failed without a reason";
  return failureReason.startsWith("database migration failed")
    ? failureReason
    : `deploy failed: ${failureReason}`;
}

/**
 * Build a failed `Deployment` record. The migration-failure and deploy-failure
 * paths in `executePromotion` record an identical failed deployment except for
 * the failure reason and duration, so this collapses that shared shape into one
 * place to keep the two paths in sync (durationMs is 0 for the migration path,
 * `deployResult.durationMs` for the deploy path).
 */
function buildFailedDeployment(params: {
  deploymentId: string;
  appRecord: App;
  appVersion: AppVersion;
  actorId: string;
  policyDecisionId: string;
  failureReason: string;
  durationMs: number;
  createdAt: string;
  completedAt: string;
}): Deployment {
  return {
    id: params.deploymentId,
    appId: params.appRecord.id,
    tenantId: params.appRecord.tenantId,
    appVersionId: params.appVersion.id,
    actorId: params.actorId,
    status: "failed",
    target: prototypeDeploymentTarget,
    policyDecisionId: params.policyDecisionId,
    failureReason: params.failureReason,
    durationMs: params.durationMs,
    createdAt: params.createdAt,
    completedAt: params.completedAt,
  };
}

/**
 * Terminal review-sandbox cleanup (ADR-0009 / ticket 06). Shared with failure
 * and archive paths via destroyBuildExecutionState. Does not terminate the
 * native Workflow — promotion runs inside the completing instance.
 */
function cleanupBuildSandbox(input: {
  reviewSandboxManager: ExecutePromotionInput["reviewSandboxManager"];
  buildAttempt: { id: string; previewSandboxName?: string | undefined };
}): Promise<void> {
  const { reviewSandboxManager, buildAttempt } = input;
  return destroyBuildExecutionState({
    buildId: buildAttempt.id,
    sandboxName: buildAttempt.previewSandboxName,
    reviewSandboxManager,
  });
}
