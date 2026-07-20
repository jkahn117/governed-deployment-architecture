import {
  createArtifactIdentity,
  createBuildStageFailureEvent,
  createBuildStageProgressEvent,
  createFailedBuildUpdate,
  createPreviewReadyEvent,
  createQueuedBuildLifecycle,
  createSourceChangeSummaryEvent,
} from "@gda/build-lifecycle";
import type { EditablePath } from "@gda/contracts";
import { alwaysEditablePaths, evaluateSourceChangePolicy } from "@gda/policy";
import { evaluateArtifactContract, templateVersions, templates } from "@gda/template-registry";
import { prototypeQuotaLimits } from "../config.js";
import { createId } from "../util/ids.js";
import { createBuildEventWriter } from "./build-event-writer.js";
import { createBuildSourceSelection } from "./source-selection.js";
import type { ExecuteBuildInput, ExecuteBuildResult } from "./types.js";

/**
 * Build phase: runs checkout, policy-diff validation, build, artifact archive,
 * and preview serving before the Workflow pauses for human approval.
 */
export async function executeBuild(input: ExecuteBuildInput): Promise<ExecuteBuildResult> {
  const { repository, buildSession: sessionObject, runner, artifactStore, payload } = input;
  const now = payload.now;

  const appRecord = await repository.getApp(payload.appId);

  if (appRecord === undefined) {
    throw new Error(`canonical build app was not found: ${payload.appId}`);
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
      eventId: createId("build_event"),
      workflowInstanceId: payload.workflowInstanceId,
    });
    buildAttempt = queued.buildAttempt;
    buildSession = queued.buildSession;
    await repository.saveBuildAttempt(buildAttempt);
    await repository.saveBuildSession(buildSession);
    await repository.saveBuildProgressEvents(queued.buildEvents);
    await sessionObject.setBuildAttempt(buildAttempt);
    await sessionObject.setSession(buildSession);
    await sessionObject.appendEvents(queued.buildEvents);
  }

  // Workflows can retry the whole build step after side effects were already
  // written (for example, a transient Sandbox/DO connection loss after preview
  // was recorded). If the durable attempt already has the artifact identity and
  // preview window, return the prior build result instead of rebuilding or
  // appending duplicate events.
  if (buildAttempt.artifactIdentity !== undefined && buildAttempt.previewExpiresAt !== undefined) {
    return {
      status: "preview-ready",
      artifactIdentity: buildAttempt.artifactIdentity,
      previewUrl: buildAttempt.previewUrl,
      previewExpiresAt: buildAttempt.previewExpiresAt,
    };
  }

  const eventWriter = await createBuildEventWriter({
    repository,
    sessionObject,
    buildAttemptId: payload.buildAttemptId,
  });

  // Mark the attempt running.
  buildAttempt = { ...buildAttempt, status: "running", startedAt: now };
  await repository.saveBuildAttempt(buildAttempt);
  await sessionObject.setBuildAttempt(buildAttempt);

  const allowedEditablePaths = createAllowedEditablePaths(templateVersion.editablePaths);

  const sourceSelection = await createBuildSourceSelection({
    appRecord,
    templateId: template.id,
    templateVersionId: templateVersion.id,
    beforeCommitSha: payload.beforeCommitSha,
    afterCommitSha: payload.sourceIdentity.commitSha,
    // Tenant-editable surface the platform overlay must preserve: the template's
    // declared editablePaths plus the always-editable docs allowlist. Everything
    // else is platform-owned and refreshed from the golden baseline at checkout.
    editablePaths: allowedEditablePaths.map((entry) => entry.path),
    env: input.env,
  });
  const sandboxName = createPreviewSandboxName({
    appRecord,
    buildAttemptId: payload.buildAttemptId,
    commitSha: payload.sourceIdentity.commitSha,
  });

  const result = await runner.run(
    {
      buildId: payload.buildAttemptId,
      sandboxName,
      source: sourceSelection,
      buildCommand: templateVersion.buildCommand,
      outputDirectory: templateVersion.outputDirectory,
    },
    {
      onStage: async (stageEvent) => {
        const event = stageEvent.status === "failed"
          ? createBuildStageFailureEvent({
            buildAttemptId: payload.buildAttemptId,
            stage: stageEvent.stage,
            eventId: createId("build_event"),
            sequence: eventWriter.nextSequence(),
            message: stageEvent.message ?? `stage ${stageEvent.stage} failed`,
            now,
          })
          : createBuildStageProgressEvent({
            buildAttemptId: payload.buildAttemptId,
            stage: stageEvent.stage,
            status: stageEvent.status,
            eventId: createId("build_event"),
            sequence: eventWriter.nextSequence(),
            now,
          });
        await eventWriter.append(event);
      },
      onSourceChangePolicy: async (policyInput) => {
        const sourceChangePolicyDecision = evaluateSourceChangePolicy({
          context: {
            decisionId: createId("policy"),
            tenantId: payload.tenantId,
            actorId: payload.actorId,
            operation: "canonicalBuild.sourceChange",
            appId: appRecord.id,
            createdAt: now,
          },
          app: appRecord,
          template,
          templateVersion,
          changedPaths: policyInput.changedPaths,
          pushedRef: payload.sourceIdentity.ref,
          quotaLimits: prototypeQuotaLimits,
          // Real Artifacts pushed events omit repository size; path policy still runs here.
          quotaUsage: { sourceRepositorySizeBytes: 0 },
        });

        await repository.savePolicyDecision(sourceChangePolicyDecision);

        if (sourceChangePolicyDecision.decision === "deny") {
          return {
            allowed: false,
            message: `policy denied source change: ${sourceChangePolicyDecision.reasons.join("; ")}`,
          };
        }

        // Emit a structured source-change summary event so the dashboard can show
        // reviewers what changed before they approve. The diff is only available
        // on artifacts-checkout builds; template-baseline builds have no before commit.
        const changedFiles = policyInput.changedPaths.slice(0, 20);
        const summaryEvent = createSourceChangeSummaryEvent({
          id: createId("build_event"),
          buildAttemptId: payload.buildAttemptId,
          sequence: eventWriter.nextSequence(),
          now,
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
    },
  );

  if (result.status === "failed") {
    await runner.cleanup({ buildId: payload.buildAttemptId, sandboxName });
    const failed = createFailedBuildUpdate({
      buildAttempt,
      buildSession,
      now,
      failureMessage: result.message,
    });
    await repository.saveBuildAttempt(failed.buildAttempt);
    await repository.saveBuildSession(failed.buildSession);
    await sessionObject.setBuildAttempt(failed.buildAttempt);
    await sessionObject.setSession(failed.buildSession);
    return { status: "failed", failureMessage: result.message };
  }

  // Enforce the template's built-output contract before archiving or deploying.
  const contractEvaluation = evaluateArtifactContract(
    templateVersion.artifactContract,
    result.outputFiles,
  );

  if (!contractEvaluation.ok) {
    await runner.cleanup({ buildId: payload.buildAttemptId, sandboxName });
    const failureMessage = `template artifact contract violation: ${contractEvaluation.violations.join("; ")}`;
    const violationEvent = createBuildStageFailureEvent({
      buildAttemptId: payload.buildAttemptId,
      stage: "validate-template",
      eventId: createId("build_event"),
      sequence: eventWriter.nextSequence(),
      message: failureMessage,
      now,
    });
    await eventWriter.append(violationEvent);
    const failed = createFailedBuildUpdate({
      buildAttempt,
      buildSession,
      now,
      failureMessage,
    });
    await repository.saveBuildAttempt(failed.buildAttempt);
    await repository.saveBuildSession(failed.buildSession);
    await sessionObject.setBuildAttempt(failed.buildAttempt);
    await sessionObject.setSession(failed.buildSession);
    return { status: "failed", failureMessage };
  }

  const artifactIdentity = createArtifactIdentity({
    sourceIdentity: payload.sourceIdentity,
    templateId: template.id,
    templateVersionId: templateVersion.id,
    manifestHash: result.manifestHash,
  });

  const archiveBytes = await runner.readArtifactArchive({
    buildId: payload.buildAttemptId,
    sandboxName,
    source: sourceSelection,
    outputDirectory: result.outputDirectory,
  });
  await artifactStore.put({
    artifactIdentity,
    archive: { contentType: "application/gzip", bytes: archiveBytes },
  });

  const previewExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  buildAttempt = {
    ...buildAttempt,
    artifactIdentity,
    previewSandboxName: sandboxName,
    previewUrl: result.previewUrl,
    previewExpiresAt,
  };
  await repository.saveBuildAttempt(buildAttempt);
  await sessionObject.setBuildAttempt(buildAttempt);

  const previewEvent = createPreviewReadyEvent({
    id: createId("build_event"),
    buildAttemptId: payload.buildAttemptId,
    sequence: eventWriter.nextSequence(),
    previewUrl: result.previewUrl ?? "(no preview — stub runner)",
    now,
  });
  await eventWriter.append(previewEvent);

  return { status: "preview-ready", artifactIdentity, previewUrl: result.previewUrl, previewExpiresAt };
}

function createPreviewSandboxName(input: {
  appRecord: { sourceRepository?: { repositoryName: string } | undefined };
  buildAttemptId: string;
  commitSha: string;
}): string {
  const baseName = input.appRecord.sourceRepository?.repositoryName ?? input.buildAttemptId;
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
