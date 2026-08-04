import type { ArtifactStore } from "../artifact-store.js";
import type { Deployer, DeployInput, DeployResult } from "./deployer.js";
import { createSubdomainAppUrl, createWfpScriptName } from "./identities.js";

/**
 * Deterministic in-process Deployer.
 *
 * SHIM(deploy): used when no Workers-for-Platforms binding/credentials are
 * present — Node unit tests, the in-process smoke runner, and `wrangler dev`
 * without a provisioned dispatch namespace. It performs no real upload; it
 * returns a deterministic, clearly-fake subdomain URL in the shape the real
 * adapter will produce (`https://<slug>.<router-host>/`, per ADR-0001 as updated
 * by #16) so the governed push → build → promote → deploy flow exercises end to
 * end without touching the Cloudflare account.
 */

// Clearly-fake router base so a stub URL is never mistaken for a real one. The
// `.gda.local` suffix matches the placeholder convention used elsewhere in the
// prototype (e.g. app platformHostname).
const STUB_ROUTER_BASE = "https://apps.gda.local";

export function createStubDeployer(artifactStore?: ArtifactStore): Deployer {
  return {
    async deploy(input: DeployInput): Promise<DeployResult> {
      const startedAt = Date.now();

      if (artifactStore !== undefined) {
        const archive = await artifactStore.get({
          appId: input.appId,
          artifactIdentity: input.artifactIdentity,
        });

        if (archive === undefined) {
          return {
            status: "failed",
            message: `artifact archive was not found: ${input.artifactIdentity.manifestHash}`,
            durationMs: Date.now() - startedAt,
          };
        }
      }

      // Stub keeps the real shared-namespace script shape without API calls.
      const scriptName = createWfpScriptName({ appName: input.artifactIdentity.repositoryName });

      return {
        status: "succeeded",
        // Subdomain-per-app URL shape (ADR-0001 as updated by #16); fake host.
        url: createSubdomainAppUrl({ routerBaseUrl: STUB_ROUTER_BASE, appSlug: input.appSlug }),
        scriptName,
        durationMs: Date.now() - startedAt,
      };
    },
  };
}
