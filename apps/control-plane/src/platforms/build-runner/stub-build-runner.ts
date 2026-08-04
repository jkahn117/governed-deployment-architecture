import { templateVersions } from "@gda/template-registry";
import type {
  BuildCheckoutHooks,
  BuildExecutionStage,
  BuildMethodResult,
  BuildPreviewInput,
  BuildPreviewResult,
  BuildRunHooks,
  BuildRunInput,
  BuildRunResult,
  BuildRunner,
  BuildStageHooks,
  CheckoutAndInstallResult,
  PublishArtifactResult,
} from "./build-runner.js";
import { composeBuildRun } from "./build-runner.js";
import { sourceWorkspaceDir } from "./source-checkout.js";

/**
 * Deterministic in-process BuildRunner.
 *
 * SHIM(build-runner-stub): used when no Sandbox binding is present — Node unit
 * tests, the in-process smoke runner, and `wrangler dev` without Docker. It
 * reports the same stage sequence as the real Sandbox runner and returns a
 * deterministic manifest hash, so the governed push -> build -> promote flow
 * exercises end to end without running a container. It performs no real build.
 */

// Stages checkoutAndInstall reports.
const stubCheckoutStages: BuildExecutionStage[] = [
  "checkout-source",
  "validate-template",
  "install-dependencies",
];

// Returns synthetic output paths that satisfy the template version's artifact
// contract: its required files (which the contract evaluator checks for) plus a
// root index.html. Falls back to assets-only when the version is unknown.
function stubOutputFilesForTemplate(templateVersionId: string): string[] {
  const templateVersion = templateVersions.find(
    (candidate) => candidate.id === templateVersionId,
  );
  const requiredFiles = templateVersion?.artifactContract.requiredFiles ?? ["index.html"];

  // Deduplicate so a contract that already lists index.html does not repeat it.
  return [...new Set([...requiredFiles, "index.html"])];
}

async function reportStages(
  stages: BuildExecutionStage[],
  hooks?: BuildStageHooks,
): Promise<void> {
  for (const stage of stages) {
    await hooks?.onStage?.({ stage, status: "running" });
    await hooks?.onStage?.({ stage, status: "completed" });
  }
}

export function createStubBuildRunner(): BuildRunner {
  const runner: BuildRunner = {
    // No-op: the stub has no real container to destroy.
    async cleanup(_input: { buildId: string; sandboxName: string } | string): Promise<void> {},

    async readArtifactArchive(input): Promise<Uint8Array> {
      // Synthetic gzip payload stand-in; enough for tests to prove the build
      // persisted bytes before the deployer reads them back.
      return new TextEncoder().encode(`stub archive for ${input.buildId}`);
    },

    async checkoutAndInstall(
      input: BuildRunInput,
      hooks?: BuildCheckoutHooks,
    ): Promise<CheckoutAndInstallResult> {
      const startedAt = Date.now();
      await reportStages(stubCheckoutStages, hooks);
      return {
        status: "succeeded",
        sandboxName: input.sandboxName,
        workspaceDir: sourceWorkspaceDir(input.source),
        durationMs: Date.now() - startedAt,
      };
    },

    async build(_input: BuildRunInput, hooks?: BuildStageHooks): Promise<BuildMethodResult> {
      const startedAt = Date.now();
      await reportStages(["run-build"], hooks);
      return {
        status: "succeeded",
        logs: { stdout: "", stderr: "" },
        durationMs: Date.now() - startedAt,
      };
    },

    async publishArtifact(
      input: BuildRunInput,
      hooks?: BuildStageHooks,
    ): Promise<PublishArtifactResult> {
      const startedAt = Date.now();
      await reportStages(["publish-artifact"], hooks);
      return {
        status: "succeeded",
        manifestHash: `stub-manifest-${input.source.templateVersionId}`,
        outputDirectory: input.outputDirectory,
        // Synthetic output that satisfies whatever template's artifact contract
        // is being built (assets-only for static-app, `_worker.js` + index.html
        // for worker-app), so the stubbed happy path stays green for every
        // template kind without a real build.
        outputFiles: stubOutputFilesForTemplate(input.source.templateVersionId),
        logs: { stdout: "", stderr: "" },
        durationMs: Date.now() - startedAt,
      };
    },

    async run(input: BuildRunInput, hooks?: BuildRunHooks): Promise<BuildRunResult> {
      return composeBuildRun(runner, input, hooks);
    },

    async servePreview(_input: BuildPreviewInput, hooks?: BuildStageHooks): Promise<BuildPreviewResult> {
      await hooks?.onStage?.({ stage: "serve-preview", status: "running" });
      await hooks?.onStage?.({ stage: "serve-preview", status: "completed" });
      return { status: "succeeded", previewUrl: "https://preview.stub.example" };
    },
  };

  return runner;
}
