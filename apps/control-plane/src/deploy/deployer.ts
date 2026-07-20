import type { ArtifactIdentity, CapabilityGrant } from "@gda/contracts";
import type { OperationDiagnostics } from "../util/diagnostics.js";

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
