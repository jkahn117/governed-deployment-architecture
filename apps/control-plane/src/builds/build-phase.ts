import {
  createArtifactIdentity,
  createBuildRunningEvent,
  createBuildStageFailureEvent,
  createBuildStageProgressEvent,
  createFailedBuildUpdate,
  createPreviewReadyEvent,
  createQueuedBuildLifecycle,
  createSourceChangeSummaryEvent,
  createTerminalFailureEvent,
} from "@gda/build-lifecycle";
import type { EditablePath, PolicyDecision } from "@gda/contracts";
import { alwaysEditablePaths, evaluateSourceChangePolicy } from "@gda/policy";
import { evaluateArtifactContract, templateVersions, templates } from "@gda/template-registry";

import { prototypeQuotaLimits } from "../config.js";
import { createId } from "../lib.js";
import {
  createBuildAttemptTransitionEventId,
  persistBuildAttemptTransition,
} from "./build-attempt-transition.js";
import { createBuildEventWriter } from "./build-event-writer.js";
import { resolveComparisonSha } from "./ci-facts.js";
import { destroyBuildExecutionState } from "./destroy-build-execution-state.js";
import type {
  BuildCheckoutHandoff,
  BuildPhaseContext,
  BuildPreviewHandoff,
  BuildPublishHandoff,
  ExecuteBuildInput,
  ExecuteBuildResult,
} from "./types.js";

/**
 * Build phase step helpers for the canonical build Workflow.
 *
 * Each export maps to a Workflow `step.do` (or pure orchestration gate). Setup
 * Contract evaluation and artifact-store writes stay under control-plane
 * orchestration while official CI runners own checkout, install, and build.
 *
 * Worker-app and static-app share this path under ADR-0009: one direct intake,
 * claim, exact checkout, source-policy, template artifact contract, and
 * archive-before-preview-ready. There is no second worker intake. Kind-specific
 * surface is the template contract (`_worker.js` + migrations vs assets-only)
 * and preview-server runtime validation for worker modules — not a fork of
 * governance or custody (ADR-0002).
 */

type StageEvent = {
  stage: Parameters<typeof createBuildStageProgressEvent>[0]["stage"];
  status: "running" | "completed" | "failed";
  message?: string;
};

/** Loads app/template/attempt context used by every build-phase step. */
async function loadBuildPhaseContext(input: ExecuteBuildInput): Promise<BuildPhaseContext> {
  const {
    repository,
    buildSession: sessionObject,
    artifactStore,
    reviewSandboxManager,
    payload,
  } = input;
  const now = payload.now;

  const appRecord = await repository.getApp(payload.appId);

  if (appRecord === undefined) {
    throw new Error(`canonical build app was not found: ${payload.appId}`);
  }

  if (appRecord.status !== "active") {
    throw new Error(`canonical build app is archived: ${payload.appId}`);
  }

  const template = templates.find((candidate) => candidate.id === appRecord.templateId);
  const templateVersion = templateVersions.find(
    (candidate) => candidate.id === appRecord.templateVersionId,
  );

  if (template === undefined || templateVersion === undefined) {
    throw new Error(`canonical build template metadata was not found: ${appRecord.id}`);
  }

  // Load or recreate the queued records the push handler persisted.
  let buildAttempt = await repository.getBuildAttempt(payload.buildAttemptId);
  let buildSession = await repository.getBuildSession(payload.buildSessionId);

  if (buildAttempt === undefined || buildSession === undefined) {
    const queued = createQueuedBuildLifecycle({
      ...payload,
      eventId: createBuildAttemptTransitionEventId(payload.buildAttemptId, "queueing"),
      workflowInstanceId: payload.workflowInstanceId,
    });
    buildAttempt = queued.buildAttempt;
    buildSession = queued.buildSession;
    await persistBuildAttemptTransition({
      repository,
      sessionObject,
      transition: "queueing",
      buildAttempt,
      buildSession,
      createEvent: () => queued.buildEvents[0],
    });
  }

  return {
    repository,
    sessionObject,
    artifactStore,
    reviewSandboxManager,
    payload,
    appRecord,
    template,
    templateVersion,
    buildAttempt,
    buildSession,
    now,
  };
}

async function createOnStage(context: BuildPhaseContext) {
  const eventWriter = await createBuildEventWriter({
    repository: context.repository,
    sessionObject: context.sessionObject,
    buildAttemptId: context.payload.buildAttemptId,
  });

  return {
    eventWriter,
    onStage: async (stageEvent: StageEvent) => {
      const event =
        stageEvent.status === "failed"
          ? createBuildStageFailureEvent({
              buildAttemptId: context.payload.buildAttemptId,
              stage: stageEvent.stage,
              eventId: createId("build_event"),
              sequence: eventWriter.nextSequence(),
              message: stageEvent.message ?? `stage ${stageEvent.stage} failed`,
              now: context.now,
            })
          : createBuildStageProgressEvent({
              buildAttemptId: context.payload.buildAttemptId,
              stage: stageEvent.stage,
              status: stageEvent.status,
              eventId: createId("build_event"),
              sequence: eventWriter.nextSequence(),
              now: context.now,
            });
      await eventWriter.append(event);
    },
  };
}

/**
 * Terminal funnel for build-phase failures that will not be Workflow-retried
 * (or after retry exhaustion handled by the outer Workflow catch). Cleans up
 * ephemeral review-sandbox execution state (`previewSandboxName` operational
 * handle) and marks the BuildAttempt failed. Does not touch ArtifactStore —
 * failed builds never establish durable artifact custody.
 */
export async function failBuild(
  context: BuildPhaseContext,
  sandboxName: string | undefined,
  failureMessage: string,
): Promise<Extract<ExecuteBuildResult, { status: "failed" }>> {
  await destroyBuildExecutionState({
    buildId: context.payload.buildAttemptId,
    sandboxName,
    reviewSandboxManager: context.reviewSandboxManager,
  });

  const failed = createFailedBuildUpdate({
    buildAttempt: context.buildAttempt,
    buildSession: context.buildSession,
    now: context.now,
    failureMessage,
  });
  await persistBuildAttemptTransition({
    repository: context.repository,
    sessionObject: context.sessionObject,
    transition: "failed",
    buildAttempt: failed.buildAttempt,
    buildSession: failed.buildSession,
    createEvent: ({ id, sequence }) =>
      createTerminalFailureEvent({
        id,
        buildAttemptId: failed.buildAttempt.id,
        sequence,
        message: failureMessage,
        now: context.now,
      }),
  });
  return { status: "failed", failureMessage };
}

/** Prepares durable running state and source metadata before the first CI runner. */
export async function prepareCiBuildStep(input: ExecuteBuildInput): Promise<BuildCheckoutHandoff> {
  const context = await loadBuildPhaseContext(input);
  const allowedEditablePaths = createAllowedEditablePaths(context.templateVersion.editablePaths);
  const sourceRepository = context.appRecord.sourceRepository;
  if (sourceRepository === undefined) {
    throw new Error(`canonical CI build requires a source repository: ${context.appRecord.id}`);
  }
  const beforeCommitSha = resolveComparisonSha({
    beforeCommitSha: context.payload.beforeCommitSha,
    baselineCommitSha: sourceRepository.lineage?.baselineCommitSha,
  });
  const sourceSelection: Extract<
    BuildCheckoutHandoff["sourceSelection"],
    {
      kind: "artifacts-checkout";
    }
  > = {
    kind: "artifacts-checkout",
    templateId: context.template.id,
    templateVersionId: context.templateVersion.id,
    remoteUrl: sourceRepository.gitRemoteUrl,
    beforeCommitSha,
    afterCommitSha: context.payload.sourceIdentity.commitSha,
    editablePaths: allowedEditablePaths.map((entry) => entry.path),
  };
  const sandboxName = context.reviewSandboxManager.allocateName({
    baseName: sourceRepository.repositoryName ?? context.appRecord.slug,
    buildAttemptId: context.payload.buildAttemptId,
    commitSha: context.payload.sourceIdentity.commitSha,
  });
  const runningAttempt = {
    ...context.buildAttempt,
    status: "running" as const,
    startedAt: context.now,
    previewSandboxName: sandboxName,
  };
  await persistBuildAttemptTransition({
    repository: context.repository,
    sessionObject: context.sessionObject,
    transition: "running",
    buildAttempt: runningAttempt,
    buildSession: context.buildSession,
    createEvent: ({ id, sequence }) =>
      createBuildRunningEvent({
        id,
        buildAttemptId: context.payload.buildAttemptId,
        sequence,
        now: context.now,
      }),
  });

  return {
    sandboxName,
    workspaceDir: "/workspace",
    sourceSelection,
    buildCommand: context.templateVersion.buildCommand,
    outputDirectory: context.templateVersion.outputDirectory,
    templateId: context.template.id,
    templateVersionId: context.templateVersion.id,
    allowedEditablePaths,
  };
}

/** Evaluates and persists source policy after inspection and before tenant commands. */
export async function evaluateCiSourcePolicyStep(
  input: ExecuteBuildInput,
  handoff: BuildCheckoutHandoff,
  changedPaths: string[],
): Promise<{ allowed: boolean; message?: string }> {
  const context = await loadBuildPhaseContext(input);
  const existing = await findExistingSourceChangeDecision(context);
  if (existing !== undefined) {
    if (existing.decision === "deny") {
      const message = `policy denied source change: ${existing.reasons.join("; ")}`;
      await failBuild(context, handoff.sandboxName, message);
      return { allowed: false, message };
    }
    return { allowed: true };
  }

  const decision = evaluateSourceChangePolicy({
    context: {
      decisionId: createId("policy"),
      tenantId: context.payload.tenantId,
      actorId: context.payload.actorId,
      operation: "canonicalBuild.sourceChange",
      appId: context.appRecord.id,
      createdAt: context.now,
    },
    app: context.appRecord,
    template: context.template,
    templateVersion: context.templateVersion,
    changedPaths,
    pushedRef: context.payload.sourceIdentity.ref,
    quotaLimits: prototypeQuotaLimits,
    quotaUsage: { sourceRepositorySizeBytes: 0 },
  });
  await context.repository.savePolicyDecision(decision);

  if (decision.decision === "deny") {
    const message = `policy denied source change: ${decision.reasons.join("; ")}`;
    await failBuild(context, handoff.sandboxName, message);
    return { allowed: false, message };
  }

  const { eventWriter } = await createOnStage(context);
  await eventWriter.append(
    createSourceChangeSummaryEvent({
      id: createId("build_event"),
      buildAttemptId: context.payload.buildAttemptId,
      sequence: eventWriter.nextSequence(),
      now: context.now,
      sourceSummary: {
        kind: handoff.sourceSelection.kind,
        filesChanged: changedPaths.length,
        changedFiles: changedPaths.slice(0, 20),
        allowedEditablePaths: handoff.allowedEditablePaths,
        sourcePolicyBoundary: {
          policyDecisionId: decision.id,
          description:
            "Only the listed editable paths may change. Dependency, build, output, runtime, and deployment shape stay platform-owned.",
        },
      },
    }),
  );
  return { allowed: true };
}

/**
 * Workflow step (orchestration): evaluate template artifact contract.
 * On violation: terminal-fail (non-retryable at the Workflow layer).
 *
 * Worker-app contracts require `_worker.js`, SPA entry, and init migration
 * (ADR-0003); static requires `index.html` only. Same gate for both kinds —
 * kind is selected by TemplateVersion.artifactContract, not a separate path.
 */
export async function runValidateArtifactContractStep(
  input: ExecuteBuildInput,
  handoff: BuildPublishHandoff,
): Promise<BuildPublishHandoff | ExecuteBuildResult> {
  const context = await loadBuildPhaseContext(input);
  const { eventWriter } = await createOnStage(context);

  const contractEvaluation = evaluateArtifactContract(
    context.templateVersion.artifactContract,
    handoff.outputFiles,
  );

  if (!contractEvaluation.ok) {
    const failureMessage = `template artifact contract violation: ${contractEvaluation.violations.join("; ")}`;
    const violationEvent = createBuildStageFailureEvent({
      buildAttemptId: context.payload.buildAttemptId,
      stage: "validate-artifact-contract",
      eventId: createId("build_event"),
      sequence: eventWriter.nextSequence(),
      message: failureMessage,
      now: context.now,
    });
    await eventWriter.append(violationEvent);
    await failBuild(context, handoff.sandboxName, failureMessage);
    return {
      status: "failed",
      failureMessage,
      failureKind: "contract",
    };
  }

  return handoff;
}

/** Persists review-sandbox output bytes before recording preview-ready state. */
export async function runStoreArtifactBytesStep(
  input: ExecuteBuildInput,
  handoff: BuildPreviewHandoff,
  archiveBytes: Uint8Array,
): Promise<ExecuteBuildResult> {
  const context = await loadBuildPhaseContext(input);
  const artifactIdentity = createArtifactIdentity({
    sourceIdentity: context.payload.sourceIdentity,
    templateId: handoff.templateId,
    templateVersionId: handoff.templateVersionId,
    manifestHash: handoff.manifestHash,
  });

  try {
    // ArtifactStore is the sole durable custody boundary; snapshots remain execution state.
    await context.artifactStore.put({
      appId: context.payload.appId,
      artifactIdentity,
      archive: { contentType: "application/gzip", bytes: archiveBytes },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "failed", failureMessage: message, failureKind: "stage" };
  }

  const previewExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const previewReadyAttempt = {
    ...context.buildAttempt,
    artifactIdentity,
    // Operational handle for approval-window cleanup — not artifact identity.
    previewSandboxName: handoff.sandboxName,
    previewUrl: handoff.previewUrl,
    previewExpiresAt,
  };
  await persistBuildAttemptTransition({
    repository: context.repository,
    sessionObject: context.sessionObject,
    transition: "preview-ready",
    buildAttempt: previewReadyAttempt,
    buildSession: context.buildSession,
    createEvent: ({ id, sequence }) =>
      createPreviewReadyEvent({
        id,
        buildAttemptId: context.payload.buildAttemptId,
        sequence,
        previewUrl: handoff.previewUrl ?? "(no preview URL)",
        now: context.now,
      }),
  });

  return {
    status: "preview-ready",
    artifactIdentity,
    previewUrl: handoff.previewUrl,
    previewExpiresAt,
  };
}

async function findExistingSourceChangeDecision(
  context: BuildPhaseContext,
): Promise<PolicyDecision | undefined> {
  // Scope to this attempt: same operation and createdAt matching the build
  // payload clock (retries reuse payload.now). Avoids reusing another build's
  // allow/deny for the same app.
  const decisions = await context.repository.listPolicyDecisionsForApp(context.appRecord.id, 50);
  return decisions.find(
    (decision) =>
      decision.operation === "canonicalBuild.sourceChange" && decision.createdAt === context.now,
  );
}

// Mirrors the source-change policy allowlist for display after the persisted
// policy decision allows the build. The dashboard renders this emitted fact.
function createAllowedEditablePaths(templateEditablePaths: EditablePath[]): EditablePath[] {
  return [
    ...templateEditablePaths,
    ...alwaysEditablePaths.map(
      (path) =>
        ({
          path,
          kind: path.endsWith("/") ? "directory" : "file",
        }) satisfies EditablePath,
    ),
  ];
}
