import type { CanonicalBuildWorkflowPayload } from "@gda/build-lifecycle";

import { resolveBuildSession, type Services, type BuildSessionObjectStub } from "../compose.js";
import type { ArtifactStore } from "../platforms/artifact-store.js";
import type { BuildRunner } from "../platforms/build-runner/build-runner.js";
import type { DeployerForTarget } from "../platforms/deploy/deployer.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import type { AppCapabilities } from "../platforms/app-capabilities.js";
import type { AppRouteCacheInvalidator } from "./types.js";

type BaseWorkflowRuntime = {
  repository: ControlPlaneRepository;
  buildSession: BuildSessionObjectStub;
  runner: BuildRunner;
};

/** Resolves dependencies shared by Workflow failure/timeout steps. */
export async function resolveFailureStepRuntime(
  services: Services | undefined,
  payload: CanonicalBuildWorkflowPayload,
): Promise<BaseWorkflowRuntime | undefined> {
  // The build session is payload-keyed (by buildAttemptId), not env-global.
  // resolveBuildSession extracts it from the namespace on Services.
  const buildSession = resolveBuildSession(services, payload);

  if (buildSession === undefined || services === undefined) {
    return undefined;
  }

  return {
    repository: services.repository,
    runner: services.buildRunner,
    buildSession,
  };
}

/** Resolves the execution dependencies needed by the build step. */
export async function resolveBuildStepRuntime(
  services: Services | undefined,
  payload: CanonicalBuildWorkflowPayload,
): Promise<(BaseWorkflowRuntime & { artifactStore: ArtifactStore }) | undefined> {
  const runtime = await resolveFailureStepRuntime(services, payload);

  if (runtime === undefined || services === undefined) {
    return undefined;
  }

  return {
    ...runtime,
    artifactStore: services.artifactStore,
  };
}

/** Resolves deploy-time dependencies after approval. */
export async function resolvePromotionStepRuntime(
  services: Services | undefined,
  payload: CanonicalBuildWorkflowPayload,
): Promise<(
  BaseWorkflowRuntime & {
    deployerForTarget: DeployerForTarget;
    appCapabilities: AppCapabilities;
    appRouteCacheInvalidator?: AppRouteCacheInvalidator;
  }
) | undefined> {
  const runtime = await resolveFailureStepRuntime(services, payload);

  if (runtime === undefined || services === undefined) {
    return undefined;
  }

  // Deploy target is per-app (read from the app's template during promotion),
  // so the resolver is threaded through rather than a pre-selected deployer.
  return {
    ...runtime,
    deployerForTarget: services.deployerForTarget,
    appCapabilities: services.appCapabilities,
    ...(services.appRouteCacheInvalidator !== undefined
      ? { appRouteCacheInvalidator: services.appRouteCacheInvalidator }
      : {}),
  };
}
