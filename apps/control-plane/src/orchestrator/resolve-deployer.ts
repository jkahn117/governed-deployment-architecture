import type { ArtifactDeployTarget } from "@gda/contracts";
import type { Deployer } from "../deploy/deployer.js";
import type { ArtifactStore } from "../built-artifacts/artifact-store.js";
import { getWfpDeployConfig } from "../bindings.js";
import { createStubDeployer } from "../deploy/stub-deployer.js";

/**
 * Selects the deployer for the current environment.
 *
 * Mirrors {@link import("./resolve-build-runner.js").resolveBuildRunner}: when
 * the Workers-for-Platforms binding/credentials are present (deployed, with a
 * provisioned dispatch namespace), the real adapter publishes the artifact to
 * the serving runtime. Otherwise — Node tests/smoke and `wrangler dev` without
 * a namespace — it falls back to the deterministic stub deployer.
 *
 * The real adapter is imported lazily only when explicit WFP deploy config is
 * complete. This keeps Node tests/smoke and unconfigured local dev on the stub
 * while allowing approved live environments to publish through WFP.
 */
export async function resolveDeployer(
  env: unknown,
  artifactStore: ArtifactStore,
  // Serving target the app's template declares. Selects which live WFP adapter
  // publishes the artifact: assets-only (static-app) vs. module worker + D1
  // (worker-app). Defaults to assets-only for backward compatibility.
  deployTarget: ArtifactDeployTarget = "wfp-assets",
): Promise<Deployer> {
  const wfpDeployConfig = getWfpDeployConfig(env);

  if (wfpDeployConfig !== undefined) {
    // worker-app target: publish a module Worker + assets and bind D1. Selected
    // only with live WFP config; the real publish lives in wfp-worker-deployer.ts.
    if (deployTarget === "wfp-worker") {
      const [{ createWfpWorkerDeployer }, { createCloudflareWfpClient }] = await Promise.all([
        import("../deploy/wfp-worker-deployer.js"),
        import("../deploy/wfp-client.js"),
      ]);

      return createWfpWorkerDeployer({
        ...wfpDeployConfig,
        artifactStore,
        wfpClient: createCloudflareWfpClient(wfpDeployConfig),
      });
    }

    const [{ createWfpDeployer }, { createCloudflareWfpClient }] = await Promise.all([
      import("../deploy/wfp-deployer.js"),
      import("../deploy/wfp-client.js"),
    ]);

    return createWfpDeployer({
      ...wfpDeployConfig,
      artifactStore,
      wfpClient: createCloudflareWfpClient(wfpDeployConfig),
    });
  }

  // SHIM(deploy): default path for tests, smoke, and unconfigured local dev. The
  // stub serves both targets locally so the worker-app seam runs end to end.
  return createStubDeployer(artifactStore);
}
