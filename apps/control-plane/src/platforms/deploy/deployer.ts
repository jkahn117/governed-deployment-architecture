import type {
  ArtifactDeployTarget,
  ArtifactIdentity,
  CapabilityGrant,
  WfpDeployedConfig,
} from "@gda/contracts";
import type { OperationDiagnostics } from "../../diagnostics.js";
/**
 * Deployer port for the Deploy module.
 *
 * This is the runtime-target seam for governed deployments: given a built
 * artifact identity and the app's addressing info, a deployer publishes the
 * artifact to the serving runtime (Workers for Platforms) and reports the
 * public URL it is served at — or why publishing failed. The port keeps the
 * Build Orchestrator / promotion path independent of *where* apps are served,
 * mirroring the {@link import("../build-runner/build-runner.js").BuildRunner}
 * port so the real Workers-for-Platforms adapter can be swapped in without
 * touching promotion orchestration.
 *
 * Per ADR-0001 the prototype serves each app as a platform-owned Workers Assets
 * upload inside a shared production dispatch namespace, addressed by the app's
 * internal repo/project name, and routed path-based via the app-router Worker
 * (`https://<router>/apps/<slug>/`). The deployer owns URL construction so the
 * orchestrator simply records whatever URL the runtime assigned.
 *
 * Like the BuildRunner port, this module is side-effect-free at load: the
 * concrete Workers-for-Platforms adapter (which calls the Cloudflare API) lives
 * in a separate module imported lazily, so Node tests/smoke can import the
 * orchestrator without pulling in Workers-only dependencies.
 */

// What the deployer needs to publish one app version to the serving runtime.
export type DeployInput = {
  // Stable id of the deployment record; addresses the operation for idempotency.
  deploymentId: string;
  // Tenant owning the app; retained for ownership tags and policy attribution.
  tenantId: string;
  appId: string;
  // App slug: the human-facing path segment in the public URL.
  appSlug: string;
  // The immutable version being deployed (recorded for addressing/rollback).
  appVersionId: string;
  // The built artifact to serve (the publish source for the asset upload).
  artifactIdentity: ArtifactIdentity;
  // Human-readable actor name used only for runtime metadata tags. When absent,
  // WFP deployers fall back to actorId so system-triggered deployments remain
  // attributable without requiring a user email.
  actorUsername?: string;
  // Stable actor id for policy/deployment attribution and fallback tagging.
  actorId: string;
  // Observability-only metadata propagated from the control-plane operation.
  diagnostics?: OperationDiagnostics;
  // The app's platform-provisioned runtime capability grants (ADR-0005), e.g.
  // the D1 database for a worker-app template that declares "d1". Always an
  // array (empty for assets-only static-app deployments). The wfp-worker
  // deployer derives its binding list from this (skipping "paused" grants); the
  // wfp-assets deployer ignores it.
  capabilityGrants: CapabilityGrant[];
};

export type DeployResult =
  | {
      status: "succeeded";
      // Public URL the deployed app is served at; recorded on the Deployment.
      url: string;
      // The runtime script name the artifact was published as. Kept so future
      // rollback/redeploy can re-address the same script.
      scriptName: string;
      durationMs: number;
      // The platform-synthesized wrangler config (sanitized: asset JWT stripped).
      // Persisted on the Deployment record so the dashboard Config tab can show
      // what the platform deployed on the tenant's behalf. Absent when the
      // deployer does not produce one (e.g. the stub deployer).
      wfpDeployedConfig?: WfpDeployedConfig;
    }
  | {
      status: "failed";
      // Human-readable reason the publish failed; surfaced on the failed build.
      message: string;
      durationMs: number;
    };

// The promotion path depends on this port, not on any concrete serving runtime.
export interface Deployer {
  deploy(input: DeployInput): Promise<DeployResult>;
}

/**
 * Selects the deployer for one app's declared deploy target.
 *
 * Deploy target is per-app runtime data (it comes from the app's template), so
 * the composition root cannot resolve a single deployer up front — doing so is
 * what silently published worker-apps through the assets-only adapter. Domain
 * code calls this with the target it read from the template registry; the
 * composition root supplies the implementation closed over its deploy config.
 */
export type DeployerForTarget = (deployTarget: ArtifactDeployTarget) => Promise<Deployer>;

/**
 * Strips the asset JWT (a short-lived upload credential) from WFP worker metadata
 * and returns the sanitized config for persistence on the Deployment record. Both
 * the assets-only and module-worker deployers use this so the JWT never reaches
 * the durable store or the dashboard Config tab.
 */
export function sanitizeWfpDeployedConfig<T extends {
  main_module: string;
  compatibility_date: string;
  assets: { jwt: string; config?: unknown };
  bindings: unknown[];
  tags: string[];
  compatibility_flags?: string[];
  observability?: { enabled: boolean };
}>(metadata: T): WfpDeployedConfig {
  const { jwt: _jwt, ...assetsWithoutJwt } = metadata.assets;
  return {
    ...metadata,
    assets: assetsWithoutJwt,
  } as WfpDeployedConfig;
}
