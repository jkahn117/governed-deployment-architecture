import { getSandbox, type Sandbox } from "@cloudflare/sandbox";
import type {
  BuildArtifactArchiveInput,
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
 * Runs the canonical build inside an isolated container started from the build
 * runner image (see apps/control-plane/Dockerfile). Hybrid coarse methods map to
 * Workflow step boundaries and re-attach by sandbox name so the filesystem can
 * survive across steps while the container stays running. Mid-method stage
 * failures return a failed result without destroying the sandbox — cleanup is
 * owned by the orchestrator so Workflow retries can reuse the workspace.
 *
 * This module imports the Workers-only Sandbox SDK, so it must only be imported
 * inside the Workers runtime (lazily by the route/Workflow that uses it), never
 * at module load of the Hono app that Node tests/smoke import.
 */

// Keep preview containers awake long enough for a human review session. If the
// sandbox sleeps, the background preview server is no longer reliably reachable
// and the public preview URL can return "Proxy routing error" before approval.
const SANDBOX_SLEEP_AFTER = "2h";

function attachSandbox(
  sandboxNamespace: DurableObjectNamespace<Sandbox>,
  input: { buildId: string; sandboxName: string } | string,
): Sandbox {
  return getSandbox(sandboxNamespace, sandboxNameForInput(input), {
    normalizeId: true,
    sleepAfter: SANDBOX_SLEEP_AFTER,
  });
}

// Runs one stage: report running, execute, then report completed/failed.
async function runStage(
  sandbox: Sandbox,
  hooks: BuildStageHooks | undefined,
  stage: BuildExecutionStage,
  command: string,
  cwd?: string,
): Promise<ExecResult> {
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
}

export function createSandboxBuildRunner(
  sandboxNamespace: DurableObjectNamespace<Sandbox>,
  // Wildcard hostname used to expose preview URLs (e.g. "preview.yourdomain.com").
  // Required by the Sandbox SDK's exposePort() call. When absent, serve-preview
  // still runs (it is the worker-app runtime gate) but previewUrl is undefined.
  previewHostname?: string,
): BuildRunner {
  const runner: BuildRunner = {
    async cleanup(input: { buildId: string; sandboxName: string } | string): Promise<void> {
      // Destroy the sandbox container used for this build. Called by the
      // orchestrator after promotion completes or the approval window expires.
      const sandbox = attachSandbox(sandboxNamespace, input);
      await sandbox.destroy();
    },

    async readArtifactArchive(input: BuildArtifactArchiveInput): Promise<Uint8Array> {
      const sandbox = attachSandbox(sandboxNamespace, input);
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

    async checkoutAndInstall(
      input: BuildRunInput,
      hooks?: BuildCheckoutHooks,
    ): Promise<CheckoutAndInstallResult> {
      const startedAt = Date.now();
      const sandbox = attachSandbox(sandboxNamespace, input);
      const workspaceDir = sourceWorkspaceDir(input.source);
      const stage = (
        s: BuildExecutionStage,
        command: string,
        cwd?: string,
      ) => runStage(sandbox, hooks, s, command, cwd);

      // Stage failures return failed results without destroy so Workflow can retry.
      const checkout = await stage(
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
      const validate = await stage("validate-template", "true", workspaceDir);

      if (!validate.success) {
        return failure("validate-template", validate, startedAt);
      }

      // install-dependencies: checked-out Artifacts repos do not carry
      // node_modules, so hydrate dependencies inside the isolated sandbox.
      const install = await stage("install-dependencies", installDependenciesCommand(), workspaceDir);

      if (!install.success) {
        return failure("install-dependencies", install, startedAt);
      }

      return {
        status: "succeeded",
        sandboxName: input.sandboxName,
        workspaceDir,
        durationMs: Date.now() - startedAt,
      };
    },

    async build(input: BuildRunInput, hooks?: BuildStageHooks): Promise<BuildMethodResult> {
      const startedAt = Date.now();
      const sandbox = attachSandbox(sandboxNamespace, input);
      const workspaceDir = sourceWorkspaceDir(input.source);

      const build = await runStage(sandbox, hooks, "run-build", input.buildCommand, workspaceDir);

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

      return {
        status: "succeeded",
        logs: { stdout: build.stdout, stderr: build.stderr },
        durationMs: Date.now() - startedAt,
      };
    },

    async publishArtifact(
      input: BuildRunInput,
      hooks?: BuildStageHooks,
    ): Promise<PublishArtifactResult> {
      const startedAt = Date.now();
      const sandbox = attachSandbox(sandboxNamespace, input);
      const workspaceDir = sourceWorkspaceDir(input.source);

      // publish-artifact: derive a deterministic manifest hash from the output.
      const manifest = await runStage(
        sandbox,
        hooks,
        "publish-artifact",
        buildManifestHashCommand(input.outputDirectory),
        workspaceDir,
      );

      if (!manifest.success || manifest.stdout.trim().length === 0) {
        return failure("publish-artifact", manifest, startedAt);
      }

      // List produced files so the orchestrator can evaluate the artifact
      // contract before servePreview() (contract-failing builds never preview).
      const listing = await sandbox.exec(
        buildOutputListingCommand(input.outputDirectory),
        { cwd: workspaceDir },
      );
      const outputFiles = parseOutputListing(listing.stdout);

      return {
        status: "succeeded",
        manifestHash: manifest.stdout.trim(),
        outputDirectory: input.outputDirectory,
        outputFiles,
        logs: { stdout: manifest.stdout, stderr: manifest.stderr },
        durationMs: Date.now() - startedAt,
      };
    },

    async run(input: BuildRunInput, hooks?: BuildRunHooks): Promise<BuildRunResult> {
      return composeBuildRun(runner, input, hooks);
    },

    async servePreview(input: BuildPreviewInput, hooks?: BuildStageHooks): Promise<BuildPreviewResult> {
      // Re-attach to the sandbox created by checkout/run (still alive; cleanup later).
      const sandbox = attachSandbox(sandboxNamespace, input);
      const workspaceDir = sourceWorkspaceDir(input.source);

      // serve-preview: background preview on the built output. Sandbox is NOT
      // destroyed here — cleanup() runs after promotion or approval timeout.
      // Always runs (worker-app runtime/data-path gate); only exposePort is
      // gated on previewHostname. Stage failure does not destroy (retry-safe).
      const serve = await runStage(
        sandbox,
        hooks,
        "serve-preview",
        previewServeCommand(input.outputDirectory, PREVIEW_SERVER_PORT),
        workspaceDir,
      );

      if (!serve.success) {
        return {
          status: "failed",
          failedStage: "serve-preview",
          message: describeFailedCommand("serve-preview", serve),
        };
      }

      let previewUrl: string | undefined;

      if (previewHostname !== undefined) {
        const exposed = await sandbox.exposePort(PREVIEW_SERVER_PORT, {
          hostname: previewHostname,
        });
        previewUrl = exposed.url;
      }

      return { status: "succeeded", previewUrl };
    },
  };

  return runner;
}
