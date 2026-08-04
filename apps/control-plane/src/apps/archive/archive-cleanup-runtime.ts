import type { App, BuildProgressEvent } from "@gda/contracts";
import type { BuildSessionObjectStub } from "../../compose.js";
import type { Services } from "../../compose.js";
import { createCloudflareWfpClient } from "../../platforms/deploy/wfp-client.js";
import { createWfpScriptName } from "../../platforms/deploy/identities.js";
import type { ArtifactArchiveDeleter } from "../../platforms/artifact-store.js";
import {
  createGatekeeperAiCapabilityDeprovisioner,
} from "../../platforms/ai-gateway.js";
import { createCloudflareD1Deprovisioner } from "../../platforms/d1-provisioner.js";
import type { ArchiveCleanupStage } from "./archive-cleanup.js";

/** Resolves the narrow, idempotent product operations used by archive cleanup. */
export async function createArchiveCleanupStages(input: {
  services: Services;
  appId: string;
}): Promise<ArchiveCleanupStage[]> {
  const appRecord = await requireArchivedApp(input.services.repository, input.appId);

  return [
    {
      name: "purge-route-cache",
      run: async () => {
        const directory = input.services.appRouteCacheInvalidator;
        if (directory === undefined) {
          throw new Error("app directory binding is unavailable");
        }
        await directory.purgeAppRoute(appRecord.slug);
      },
    },
    {
      name: "cancel-builds",
      run: () => cancelNonterminalBuilds(input),
    },
    {
      name: "delete-push-subscription",
      run: async () => {
        if (appRecord.sourceRepository === undefined) return;
        const artifacts = input.services.artifactsManager;
        if (artifacts === undefined) throw new Error("Artifacts binding is unavailable");
        await artifacts.deleteRepositoryPushSubscription({
          repositoryName: appRecord.sourceRepository.repositoryName ?? appRecord.slug,
        });
      },
    },
    {
      name: "delete-user-script",
      run: async () => {
        const appName = appRecord.sourceRepository?.repositoryName ?? appRecord.projectName;
        if (appName === undefined) return;
        const config = input.services.wfpDeployConfig;
        if (config === undefined) throw new Error("WFP cleanup configuration is unavailable");
        await createCloudflareWfpClient(config).deleteUserScript({
          namespace: config.namespace,
          scriptName: createWfpScriptName({ appName }),
        });
      },
    },
    {
      name: "delete-source-repository",
      run: async () => {
        if (appRecord.sourceRepository === undefined) return;
        const artifacts = input.services.artifactsManager;
        if (artifacts === undefined) throw new Error("Artifacts binding is unavailable");
        await artifacts.deleteRepository(appRecord.sourceRepository.repositoryName ?? appRecord.slug);
      },
    },
    {
      name: "deprovision-capabilities",
      run: () => deprovisionCapabilities(input.services, appRecord),
    },
    {
      name: "delete-artifact-archives",
      run: () => deleteArtifactArchives(input.services, appRecord.id),
    },
  ];
}

/** Cancels every queued/running build and closes its durable and live session state. */
export async function cancelNonterminalBuilds(input: {
  services: Services;
  appId: string;
}): Promise<void> {
  const { services } = input;
  const attempts = (await services.repository.listBuildAttempts({})).filter(
    (attempt) => attempt.appId === input.appId
      && (
        attempt.status === "queued"
        || attempt.status === "running"
        || (attempt.status === "canceled" && attempt.failureMessage === "app was archived")
      ),
  );
  const workflow = services.canonicalBuildWorkflow;
  const sessionNamespace = services.buildSessionNamespace;
  const runner = services.buildRunner;

  for (const attempt of attempts) {
    if (attempt.workflowInstanceId !== undefined) {
      if (workflow === undefined) throw new Error("canonical build workflow binding is unavailable");
      const instance = await workflow.get(attempt.workflowInstanceId);
      const instanceStatus = await instance.status();
      if (!["complete", "errored", "terminated"].includes(instanceStatus.status)) {
        await instance.terminate();
      }
    }

    const finishedAt = new Date().toISOString();
    if (attempt.buildSessionId !== undefined) {
      const session = await services.repository.getBuildSession(attempt.buildSessionId);
      if (session !== undefined) {
        await services.repository.saveBuildSession({ ...session, status: "closed" });
      }
      const liveSession = sessionNamespace?.getByName(attempt.id) as (
        BuildSessionObjectStub & { closeSession(): Promise<void> }
      ) | undefined;
      await liveSession?.closeSession();
    }

    const existingEvents = await services.repository.listBuildProgressEvents(attempt.id);
    const terminalEvent: BuildProgressEvent = {
      id: `event-archive-${attempt.id}`,
      buildAttemptId: attempt.id,
      sequence: (existingEvents.at(-1)?.sequence ?? -1) + 1,
      stage: "canceled",
      status: "failed",
      message: "Build canceled because the app was archived.",
      createdAt: finishedAt,
    };
    await services.repository.saveBuildProgressEvents([terminalEvent]);

    if (attempt.previewSandboxName !== undefined) {
      await runner.cleanup({ buildId: attempt.id, sandboxName: attempt.previewSandboxName });
    }

    // Persist terminal attempt state last so retries repeat any interrupted cleanup.
    await services.repository.saveBuildAttempt({
      ...attempt,
      status: "canceled",
      failureMessage: "app was archived",
      finishedAt,
    });
  }
}

async function deprovisionCapabilities(services: Services, appRecord: App): Promise<void> {
  for (const grant of appRecord.capabilityGrants) {
    if (grant.capability === "d1") {
      const config = services.controlPlaneAccountApiConfig;
      if (config === undefined) throw new Error("D1 cleanup configuration is unavailable");
      await createCloudflareD1Deprovisioner(config).deprovision({
        databaseId: grant.resourceRef,
      });
    } else if (grant.capability === "ai") {
      const gatekeeper = services.aiGatekeeper;
      if (gatekeeper === undefined) throw new Error("AI gatekeeper binding is unavailable");
      await createGatekeeperAiCapabilityDeprovisioner(gatekeeper).deprovision({
        resourceRef: grant.resourceRef,
      });
    }
  }
}

async function deleteArtifactArchives(
  services: Services,
  appId: string,
): Promise<void> {
  const artifactStore = services.artifactStore;
  // The artifact store must support archive deletion (R2-backed stores do;
  // the in-memory stub does not). The original code threw when the R2 bucket
  // binding was absent; this check preserves that behavior.
  if (!isArchiveDeleter(artifactStore)) {
    throw new Error("artifact archive bucket is unavailable");
  }
  const repository = services.repository;
  const latestDeployment = await repository.getLatestSuccessfulDeploymentForApp(appId);
  const appVersion = latestDeployment === undefined
    ? undefined
    : await repository.getAppVersion(latestDeployment.appVersionId);
  const retainedManifestHash = appVersion?.artifactIdentity.manifestHash;
  const appVersions = await repository.listAppVersionsForApp(appId, 10_000);
  const otherManifestHashes = new Set<string>();
  for (const otherApp of await repository.listAllApps()) {
    if (otherApp.id === appId) continue;
    for (const version of await repository.listAppVersionsForApp(otherApp.id, 10_000)) {
      otherManifestHashes.add(version.artifactIdentity.manifestHash);
    }
  }
  const legacyManifestHashes = [...new Set(
    appVersions.map((version) => version.artifactIdentity.manifestHash),
  )].filter((manifestHash) =>
    manifestHash !== retainedManifestHash && !otherManifestHashes.has(manifestHash)
  );
  await artifactStore.deleteAppArchives({
    appId,
    ...(retainedManifestHash === undefined ? {} : { retainManifestHash: retainedManifestHash }),
    legacyManifestHashes,
  });
}

// Type guard: only R2-backed artifact stores implement archive deletion. The
// in-memory stub does not, so this preserves the original "bucket unavailable"
// error when there is no R2 binding.
function isArchiveDeleter(store: unknown): store is ArtifactArchiveDeleter {
  return typeof (store as ArtifactArchiveDeleter)?.deleteAppArchives === "function";
}

async function requireArchivedApp(
  repository: Services["repository"],
  appId: string,
): Promise<App> {
  const appRecord = await repository.getApp(appId);
  if (appRecord === undefined || appRecord.status !== "archived") {
    throw new Error(`archived app was not found: ${appId}`);
  }
  return appRecord;
}
