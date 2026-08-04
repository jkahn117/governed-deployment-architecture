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
import { createBuildSourceSelection } from "./source-selection.js";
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
 * lives inside checkout+install. Contract evaluation and artifact store writes
 * stay orchestration concerns — not BuildRunner methods. Thin `executeBuild`
 * remains for expand-phase tests and callers that still invoke the full path.
 */

type StageEvent = {
  stage: Parameters<typeof createBuildStageProgressEvent>[0]["stage"];
  status: "running" | "completed" | "failed";
  message?: string;
};

/** Loads app/template/attempt context used by every build-phase step. */
export async function loadBuildPhaseContext(
  input: ExecuteBuildInput,
): Promise<BuildPhaseContext> {
  const { repository, buildSession: sessionObject, runner, artifactStore, payload } = input;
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
    runner,
    artifactStore,
    ...(input.artifactsManager !== undefined ? { artifactsManager: input.artifactsManager } : {}),
    payload,
    appRecord,
    template,
    templateVersion,
    buildAttempt,
    buildSession,
    now,
  };
}

/**
 * If the durable attempt already reached preview-ready, return that checkpoint
 * instead of rebuilding (Workflow step retry after side effects landed).
 */
export function readPreviewReadyCheckpoint(
  context: BuildPhaseContext,
): Extract<ExecuteBuildResult, { status: "preview-ready" }> | undefined {
  const { buildAttempt } = context;
  if (buildAttempt.artifactIdentity === undefined || buildAttempt.previewExpiresAt === undefined) {
    return undefined;
  }

  return {
    status: "preview-ready",
    artifactIdentity: buildAttempt.artifactIdentity,
    previewUrl: buildAttempt.previewUrl,
    previewExpiresAt: buildAttempt.previewExpiresAt,
  };
}

/** Persists a no-op preview-ready transition when short-circuiting a retry. */
export async function emitPreviewReadyReplay(
  context: BuildPhaseContext,
  checkpoint: Extract<ExecuteBuildResult, { status: "preview-ready" }>,
): Promise<void> {
  await persistBuildAttemptTransition({
    repository: context.repository,
    sessionObject: context.sessionObject,
    transition: "preview-ready",
    buildAttempt: context.buildAttempt,
    buildSession: context.buildSession,
    createEvent: ({ id, sequence }) => createPreviewReadyEvent({
      id,
      buildAttemptId: context.payload.buildAttemptId,
      sequence,
      previewUrl: checkpoint.previewUrl ?? "(no preview - stub runner)",
      now: context.now,
    }),
  });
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
      const event = stageEvent.status === "failed"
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
 * the sandbox and marks the BuildAttempt failed.
 */
export async function failBuild(
  context: BuildPhaseContext,
  sandboxName: string | undefined,
  failureMessage: string,
): Promise<Extract<ExecuteBuildResult, { status: "failed" }>> {
  if (sandboxName !== undefined) {
    await context.runner.cleanup({
      buildId: context.payload.buildAttemptId,
      sandboxName,
    });
  } else {
    await context.runner.cleanup(context.payload.buildAttemptId);
  }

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
    createEvent: ({ id, sequence }) => createTerminalFailureEvent({
      id,
      buildAttemptId: failed.buildAttempt.id,
      sequence,
      message: failureMessage,
      now: context.now,
    }),
  });
  return { status: "failed", failureMessage };
}

/**
 * Workflow step: setup + checkout + source-change policy + validate-template + install.
 * Returns typed handoff for later steps, or a failed build result.
 */
export async function runCheckoutAndInstallStep(
  input: ExecuteBuildInput,
): Promise<BuildCheckoutHandoff | ExecuteBuildResult> {
  const context = await loadBuildPhaseContext(input);

  const checkpoint = readPreviewReadyCheckpoint(context);
  if (checkpoint !== undefined) {
    await emitPreviewReadyReplay(context, checkpoint);
    return checkpoint;
  }

  const allowedEditablePaths = createAllowedEditablePaths(context.templateVersion.editablePaths);
  const sourceSelection = await createBuildSourceSelection({
    appRecord: context.appRecord,
    templateId: context.template.id,
    templateVersionId: context.templateVersion.id,
    beforeCommitSha: context.payload.beforeCommitSha,
    afterCommitSha: context.payload.sourceIdentity.commitSha,
    editablePaths: allowedEditablePaths.map((entry) => entry.path),
    ...(context.artifactsManager !== undefined
      ? { artifactsManager: context.artifactsManager }
      : {}),
  });
  // Persist sandbox name early so terminal cleanup after mid-pipeline retry
  // exhaustion destroys the real container (not buildAttemptId alone).
  const sandboxName = createPreviewSandboxName({
    appRecord: context.appRecord,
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
    createEvent: ({ id, sequence }) => createBuildRunningEvent({
      id,
      buildAttemptId: context.payload.buildAttemptId,
      sequence,
      now: context.now,
    }),
  });
  context.buildAttempt = runningAttempt;

  const runnerInput = {
    buildId: context.payload.buildAttemptId,
    sandboxName,
    source: sourceSelection,
    buildCommand: context.templateVersion.buildCommand,
    outputDirectory: context.templateVersion.outputDirectory,
  };
  const { eventWriter, onStage } = await createOnStage(context);

  const checkout = await context.runner.checkoutAndInstall(runnerInput, {
    onStage,
    onSourceChangePolicy: async (policyInput) => {
      // Idempotent retry: reuse a prior allow decision for this operation+app.
      const existing = await findExistingSourceChangeDecision(context);
      if (existing !== undefined) {
        if (existing.decision === "deny") {
          return {
            allowed: false,
            message: `policy denied source change: ${existing.reasons.join("; ")}`,
          };
        }
        return { allowed: true };
      }

      const sourceChangePolicyDecision = evaluateSourceChangePolicy({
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
        changedPaths: policyInput.changedPaths,
        pushedRef: context.payload.sourceIdentity.ref,
        quotaLimits: prototypeQuotaLimits,
        // Real Artifacts pushed events omit repository size; path policy still runs here.
        quotaUsage: { sourceRepositorySizeBytes: 0 },
      });

      await context.repository.savePolicyDecision(sourceChangePolicyDecision);

      if (sourceChangePolicyDecision.decision === "deny") {
        return {
          allowed: false,
          message: `policy denied source change: ${sourceChangePolicyDecision.reasons.join("; ")}`,
        };
      }

      const changedFiles = policyInput.changedPaths.slice(0, 20);
      const summaryEvent = createSourceChangeSummaryEvent({
        id: createId("build_event"),
        buildAttemptId: context.payload.buildAttemptId,
        sequence: eventWriter.nextSequence(),
        now: context.now,
        sourceSummary: {
          kind: sourceSelection.kind,
          filesChanged: policyInput.changedPaths.length,
          changedFiles,
          allowedEditablePaths,
          sourcePolicyBoundary: {
            policyDecisionId: sourceChangePolicyDecision.id,
            description:
              "Only the listed editable paths may change. Dependency, build, output, runtime, and deployment shape stay platform-owned.",
          },
        },
      });
      await eventWriter.append(summaryEvent);

      return { allowed: true };
    },
  });

  if (checkout.status === "failed") {
    // Policy denies are permanent: terminal-fail now. Infrastructure failures
    // leave the sandbox for Workflow retry (no cleanup here).
    if (checkout.failedStage === "source-change-policy") {
      await failBuild(context, sandboxName, checkout.message);
      return {
        status: "failed",
        failureMessage: checkout.message,
        failureKind: "policy-denied",
      };
    }
    return {
      status: "failed",
      failureMessage: checkout.message,
      failureKind: "stage",
    };
  }

  return {
    sandboxName,
    workspaceDir: checkout.workspaceDir,
    sourceSelection,
    runnerInput,
    templateId: context.template.id,
    templateVersionId: context.templateVersion.id,
    allowedEditablePaths,
  };
}

/** Workflow step: run the template buildCommand on the still-alive sandbox. */
export async function runBuildStep(
  input: ExecuteBuildInput,
  handoff: BuildCheckoutHandoff,
): Promise<BuildCheckoutHandoff | ExecuteBuildResult> {
  const context = await loadBuildPhaseContext(input);
  const { onStage } = await createOnStage(context);

  const built = await context.runner.build(handoff.runnerInput, { onStage });
  if (built.status === "failed") {
    // Retryable step failure: do not destroy sandbox; surface failed result so
    // the Workflow can retry or the outer funnel can terminal-fail after exhaustion.
    return { status: "failed", failureMessage: built.message, failureKind: "stage" };
  }

  return handoff;
}

/** Workflow step: compute manifest hash and list output files for the contract gate. */
export async function runPublishArtifactStep(
  input: ExecuteBuildInput,
  handoff: BuildCheckoutHandoff,
): Promise<BuildPublishHandoff | ExecuteBuildResult> {
  const context = await loadBuildPhaseContext(input);
  const { onStage } = await createOnStage(context);

  const published = await context.runner.publishArtifact(handoff.runnerInput, { onStage });
  if (published.status === "failed") {
    return { status: "failed", failureMessage: published.message, failureKind: "stage" };
  }

  return {
    ...handoff,
    manifestHash: published.manifestHash,
    outputFiles: published.outputFiles,
    outputDirectory: published.outputDirectory,
  };
}

/**
 * Workflow step (orchestration): evaluate template artifact contract.
 * On violation: terminal-fail (non-retryable at the Workflow layer).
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

/** Workflow step: start preview server (worker-app runtime gate) after contract passes. */
export async function runServePreviewStep(
  input: ExecuteBuildInput,
  handoff: BuildPublishHandoff,
): Promise<BuildPreviewHandoff | ExecuteBuildResult> {
  const context = await loadBuildPhaseContext(input);
  const { onStage } = await createOnStage(context);

  const previewResult = await context.runner.servePreview(
    {
      buildId: handoff.runnerInput.buildId,
      sandboxName: handoff.sandboxName,
      source: handoff.sourceSelection,
      outputDirectory: handoff.outputDirectory,
    },
    { onStage },
  );

  if (previewResult.status === "failed") {
    return { status: "failed", failureMessage: previewResult.message, failureKind: "stage" };
  }

  return {
    ...handoff,
    previewUrl: previewResult.previewUrl,
  };
}

/** Workflow step: archive built output and mark BuildAttempt preview-ready. */
export async function runStoreArtifactStep(
  input: ExecuteBuildInput,
  handoff: BuildPreviewHandoff,
): Promise<ExecuteBuildResult> {
  const context = await loadBuildPhaseContext(input);

  const artifactIdentity = createArtifactIdentity({
    sourceIdentity: context.payload.sourceIdentity,
    templateId: handoff.templateId,
    templateVersionId: handoff.templateVersionId,
    manifestHash: handoff.manifestHash,
  });

  try {
    const archiveBytes = await context.runner.readArtifactArchive({
      buildId: handoff.runnerInput.buildId,
      sandboxName: handoff.sandboxName,
      source: handoff.sourceSelection,
      outputDirectory: handoff.outputDirectory,
    });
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
    createEvent: ({ id, sequence }) => createPreviewReadyEvent({
      id,
      buildAttemptId: context.payload.buildAttemptId,
      sequence,
      previewUrl: handoff.previewUrl ?? "(no preview - stub runner)",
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

/**
 * Expand-phase composition: full build path as one call (tests / thin callers).
 * Prefer per-step helpers from the Workflow.
 */
export async function executeBuild(input: ExecuteBuildInput): Promise<ExecuteBuildResult> {
  const checkoutOrResult = await runCheckoutAndInstallStep(input);
  if (isBuildResult(checkoutOrResult)) {
    if (checkoutOrResult.status === "preview-ready") {
      return checkoutOrResult;
    }
    // Composition has no Workflow retry layer — terminal-fail immediately.
    // Policy/contract already ran failBuild inside the step helper.
    if (
      checkoutOrResult.failureKind === "policy-denied"
      || checkoutOrResult.failureKind === "contract"
      || checkoutOrResult.failureKind === "terminal"
    ) {
      return checkoutOrResult;
    }
    const context = await loadBuildPhaseContext(input);
    const sandboxName = resolveSandboxNameForCleanup(context);
    return failBuild(context, sandboxName, checkoutOrResult.failureMessage);
  }
  const checkout = checkoutOrResult;

  const builtOrResult = await runBuildStep(input, checkout);
  if (isBuildResult(builtOrResult)) {
    if (builtOrResult.status === "preview-ready") {
      return builtOrResult;
    }
    const context = await loadBuildPhaseContext(input);
    return failBuild(context, checkout.sandboxName, builtOrResult.failureMessage);
  }

  const publishedOrResult = await runPublishArtifactStep(input, builtOrResult);
  if (isBuildResult(publishedOrResult)) {
    if (publishedOrResult.status === "preview-ready") {
      return publishedOrResult;
    }
    const context = await loadBuildPhaseContext(input);
    return failBuild(context, checkout.sandboxName, publishedOrResult.failureMessage);
  }

  const contractedOrResult = await runValidateArtifactContractStep(input, publishedOrResult);
  if (isBuildResult(contractedOrResult)) {
    return contractedOrResult;
  }

  const previewedOrResult = await runServePreviewStep(input, contractedOrResult);
  if (isBuildResult(previewedOrResult)) {
    if (previewedOrResult.status === "preview-ready") {
      return previewedOrResult;
    }
    const context = await loadBuildPhaseContext(input);
    return failBuild(context, checkout.sandboxName, previewedOrResult.failureMessage);
  }

  const stored = await runStoreArtifactStep(input, previewedOrResult);
  if (stored.status === "failed") {
    const context = await loadBuildPhaseContext(input);
    return failBuild(context, checkout.sandboxName, stored.failureMessage);
  }

  return stored;
}

function resolveSandboxNameForCleanup(context: BuildPhaseContext): string {
  if (context.buildAttempt.previewSandboxName !== undefined) {
    return context.buildAttempt.previewSandboxName;
  }
  return createPreviewSandboxName({
    appRecord: context.appRecord,
    buildAttemptId: context.payload.buildAttemptId,
    commitSha: context.payload.sourceIdentity.commitSha,
  });
}

function isBuildResult(
  value: BuildCheckoutHandoff | BuildPublishHandoff | BuildPreviewHandoff | ExecuteBuildResult,
): value is ExecuteBuildResult {
  return "status" in value && (value.status === "failed" || value.status === "preview-ready");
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
      decision.operation === "canonicalBuild.sourceChange"
      && decision.createdAt === context.now,
  );
}

function createPreviewSandboxName(input: {
  appRecord: { sourceRepository?: { repositoryName?: string | undefined } | undefined; slug: string };
  buildAttemptId: string;
  commitSha: string;
}): string {
  const baseName = input.appRecord.sourceRepository?.repositoryName ?? input.appRecord.slug;
  return `${baseName}-${input.commitSha.slice(0, 7)}`;
}

// Mirrors the source-change policy allowlist for display after the persisted
// policy decision allows the build. The dashboard renders this emitted fact.
function createAllowedEditablePaths(templateEditablePaths: EditablePath[]): EditablePath[] {
  return [
    ...templateEditablePaths,
    ...alwaysEditablePaths.map((path) => ({
      path,
      kind: path.endsWith("/") ? "directory" : "file",
    } satisfies EditablePath)),
  ];
}

