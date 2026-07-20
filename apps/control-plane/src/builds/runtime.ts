import { templateVersions } from "@gda/template-registry";
import type { CanonicalBuildWorkflowPayload } from "@gda/build-lifecycle";
import type { AppRouteCacheInvalidator } from "./types.js";
import type { ArtifactStore } from "../built-artifacts/artifact-store.js";
import type { BuildRunner } from "../build-runner/build-runner.js";
import {
  getAppDirectoryEntrypoint,
  getBuildSessionNamespace,
  type BuildSessionObjectStub,
} from "../bindings.js";
import type { Deployer } from "../deploy/deployer.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";
import { resolveControlPlaneRepository } from "../persistence/resolve-repository.js";
import { resolveMigrationApplier, type MigrationApplier } from "../orchestrator/apply-migrations.js";
import { resolveArtifactStore } from "../orchestrator/resolve-artifact-store.js";
import { resolveBuildRunner } from "../orchestrator/resolve-build-runner.js";
import { resolveDeployer } from "../orchestrator/resolve-deployer.js";
import { resolveDatabaseProvisioner, type DatabaseProvisioner } from "../orchestrator/provisioners/d1.js";
import {
  resolveAiCapabilityProvisioner,
  type AiCapabilityProvisioner,
} from "../orchestrator/provisioners/ai-gateway.js";

type BaseWorkflowRuntime = {
  repository: ControlPlaneRepository;
  buildSession: BuildSessionObjectStub;
  runner: BuildRunner;
};

/** Resolves dependencies shared by Workflow failure/timeout steps. */
export async function resolveFailureStepRuntime(
  env: unknown,
  payload: CanonicalBuildWorkflowPayload,
): Promise<BaseWorkflowRuntime | undefined> {
  const buildSessionNamespace = getBuildSessionNamespace(env);

  if (buildSessionNamespace === undefined) {
    return undefined;
  }

  return {
    repository: resolveControlPlaneRepository(env),
    runner: await resolveBuildRunner(env),
    buildSession: buildSessionNamespace.getByName(payload.buildAttemptId),
  };
}

/** Resolves the execution dependencies needed by the build step. */
export async function resolveBuildStepRuntime(
  env: unknown,
  payload: CanonicalBuildWorkflowPayload,
): Promise<(BaseWorkflowRuntime & { artifactStore: ArtifactStore }) | undefined> {
  const runtime = await resolveFailureStepRuntime(env, payload);

  if (runtime === undefined) {
    return undefined;
  }

  return {
    ...runtime,
    artifactStore: resolveArtifactStore(env),
  };
}

/** Resolves deploy-time dependencies after approval, including target-specific deployer. */
export async function resolvePromotionStepRuntime(
  env: unknown,
  payload: CanonicalBuildWorkflowPayload,
): Promise<(
  BaseWorkflowRuntime & {
    deployer: Deployer;
    databaseProvisioner: DatabaseProvisioner;
    aiCapabilityProvisioner: AiCapabilityProvisioner;
    migrationApplier: MigrationApplier;
    appRouteCacheInvalidator?: AppRouteCacheInvalidator;
  }
) | undefined> {
  const runtime = await resolveFailureStepRuntime(env, payload);

  if (runtime === undefined) {
    return undefined;
  }

  const artifactStore = resolveArtifactStore(env);
  const appRecord = await runtime.repository.getApp(payload.appId);
  const templateVersion = appRecord === undefined
    ? undefined
    : templateVersions.find((candidate) => candidate.id === appRecord.templateVersionId);
  const deployTarget = templateVersion?.artifactContract.deployTarget ?? "wfp-assets";

  const appRouteCacheInvalidator = getAppDirectoryEntrypoint(env);

  return {
    ...runtime,
    deployer: await resolveDeployer(env, artifactStore, deployTarget),
    databaseProvisioner: resolveDatabaseProvisioner(env),
    aiCapabilityProvisioner: resolveAiCapabilityProvisioner(env),
    migrationApplier: resolveMigrationApplier(env, artifactStore),
    ...(appRouteCacheInvalidator === undefined ? {} : { appRouteCacheInvalidator }),
  };
}
