import { getSandbox, type Sandbox } from "@cloudflare/sandbox";
import type {
  BuildArtifactArchiveInput,
  BuildExecutionStage,
  BuildRunHooks,
  BuildRunInput,
  BuildRunResult,
  BuildRunner,
} from "./build-runner.js";
import { describeFailedCommand, failure } from "./build-failure.js";
import { logArtifactsCheckoutFingerprint, logBuildOutputFingerprint } from "./build-fingerprints.js";
import { buildManifestHashCommand, buildOutputListingCommand, parseOutputListing } from "./build-output.js";
import { PREVIEW_SERVER_PORT, previewServeCommand } from "./preview-server.js";
import { sandboxNameForInput } from "./sandbox-naming.js";
import { base64ToBytes, type ExecResult, shellQuote } from "./sandbox-shell.js";
import {
  checkoutSourceCommand,
  installDependenciesCommand,
  platformOwnedTemplateOverlayCommand,
  runSourceChangePolicyStage,
  sourceWorkspaceDir,
} from "./source-checkout.js";

// Re-export the seam modules' public API from the runner's canonical path so
// external importers (tests, orchestrator) keep the same import site after the
// split. These symbols now live in the cohesive seam modules; the runner is the
// stable entry point that composes them.
export { platformOwnedTemplateOverlayCommand } from "./source-checkout.js";
export {
  previewServeInnerScript,
  workerAppPreviewAssetsIgnore,
  workerAppPreviewWranglerConfig,
} from "./preview-server.js";

/**
 * Cloudflare Sandbox adapter for the {@link BuildRunner} port.
 *
 * Runs the canonical static-app build inside an isolated container started from
 * the build runner image (see apps/control-plane/Dockerfile), which bakes the
 * platform template baseline and its installed dependencies. Each build gets its
 * own sandbox (addressed by build id) and the container is destroyed afterwards,
 * so builds never share execution state.
 *
 * This module imports the Workers-only Sandbox SDK, so it must only be imported
 * inside the Workers runtime (lazily by the route/Workflow that uses it), never
 * at module load of the Hono app that Node tests/smoke import.
 *
 * The runner can either build the baked template baseline for tests/dev or clone
 * a real Artifacts source repository at the pushed commit for live builds.
 */

// Keep preview containers awake long enough for a human review session. If the
// sandbox sleeps, the background preview server is no longer reliably reachable
// and the public preview URL can return "Proxy routing error" before approval.
const SANDBOX_SLEEP_AFTER = "2h";

export function createSandboxBuildRunner(
  sandboxNamespace: DurableObjectNamespace<Sandbox>,
  // Wildcard hostname used to expose preview URLs (e.g. "preview.yourdomain.com").
  // Required by the Sandbox SDK's exposePort() call. When absent, the serve-preview
  // stage is skipped and previewUrl is returned as undefined.
  previewHostname?: string,
): BuildRunner {
  return {
    async cleanup(input: { buildId: string; sandboxName: string } | string): Promise<void> {
      // Destroy the sandbox container used for this build. Called by the
      // orchestrator after promotion completes or the approval window expires.
      const sandbox = getSandbox(sandboxNamespace, sandboxNameForInput(input), {
        normalizeId: true,
        sleepAfter: SANDBOX_SLEEP_AFTER,
      });
      await sandbox.destroy();
    },

    async readArtifactArchive(input: BuildArtifactArchiveInput): Promise<Uint8Array> {
      const sandbox = getSandbox(sandboxNamespace, sandboxNameForInput(input), {
        normalizeId: true,
        sleepAfter: SANDBOX_SLEEP_AFTER,
      });
      const workspaceDir = sourceWorkspaceDir(input.source);
      const outputPath = `${workspaceDir}/${input.outputDirectory}`;
      const archive = await sandbox.exec(
        `sh -c "tar -C ${shellQuote(outputPath)} -czf - . | base64 | tr -d '\\n'"`,
      );

      if (!archive.success || archive.stdout.trim().length === 0) {
        throw new Error(`artifact archive failed for build ${input.buildId}`);
      }

      return base64ToBytes(archive.stdout.trim());
    },

    async run(input: BuildRunInput, hooks?: BuildRunHooks): Promise<BuildRunResult> {
      const startedAt = Date.now();
      const sandbox = getSandbox(sandboxNamespace, sandboxNameForInput(input), {
        normalizeId: true,
        sleepAfter: SANDBOX_SLEEP_AFTER,
      });
      // Resolve the source workspace for the template baseline or checked-out repo.
      const workspaceDir = sourceWorkspaceDir(input.source);
      // Runs one stage: report running, execute, then report completed/failed.
      const runStage = async (
        stage: BuildExecutionStage,
        command: string,
        cwd?: string,
      ): Promise<ExecResult> => {
        await hooks?.onStage?.({ stage, status: "running" });
        const result = cwd === undefined
          ? await sandbox.exec(command)
          : await sandbox.exec(command, { cwd });
        await hooks?.onStage?.(
          result.success
            ? { stage, status: "completed" }
            : { stage, status: "failed", message: describeFailedCommand(stage, result) },
        );
        return result;
      };

      try {
        const checkout = await runStage(
          "checkout-source",
          checkoutSourceCommand(input.source, workspaceDir),
        );

        if (!checkout.success) {
          return failure("checkout-source", checkout, startedAt);
        }

        if (input.source.kind === "artifacts-checkout") {
          await logArtifactsCheckoutFingerprint({
            sandbox,
            workspaceDir,
            buildId: input.buildId,
            expectedCommitSha: input.source.afterCommitSha,
          });

          const sourcePolicy = await runSourceChangePolicyStage({
            source: input.source,
            workspaceDir,
            sandbox,
            hooks,
            startedAt,
          });

          if (sourcePolicy.status === "failed") {
            return sourcePolicy.result;
          }
        }

        // validate-template: pass-through for now (no-op succeeds). Real template
        // contract validation against the source tree belongs here later.
        const validate = await runStage("validate-template", "true", workspaceDir);

        if (!validate.success) {
          return failure("validate-template", validate, startedAt);
        }

        // install-dependencies: checked-out Artifacts repos do not carry
        // node_modules, so hydrate dependencies inside the isolated sandbox.
        const install = await runStage("install-dependencies", installDependenciesCommand(), workspaceDir);

        if (!install.success) {
          return failure("install-dependencies", install, startedAt);
        }

        // run-build: execute the template's pinned build command in the source tree.
        const build = await runStage("run-build", input.buildCommand, workspaceDir);

        if (!build.success) {
          return failure("run-build", build, startedAt);
        }

        if (input.source.kind === "artifacts-checkout") {
          await logBuildOutputFingerprint({
            sandbox,
            workspaceDir,
            outputDirectory: input.outputDirectory,
            buildId: input.buildId,
            expectedCommitSha: input.source.afterCommitSha,
          });
        }

        // publish-artifact: derive a deterministic manifest hash from the output.
        const manifest = await runStage(
          "publish-artifact",
          buildManifestHashCommand(input.outputDirectory),
          workspaceDir,
        );

        if (!manifest.success || manifest.stdout.trim().length === 0) {
          return failure("publish-artifact", manifest, startedAt);
        }

        // List the produced output files (relative paths) so the orchestrator
        // can enforce the template's artifact contract before archive/deploy.
        const listing = await sandbox.exec(
          buildOutputListingCommand(input.outputDirectory),
          { cwd: workspaceDir },
        );
        const outputFiles = parseOutputListing(listing.stdout);

        // serve-preview: start a background preview server on the output. The
        // sandbox is NOT destroyed here; the orchestrator calls cleanup() after
        // promotion or approval timeout. Use Node because the build image already
        // requires Node for pnpm/template builds; Python is not guaranteed there.
        //
        // This stage runs regardless of previewHostname: for worker-app builds it
        // is the runtime/data-path gate (boot the built Worker under wrangler dev
        // against a local migrated D1 and probe /api/*), and that validation must
        // fail the build even in environments with no public preview URL. Only the
        // exposePort step — which turns the running server into a public URL — is
        // gated on previewHostname.
        const serveCommand = previewServeCommand(
          input.outputDirectory,
          PREVIEW_SERVER_PORT,
        );
        const serve = await runStage("serve-preview", serveCommand, workspaceDir);

        if (!serve.success) {
          return failure("serve-preview", serve, startedAt);
        }

        let previewUrl: string | undefined;

        if (previewHostname !== undefined) {
          // Expose the preview port to get a public URL for the running server.
          const exposed = await sandbox.exposePort(PREVIEW_SERVER_PORT, {
            hostname: previewHostname,
          });
          previewUrl = exposed.url;
        }

        return {
          status: "succeeded",
          manifestHash: manifest.stdout.trim(),
          outputDirectory: input.outputDirectory,
          outputFiles,
          previewUrl,
          logs: { stdout: build.stdout, stderr: build.stderr },
          durationMs: Date.now() - startedAt,
        };
      } catch (error) {
        // On any unexpected error, destroy the sandbox to avoid leaving it warm.
        await sandbox.destroy();
        throw error;
      }
    },
  };
}
