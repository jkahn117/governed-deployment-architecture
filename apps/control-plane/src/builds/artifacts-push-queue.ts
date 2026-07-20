import {
  type ArtifactsRepoPushedEvent,
  type SimulateSourcePushRequest,
  artifactsRepoPushedEventSchema,
  mockArtifactsPushEventSchema,
} from "@gda/contracts";
import { createSourceIdentity } from "@gda/build-lifecycle";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";
import { logger } from "../util/logger.js";
import {
  createBoundaryDiagnostics,
  readDiagnostics,
  readDiagnosticsFromArtifactsMetadata,
} from "../util/diagnostics.js";
import { isRecord } from "../util/records.js";
import { enqueueCanonicalBuild } from "./enqueue-build.js";
import { simulateSourcePush } from "./start-build.js";

/**
 * Queue boundary for Artifacts push events. Mock events reuse the governed HTTP
 * source-push path; real events enqueue directly because changed paths are read
 * later by the build runner after checkout.
 */

const ARTIFACTS_QUEUE_ACTOR_ID = "actor-artifacts-queue";

// Scoped sub-logger for the Artifacts push queue consumer (background surface).
const log = logger.withComponent("artifacts-push-queue");

export async function handleArtifactsPushQueueBatch(input: {
  repository: ControlPlaneRepository;
  env: unknown;
  messages: ReadonlyArray<{ body: unknown }>;
}): Promise<void> {
  for (const message of input.messages) {
    const realEvent = artifactsRepoPushedEventSchema.safeParse(message.body);

    if (realEvent.success) {
      const diagnostics = createBoundaryDiagnostics({
        diagnostics: readDiagnosticsFromArtifactsMetadata(realEvent.data.metadata),
      });
      await handleRealArtifactsPushEvent({
        repository: input.repository,
        env: input.env,
        event: realEvent.data,
        diagnostics,
      });
      continue;
    }

    if (isRealArtifactsEventShape(message.body)) {
      throw new Error(`invalid Artifacts pushed event: ${realEvent.error.message}`);
    }

    const event = mockArtifactsPushEventSchema.parse(message.body);
    const diagnostics = createBoundaryDiagnostics({ diagnostics: readDiagnostics(event) });
    const appRecord = await input.repository.getAppBySourceRepository({
      artifactsNamespace: event.artifactsNamespace,
      repositoryName: event.repositoryName,
    });

    if (appRecord === undefined) {
      throw new Error(`no app found for Artifacts repository ${event.repositoryName}`);
    }

    const caller: CallerContext = {
      tenantId: appRecord.tenantId,
      actorId: ARTIFACTS_QUEUE_ACTOR_ID,
    };
    const request: SimulateSourcePushRequest = {
      appId: appRecord.id,
      pushedRef: event.pushedRef,
      commitSha: event.commitSha,
      changedPaths: event.changedPaths,
      sourceRepositorySizeBytes: event.sourceRepositorySizeBytes,
    };
    const result = await simulateSourcePush({
      repository: input.repository,
      caller,
      request,
      diagnostics,
      env: input.env,
    });

    if (result.status !== 202) {
      throw new Error(
        `governed source push failed with ${result.status}: ${JSON.stringify(result.body)}`,
      );
    }
  }
}

function isRealArtifactsEventShape(value: unknown): boolean {
  return isRecord(value)
    && value["type"] === "cf.artifacts.repo.pushed"
    && isRecord(value["source"])
    && value["source"]["type"] === "artifacts.repo";
}

async function handleRealArtifactsPushEvent(input: {
  repository: ControlPlaneRepository;
  env: unknown;
  event: ArtifactsRepoPushedEvent;
  diagnostics: { correlationId: string };
}): Promise<void> {
  const eventLog = log.child({ correlationId: input.diagnostics.correlationId });
  const appRecord = await input.repository.getAppBySourceRepository({
    artifactsNamespace: input.event.source.namespace,
    repositoryName: input.event.source.repoName,
  });

  if (appRecord === undefined) {
    eventLog.warn(
      `ignoring Artifacts push for unmanaged repo ${input.event.source.namespace}/${input.event.source.repoName}`,
    );
    return;
  }

  if (appRecord.sourceRepository === undefined) {
    throw new Error(`app ${appRecord.id} has no source repository for Artifacts event`);
  }

  const sourceIdentity = createSourceIdentity({
    sourceRepository: appRecord.sourceRepository,
    pushedRef: input.event.payload.ref,
    commitSha: input.event.payload.after,
  });
  const existingBuildAttempt = await input.repository.getBuildAttemptBySource({
    appId: appRecord.id,
    deployBranch: sourceIdentity.deployBranch,
    commitSha: sourceIdentity.commitSha,
  });

  if (existingBuildAttempt !== undefined) {
    return;
  }

  await enqueueCanonicalBuild({
    repository: input.repository,
    env: input.env,
    appRecord,
    actorId: ARTIFACTS_QUEUE_ACTOR_ID,
    sourceIdentity,
    beforeCommitSha: input.event.payload.before,
    diagnostics: input.diagnostics,
    now: new Date().toISOString(),
  });
}
