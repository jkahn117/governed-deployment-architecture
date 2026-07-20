import type { BuildRunner } from "../build-runner/build-runner.js";
import { createStubBuildRunner } from "../build-runner/stub-build-runner.js";
import { getSandboxNamespace, getSandboxPreviewHostname } from "../bindings.js";

/**
 * Selects the build runner for the current environment.
 *
 * When the Sandbox container binding is present (deployed / `wrangler dev` with
 * Docker), the real Cloudflare Sandbox runner runs the build in a container. The
 * Sandbox SDK is imported lazily so Node tests/smoke — which import the
 * orchestrator but have no Sandbox binding — never load the Workers-only module
 * and instead fall back to the deterministic stub runner.
 */
export async function resolveBuildRunner(env: unknown): Promise<BuildRunner> {
  const sandboxNamespace = getSandboxNamespace(env);

  if (sandboxNamespace !== undefined) {
    const { createSandboxBuildRunner } = await import(
      "../build-runner/sandbox-build-runner.js"
    );
    // previewHostname may be undefined if SANDBOX_PREVIEW_HOSTNAME is not set;
    // the runner degrades gracefully and skips exposePort in that case.
    const previewHostname = getSandboxPreviewHostname(env);
    return createSandboxBuildRunner(sandboxNamespace, previewHostname);
  }

  // SHIM(build-runner-stub): no Sandbox binding — exercise the flow with a stub.
  return createStubBuildRunner();
}
