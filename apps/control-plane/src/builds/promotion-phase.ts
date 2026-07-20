import {
  type CanonicalBuildWorkflowResult,
  createPromotionCompletedEvent,
  createSuccessfulBuildUpdate,
} from "@gda/build-lifecycle";
import type { App, AppVersion, Deployment } from "@gda/contracts";
import { evaluateBuildPromotionPolicy, prototypeDeploymentTarget } from "@gda/policy";
import { deploymentQuotaWindowHours, prototypeQuotaLimits } from "../config.js";
import { findTemplateFacts } from "../apps/app-access.js";
import { findCapabilityGrant } from "../util/capability-grants.js";
import { createId } from "../util/ids.js";
import { withPolicyGate } from "../orchestrator/policy-gate.js";
import { createStubMigrationApplier } from "../orchestrator/apply-migrations.js";
import { createStubDatabaseProvisioner } from "../orchestrator/provisioners/d1.js";
import { createStubAiCapabilityProvisioner } from "../orchestrator/provisioners/ai-gateway.js";
import { createBuildEventWriter } from "./build-event-writer.js";
import { recordFailedBuildState } from "./terminal-failure.js";
import type { ExecutePromotionInput } from "./types.js";

/**
 * Promotion phase: after human approval, authorizes promotion, writes the
 * AppVersion, applies deploy-time side effects, and records the Deployment.
 */
export async function executePromotion(
  input: ExecutePromotionInput,
): Promise<CanonicalBuildWorkflowResult> {
  const { repository, buildSession: sessionObject, runner, deployer, payload, buildResult } =
    input;
  const now = payload.now;

  const appRecord = await repository.getApp(payload.appId);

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

  let buildAttempt = await repository.getBuildAttempt(payload.buildAttemptId);
  let buildSession = await repository.getBuildSession(payload.buildSessionId);

  if (buildAttempt === undefined || buildSession === undefined) {
    throw new Error(`promotion build records were not found: ${payload.buildAttemptId}`);
  }

  const eventWriter = await createBuildEventWriter({
    repository,
    sessionObject,
    buildAttemptId: payload.buildAttemptId,
  });

  const succeeded = createSuccessfulBuildUpdate({ buildAttempt, buildSession, now });

  const buildPromotionPolicyDecision = evaluateBuildPromotionPolicy({
    context: {
      decisionId: createId("policy"),
      tenantId: appRecord.tenantId,
      actorId: payload.actorId,
      operation: "simulateSourcePush.buildPromotion",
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
      // Rolling window: count only deployments within the last N hours so the
      // deployment quota recovers over time instead of acting as a lifetime cap.
      retainedDeploymentCountForApp: await repository.countDeploymentsForApp(
        appRecord.id,
        new Date(Date.parse(now) - deploymentQuotaWindowHours * 60 * 60 * 1000).toISOString(),
      ),
      retainedAuditEventCountForApp: await repository.countPolicyDecisionsForApp(appRecord.id),
    },
  });

  // Share the audit-first gate with the HTTP policy gates: it persists the
  // decision before we branch. Unlike those, a deny here is NOT a 403 — this runs
  // inside the Workflow, so we record a failed build state instead.
  const promotionGate = await withPolicyGate({
    repository,
    decision: buildPromotionPolicyDecision,
  });

  if (!promotionGate.allowed) {
    await cleanupBuildSandbox(runner, buildAttempt);
    return recordFailedBuildState({
      repository,
      sessionObject,
      buildAttempt,
      buildSession,
      now,
      failureMessage: `policy denied build promotion: ${
        buildPromotionPolicyDecision.reasons.join(", ")
      }`,
    });
  }

  const appVersion: AppVersion = {
    id: createId("version"),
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
  const deploymentId = createId("deployment");

  // Provision (and later, migrate/bind) exactly the capabilities the template
  // version declares (ADR-0005) — not "every worker-app gets D1", which was the
  // pre-ADR-0005 hardcoded rule. `capabilityGrants` accumulates across the loop
  // below so the eventual deploy call carries every grant, old and new.
  let capabilityGrants = appRecord.capabilityGrants;
  let d1Grant = findCapabilityGrant(appRecord, "d1");
  let aiGrant = findCapabilityGrant(appRecord, "ai");

  if (templateVersion.capabilities.includes("d1") && d1Grant === undefined) {
    const databaseProvisioner = input.databaseProvisioner ?? createStubDatabaseProvisioner();
    const provisioned = await databaseProvisioner.provision({
      appId: appRecord.id,
      tenantId: appRecord.tenantId,
      appSlug: appRecord.slug,
    });
    d1Grant = {
      capability: "d1",
      resourceRef: provisioned.databaseId,
      status: "enabled",
      grantedAt: now,
    };
    capabilityGrants = [...capabilityGrants, d1Grant];
    await repository.saveApp({ ...appRecord, capabilityGrants, updatedAt: now });
  }

  if (templateVersion.capabilities.includes("ai") && aiGrant === undefined) {
    const aiCapabilityProvisioner = input.aiCapabilityProvisioner
      ?? createStubAiCapabilityProvisioner();
    const provisioned = await aiCapabilityProvisioner.provision({
      appId: appRecord.id,
      tenantId: appRecord.tenantId,
    });
    aiGrant = {
      capability: "ai",
      resourceRef: provisioned.resourceRef,
      status: "enabled",
      grantedAt: now,
    };
    capabilityGrants = [...capabilityGrants, aiGrant];
    await repository.saveApp({ ...appRecord, capabilityGrants, updatedAt: now });
  }

  if (templateVersion.capabilities.includes("d1") && d1Grant !== undefined) {
    const migrationApplier = input.migrationApplier ?? createStubMigrationApplier();

    try {
      await migrationApplier.apply({
        databaseId: d1Grant.resourceRef,
        artifactIdentity: buildResult.artifactIdentity,
      });
    } catch (error: unknown) {
      const failureReason = `database migration failed: ${
        error instanceof Error ? error.message : "unknown migration error"
      }`;
      const failedDeployment = buildFailedDeployment({
        deploymentId,
        appRecord,
        appVersion,
        actorId: payload.actorId,
        policyDecisionId: buildPromotionPolicyDecision.id,
        failureReason,
        durationMs: 0,
        createdAt: now,
      });
      await repository.saveDeployment(failedDeployment);
      await cleanupBuildSandbox(runner, buildAttempt);
      return recordFailedBuildState({
        repository,
        sessionObject,
        buildAttempt,
        buildSession,
        now,
        failureMessage: failureReason,
      });
    }
  }

  const deployResult = await deployer.deploy({
    deploymentId,
    tenantId: appRecord.tenantId,
    actorId: payload.actorId,
    ...(payload.actorUsername !== undefined ? { actorUsername: payload.actorUsername } : {}),
    ...(payload.diagnostics !== undefined ? { diagnostics: payload.diagnostics } : {}),
    appId: appRecord.id,
    appSlug: appRecord.slug,
    appVersionId: appVersion.id,
    artifactIdentity: buildResult.artifactIdentity,
    capabilityGrants,
  }).catch((error: unknown) => ({
    status: "failed" as const,
    message: error instanceof Error ? error.message : "deploy threw an unknown error",
    durationMs: 0,
  }));

  if (deployResult.status === "failed") {
    const failedDeployment = buildFailedDeployment({
      deploymentId,
      appRecord,
      appVersion,
      actorId: payload.actorId,
      policyDecisionId: buildPromotionPolicyDecision.id,
      failureReason: deployResult.message,
      durationMs: deployResult.durationMs,
      createdAt: now,
    });
    await repository.saveDeployment(failedDeployment);
    await cleanupBuildSandbox(runner, buildAttempt);
    return recordFailedBuildState({
      repository,
      sessionObject,
      buildAttempt,
      buildSession,
      now,
      failureMessage: `deploy failed: ${deployResult.message}`,
    });
  }

  const deployment: Deployment = {
    id: deploymentId,
    appId: appRecord.id,
    tenantId: appRecord.tenantId,
    appVersionId: appVersion.id,
    actorId: payload.actorId,
    status: "active",
    target: prototypeDeploymentTarget,
    policyDecisionId: buildPromotionPolicyDecision.id,
    url: deployResult.url,
    durationMs: deployResult.durationMs,
    createdAt: now,
    completedAt: now,
  };
  await repository.saveDeployment(deployment);
  // Route cache invalidation is best-effort after the active deployment exists;
  // the one-hour TTL is the prototype safety net if purge enqueueing fails.
  await input.appRouteCacheInvalidator?.purgeAppRoute(appRecord.slug).catch(() => undefined);

  buildAttempt = { ...succeeded.buildAttempt, appVersionId: appVersion.id };
  buildSession = succeeded.buildSession;
  await repository.saveBuildAttempt(buildAttempt);
  await repository.saveBuildSession(buildSession);
  await sessionObject.setBuildAttempt(buildAttempt);
  await sessionObject.setSession(buildSession);

  const promotionEvent = createPromotionCompletedEvent({
    id: createId("build_event"),
    buildAttemptId: buildAttempt.id,
    sequence: eventWriter.nextSequence(),
    now,
  });
  await eventWriter.append(promotionEvent);

  await cleanupBuildSandbox(runner, buildAttempt);

  return { buildAttemptId: buildAttempt.id, status: buildAttempt.status };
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
  };
}

function cleanupBuildSandbox(
  runner: ExecutePromotionInput["runner"],
  buildAttempt: { id: string; previewSandboxName?: string | undefined },
): Promise<void> {
  return runner.cleanup(
    buildAttempt.previewSandboxName === undefined
      ? buildAttempt.id
      : { buildId: buildAttempt.id, sandboxName: buildAttempt.previewSandboxName },
  );
}
