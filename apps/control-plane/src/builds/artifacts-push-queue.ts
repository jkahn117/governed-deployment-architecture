import {
  type ArtifactsRepoPushedEvent,
  type SimulateSourcePushRequest,
  artifactsRepoPushedEventSchema,
  mockArtifactsPushEventSchema,
} from "@gda/contracts";
import { createSourceIdentity } from "@gda/build-lifecycle";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import { isRecord, logger } from "../lib.js";
import {
  createBoundaryDiagnostics,
  readDiagnostics,
  readDiagnosticsFromArtifactsMetadata,
} from "../diagnostics.js";
import type { Services } from "../compose.js";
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
  services: Services;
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
      services: input.services,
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
      // New apps' Artifacts repo name equals their slug, so this lookup
      // naturally resolves for both new apps (repo name = slug) and old apps
      // (repo name = projectName). No separate slug-based fast-path is needed.
      artifactsNamespace: event.artifactsNamespace,
      repositoryName: event.repositoryName,
    });

    if (appRecord === undefined) {
      throw new Error(`no app found for Artifacts repository ${event.repositoryName}`);
    }

    if (appRecord.status !== "active") {
      continue;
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
    // The mock push path reuses the governed source-push handler with the
    // batch-level services (already composed by the caller).
    const result = await simulateSourcePush({
      repository: input.repository,
      caller,
      request,
      diagnostics,
      services: input.services,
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
  services: Services;
  event: ArtifactsRepoPushedEvent;
  diagnostics: { correlationId: string };
}): Promise<void> {
  const eventLog = log.child({ correlationId: input.diagnostics.correlationId });
  // Lookup via source repository name works for both old apps (repo name =
  // projectName) and new apps (repo name = slug); no separate slug path needed.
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

  if (appRecord.status !== "active") {
    eventLog.info(`ignoring Artifacts push for archived app ${appRecord.id}`);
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
    services: input.services,
    repository: input.repository,
    appRecord,
    actorId: ARTIFACTS_QUEUE_ACTOR_ID,
    sourceIdentity,
    beforeCommitSha: input.event.payload.before,
    diagnostics: input.diagnostics,
    now: new Date().toISOString(),
  });
}
