import type { CanonicalBuildWorkflowPayload } from "@gda/build-lifecycle";
import type { ArtifactIdentity } from "@gda/contracts";
import type { ArtifactStore } from "../built-artifacts/artifact-store.js";
import type { BuildRunner } from "../build-runner/build-runner.js";
import type { BuildSessionObjectStub } from "../bindings.js";
import type { Deployer } from "../deploy/deployer.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";
import type { DatabaseProvisioner } from "../orchestrator/provisioners/d1.js";
import type { AiCapabilityProvisioner } from "../orchestrator/provisioners/ai-gateway.js";
import type { MigrationApplier } from "../orchestrator/apply-migrations.js";

/**
 * Build phase result checkpointed by the Workflow before human approval.
 */
export type ExecuteBuildResult =
  | {
      status: "preview-ready";
      artifactIdentity: ArtifactIdentity;
      previewUrl: string | undefined;
      previewExpiresAt: string;
    }
  | {
      status: "failed";
      failureMessage: string;
    };

/** Inputs required to run the canonical build phase in a Workflow step. */
export type ExecuteBuildInput = {
  repository: ControlPlaneRepository;
  buildSession: BuildSessionObjectStub;
  runner: BuildRunner;
  artifactStore: ArtifactStore;
  env?: unknown;
  payload: CanonicalBuildWorkflowPayload & { workflowInstanceId: string };
};

/** Invalidates cached app-router route resolutions owned by AppDirectoryEntrypoint. */
export type AppRouteCacheInvalidator = {
  purgeAppRoute(slug: string): Promise<unknown>;
};

/** Inputs required to run the post-approval promotion phase. */
export type ExecutePromotionInput = {
  repository: ControlPlaneRepository;
  buildSession: BuildSessionObjectStub;
  runner: BuildRunner;
  deployer: Deployer;
  databaseProvisioner?: DatabaseProvisioner;
  aiCapabilityProvisioner?: AiCapabilityProvisioner;
  migrationApplier?: MigrationApplier;
  appRouteCacheInvalidator?: AppRouteCacheInvalidator;
  payload: CanonicalBuildWorkflowPayload & { workflowInstanceId: string };
  buildResult: Extract<ExecuteBuildResult, { status: "preview-ready" }>;
};
