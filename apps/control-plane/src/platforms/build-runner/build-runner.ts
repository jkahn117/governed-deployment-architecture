/**
 * Build runner port for the Build Orchestrator.
 *
 * This is the execution-environment seam for canonical builds: given a source
 * selection and the template's build contract, a runner checks out the source,
 * runs the build, and reports a deterministic artifact manifest hash (or the
 * stage that failed). The port keeps the orchestrator/Workflow independent of
 * *where* the build runs, so the Cloudflare Sandbox adapter can be swapped for a
 * future Containers/remote-Artifacts runner without touching orchestration.
 *
 * Hybrid coarse methods map to Workflow step boundaries (checkout+install,
 * build, publish-artifact). Preview, archive read, and cleanup stay separate so
 * the orchestrator can gate on the artifact contract and free the sandbox
 * explicitly. A thin `run()` composition remains for expand-phase callers.
 *
 * This package is intentionally side-effect-free at module load: the concrete
 * Sandbox adapter (which imports the Workers-only SDK) lives in a separate module
 * that callers import lazily, so Node tests/smoke can import the orchestrator
 * without pulling in `cloudflare:workers`.
 */

// Which source tree the runner should build.
export type BuildSourceSelection =
  | {
      // SHIM(artifacts-source): tests, smoke, and binding-absent dev still build
      // the platform template baseline baked into the runner image.
      kind: "template-baseline";
      templateId: string;
      templateVersionId: string;
    }
  | {
      // Real Artifacts checkout path: clone the app repository at the pushed
      // commit using a short-lived read token, then diff before..after for policy.
      kind: "artifacts-checkout";
      templateId: string;
      templateVersionId: string;
      remoteUrl: string;
      beforeCommitSha: string;
      afterCommitSha: string;
      readToken: string;
      // Tenant-editable path roots (template editablePaths + the always-editable
      // docs allowlist). The platform-owned overlay refreshes every baseline file
      // EXCEPT these from the golden baseline, so platform fixes propagate to
      // long-lived forks while tenant edits under these roots are preserved.
      editablePaths: string[];
    };

// Canonical build execution stages a runner can fail at (matches the lifecycle
// stage vocabulary in @gda/build-lifecycle for the executable portion).
export type BuildExecutionStage =
  | "checkout-source"
  | "source-change-policy"
  | "validate-template"
  | "install-dependencies"
  | "run-build"
  | "publish-artifact"
  // serve-preview: runner starts a preview server so the orchestrator can expose
  // a preview URL; the sandbox stays alive until cleanup() is called. For
  // worker-app builds this stage also boots the built Worker under `wrangler dev`
  // against a local, migration-seeded D1 and validates the data path, so a Worker
  // that fails to boot or whose API errors fails the build before approval.
  | "serve-preview";

// Stage transitions a runner reports as it executes, so the orchestrator can
// stream live progress without knowing how the runner is implemented.
export type BuildStageEvent = {
  stage: BuildExecutionStage;
  status: "running" | "completed" | "failed";
  // Present on failure to explain what went wrong.
  message?: string;
};

// Hooks shared by stage-owning runner methods (progress events only).
export type BuildStageHooks = {
  onStage?: (event: BuildStageEvent) => void | Promise<void>;
};

// Checkout+install hooks: stage progress plus source-change policy (checkout only).
export type BuildCheckoutHooks = BuildStageHooks & {
  // Called by the real checkout path after diffing before..after. The
  // orchestrator persists the policy decision and tells the runner whether it may
  // continue executing tenant code.
  onSourceChangePolicy?: (input: {
    changedPaths: string[];
    beforeCommitSha: string;
    afterCommitSha: string;
  }) => Promise<{ allowed: boolean; message?: string }>;
};

// Expand-phase alias: full hook set accepted by thin `run()` composition.
export type BuildRunHooks = BuildCheckoutHooks;

// Captured build output streams for user-facing status and debugging.
export type BuildLogs = {
  stdout: string;
  stderr: string;
};

// Identity + source + build contract needed to address a sandbox and run stages.
export type BuildRunInput = {
  // Stable id used to address the build's isolated execution environment.
  buildId: string;
  // DNS-safe sandbox id used for preview URLs. It may differ from buildId to keep
  // operator-facing URLs aligned with repository infrastructure handles.
  sandboxName: string;
  source: BuildSourceSelection;
  buildCommand: string;
  outputDirectory: string;
};

// Shared addressing for methods that re-attach to an existing sandbox workspace.
export type BuildWorkspaceRef = {
  buildId: string;
  sandboxName: string;
  source: BuildSourceSelection;
};

export type BuildArtifactArchiveInput = BuildWorkspaceRef & {
  // Built output directory relative to the runner workspace.
  outputDirectory: string;
};

// Failed stage result shared across hybrid methods and thin `run()` composition.
export type BuildStageFailure = {
  status: "failed";
  failedStage: BuildExecutionStage;
  exitCode: number;
  message: string;
  logs: BuildLogs;
  durationMs: number;
};

// checkout+install success carries sandbox identity for later step handoff.
export type CheckoutAndInstallResult =
  | {
      status: "succeeded";
      sandboxName: string;
      workspaceDir: string;
      durationMs: number;
    }
  | BuildStageFailure;

export type BuildMethodResult =
  | {
      status: "succeeded";
      logs: BuildLogs;
      durationMs: number;
    }
  | BuildStageFailure;

export type PublishArtifactResult =
  | {
      status: "succeeded";
      manifestHash: string;
      outputDirectory: string;
      outputFiles: string[];
      logs: BuildLogs;
      durationMs: number;
    }
  | BuildStageFailure;

export type BuildRunResult =
  | {
      status: "succeeded";
      // Deterministic hash of the built output tree; the canonical artifact id.
      manifestHash: string;
      outputDirectory: string;
      // Relative paths of files in the output directory (e.g. "index.html").
      // Orchestrator feeds these to evaluateArtifactContract before servePreview().
      outputFiles: string[];
      logs: BuildLogs;
      durationMs: number;
    }
  | BuildStageFailure;

// Addresses the sandbox created by checkout/run. Same sandboxName re-attaches.
export type BuildPreviewInput = BuildWorkspaceRef & {
  outputDirectory: string;
};

// Outcome of starting the preview server. Orchestrator calls this only after
// the artifact contract passed; a failed serve-preview fails the build.
export type BuildPreviewResult =
  | {
      status: "succeeded";
      // Public preview URL when exposePort ran; undefined for stub / no hostname.
      previewUrl: string | undefined;
    }
  | {
      status: "failed";
      failedStage: "serve-preview";
      message: string;
    };

// The orchestrator/Workflow depends on this port, not on any concrete runtime.
export interface BuildRunner {
  // Checkout, source-change policy, validate-template placeholder, install.
  checkoutAndInstall(
    input: BuildRunInput,
    hooks?: BuildCheckoutHooks,
  ): Promise<CheckoutAndInstallResult>;
  // Template buildCommand on the still-alive sandbox workspace.
  build(input: BuildRunInput, hooks?: BuildStageHooks): Promise<BuildMethodResult>;
  // Deterministic manifest hash + output file listing for the contract gate.
  publishArtifact(
    input: BuildRunInput,
    hooks?: BuildStageHooks,
  ): Promise<PublishArtifactResult>;
  // Expand-phase composition: checkoutAndInstall → build → publishArtifact.
  // Prefer the hybrid methods from Workflow steps; keep run() for existing callers.
  run(input: BuildRunInput, hooks?: BuildRunHooks): Promise<BuildRunResult>;
  // Start preview on the sandbox from checkout/run. Call only after contract passes.
  servePreview(input: BuildPreviewInput, hooks?: BuildStageHooks): Promise<BuildPreviewResult>;
  // Reads the built output tree as a compressed archive while the sandbox is
  // still alive. Storage remains outside this port via ArtifactStore.
  readArtifactArchive(input: BuildArtifactArchiveInput): Promise<Uint8Array>;
  // Destroys the build sandbox / frees resources. Called by the orchestrator
  // after promotion completes (or on timeout/failure) so the sandbox is not
  // left running indefinitely. Must be idempotent — safe to call more than once.
  cleanup(input: { buildId: string; sandboxName: string } | string): Promise<void>;
}

/**
 * Thin composition of hybrid methods for expand-phase callers.
 * Stops at the first failed stage; does not call cleanup (caller owns lifecycle).
 */
export async function composeBuildRun(
  runner: Pick<BuildRunner, "checkoutAndInstall" | "build" | "publishArtifact">,
  input: BuildRunInput,
  hooks?: BuildRunHooks,
): Promise<BuildRunResult> {
  const startedAt = Date.now();
  const checkout = await runner.checkoutAndInstall(input, hooks);
  if (checkout.status === "failed") {
    return checkout;
  }

  const built = await runner.build(input, hooks);
  if (built.status === "failed") {
    return built;
  }

  const published = await runner.publishArtifact(input, hooks);
  if (published.status === "failed") {
    return published;
  }

  return {
    status: "succeeded",
    manifestHash: published.manifestHash,
    outputDirectory: published.outputDirectory,
    outputFiles: published.outputFiles,
    logs: {
      stdout: [built.logs.stdout, published.logs.stdout].filter(Boolean).join("\n"),
      stderr: [built.logs.stderr, published.logs.stderr].filter(Boolean).join("\n"),
    },
    durationMs: Date.now() - startedAt,
  };
}
