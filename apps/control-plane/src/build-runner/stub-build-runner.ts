import { templateVersions } from "@gda/template-registry";
import type {
  BuildExecutionStage,
  BuildRunHooks,
  BuildRunInput,
  BuildRunResult,
  BuildRunner,
} from "./build-runner.js";

/**
 * Deterministic in-process BuildRunner.
 *
 * SHIM(build-runner-stub): used when no Sandbox binding is present — Node unit
 * tests, the in-process smoke runner, and `wrangler dev` without Docker. It
 * reports the same stage sequence as the real Sandbox runner and returns a
 * deterministic manifest hash, so the governed push -> build -> promote flow
 * exercises end to end without running a container. It performs no real build.
 */

// Executable stages reported in order, matching the Sandbox runner's sequence.
const stubStages: BuildExecutionStage[] = [
  "checkout-source",
  "validate-template",
  "install-dependencies",
  "run-build",
  "publish-artifact",
  "serve-preview",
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

export function createStubBuildRunner(): BuildRunner {
  return {
    // No-op: the stub has no real container to destroy.
    async cleanup(_input: { buildId: string; sandboxName: string } | string): Promise<void> {},

    async readArtifactArchive(input): Promise<Uint8Array> {
      // Synthetic gzip payload stand-in; enough for tests to prove the build
      // persisted bytes before the deployer reads them back.
      return new TextEncoder().encode(`stub archive for ${input.buildId}`);
    },

    async run(input: BuildRunInput, hooks?: BuildRunHooks): Promise<BuildRunResult> {
      const startedAt = Date.now();

      for (const stage of stubStages) {
        await hooks?.onStage?.({ stage, status: "running" });
        await hooks?.onStage?.({ stage, status: "completed" });
      }

      return {
        status: "succeeded",
        // Deterministic stand-in so artifact identities are stable across runs.
        manifestHash: `stub-manifest-${input.source.templateVersionId}`,
        outputDirectory: input.outputDirectory,
        // Synthetic output that satisfies whatever template's artifact contract
        // is being built (assets-only for static-app, `_worker.js` + index.html
        // for worker-app), so the stubbed happy path stays green for every
        // template kind without a real build.
        outputFiles: stubOutputFilesForTemplate(input.source.templateVersionId),
        // Stub preview URL: clearly fake so it is never confused with a real one.
        previewUrl: "https://preview.stub.example",
        logs: { stdout: "", stderr: "" },
        durationMs: Date.now() - startedAt,
      };
    },
  };
}
