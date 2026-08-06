import type { CanonicalBuildWorkflowPayload } from "@gda/build-lifecycle";
import type {
  App,
  ArtifactIdentity,
  BuildAttempt,
  BuildSession,
  EditablePath,
  Template,
  TemplateVersion,
} from "@gda/contracts";

import type { BuildSessionObjectStub } from "../compose.js";
import type { AppCapabilities } from "../platforms/app-capabilities.js";
import type { ArtifactStore } from "../platforms/artifact-store.js";
import type { ReviewSandboxManager } from "../platforms/ci/review-sandbox-manager.js";
import type { DeployerForTarget } from "../platforms/deploy/deployer.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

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
      // Distinguishes permanent vs retryable failures without string-sniffing messages.
      // "terminal" means failBuild already ran (durable failed + cleanup).
      failureKind?: "policy-denied" | "contract" | "stage" | "terminal";
    };

/** Inputs required to run the canonical build phase in a Workflow step. */
export type ExecuteBuildInput = {
  repository: ControlPlaneRepository;
  buildSession: BuildSessionObjectStub;
  artifactStore: ArtifactStore;
  reviewSandboxManager: ReviewSandboxManager;
  payload: CanonicalBuildWorkflowPayload & { workflowInstanceId: string };
};

/** Immutable Artifacts source coordinates used by the governed CI runners. */
export type BuildSourceSelection = {
  kind: "artifacts-checkout";
  templateId: string;
  templateVersionId: string;
  remoteUrl: string;
  beforeCommitSha: string;
  afterCommitSha: string;
  editablePaths: string[];
};

/**
 * Durable facts resolved once at checkout+install and passed as typed Workflow
 * step outputs to later build-phase steps (prototype handoff shape from the
 * workflow-restructuring spec).
 */
export type BuildCheckoutHandoff = {
  sandboxName: string;
  workspaceDir: string;
  sourceSelection: BuildSourceSelection;
  buildCommand: string;
  outputDirectory: string;
  templateId: string;
  templateVersionId: string;
  allowedEditablePaths: EditablePath[];
};

export type BuildPublishHandoff = BuildCheckoutHandoff & {
  manifestHash: string;
  outputFiles: string[];
  outputDirectory: string;
};

export type BuildPreviewHandoff = BuildPublishHandoff & {
  previewUrl: string | undefined;
};

/** Resolved app/template/attempt context shared by build-phase step helpers. */
export type BuildPhaseContext = {
  repository: ControlPlaneRepository;
  sessionObject: BuildSessionObjectStub;
  artifactStore: ArtifactStore;
  reviewSandboxManager: ReviewSandboxManager;
  payload: CanonicalBuildWorkflowPayload & { workflowInstanceId: string };
  appRecord: App;
  template: Template;
  templateVersion: TemplateVersion;
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  now: string;
};

/** Invalidates cached app-router route resolutions owned by AppDirectoryEntrypoint. */
export type AppRouteCacheInvalidator = {
  purgeAppRoute(slug: string): Promise<unknown>;
};

/** Inputs required to run the post-approval promotion phase. */
export type ExecutePromotionInput = {
  repository: ControlPlaneRepository;
  buildSession: BuildSessionObjectStub;
  // Resolver, not a deployer: promotion picks the adapter from the app
  // template's declared deploy target (assets-only vs. module worker + D1).
  deployerForTarget: DeployerForTarget;
  appCapabilities: AppCapabilities;
  appRouteCacheInvalidator?: AppRouteCacheInvalidator;
  /** Sole authority for retained review-sandbox cleanup. */
  reviewSandboxManager: ReviewSandboxManager;
  payload: CanonicalBuildWorkflowPayload & { workflowInstanceId: string };
  buildResult: Extract<ExecuteBuildResult, { status: "preview-ready" }>;
};
