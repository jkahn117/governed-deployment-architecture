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

// Hooks the orchestrator passes to observe a build as it runs.
export type BuildRunHooks = {
  onStage?: (event: BuildStageEvent) => void | Promise<void>;
  // Called by the real checkout path after diffing before..after. The
  // orchestrator persists the policy decision and tells the runner whether it may
  // continue executing tenant code.
  onSourceChangePolicy?: (input: {
    changedPaths: string[];
    beforeCommitSha: string;
    afterCommitSha: string;
  }) => Promise<{ allowed: boolean; message?: string }>;
};

// Captured build output streams for user-facing status and debugging.
export type BuildLogs = {
  stdout: string;
  stderr: string;
};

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

export type BuildArtifactArchiveInput = {
  // Stable id of the build sandbox whose output should be archived.
  buildId: string;
  // Same sandbox id used during run(). Required because preview-oriented sandbox
  // names can be based on repository handles rather than build ids.
  sandboxName: string;
  // Source selection used for the build, so the runner can resolve the same
  // workspace path when archiving built output.
  source: BuildSourceSelection;
  // Built output directory relative to the runner workspace.
  outputDirectory: string;
};

export type BuildRunResult =
  | {
      status: "succeeded";
      // Deterministic hash of the built output tree; the canonical artifact id.
      manifestHash: string;
      outputDirectory: string;
      // Files produced in the output directory (relative paths, e.g.
      // "index.html"). The orchestrator checks these against the template's
      // artifact contract before archiving/deploying.
      outputFiles: string[];
      // URL of the preview file server running inside the build sandbox.
      // Present when the runner supports serve-preview (real Sandbox); undefined
      // for the stub runner. The sandbox stays alive until cleanup() is called.
      previewUrl: string | undefined;
      logs: BuildLogs;
      durationMs: number;
    }
  | {
      status: "failed";
      failedStage: BuildExecutionStage;
      exitCode: number;
      message: string;
      logs: BuildLogs;
      durationMs: number;
    };

// The orchestrator/Workflow depends on this port, not on any concrete runtime.
export interface BuildRunner {
  run(input: BuildRunInput, hooks?: BuildRunHooks): Promise<BuildRunResult>;
  // Reads the built output tree as a compressed archive while the sandbox is
  // still alive. Storage remains outside this port via ArtifactStore.
  readArtifactArchive(input: BuildArtifactArchiveInput): Promise<Uint8Array>;
  // Destroys the build sandbox / frees resources. Called by the orchestrator
  // after promotion completes (or on timeout/failure) so the sandbox is not
  // left running indefinitely. Must be idempotent — safe to call more than once.
  cleanup(input: { buildId: string; sandboxName: string } | string): Promise<void>;
}
