import type { App, CapabilityGrant, CapabilityKind } from "@gda/contracts";

/**
 * Shared lookup for `App.capabilityGrants` (ADR-0005).
 *
 * Every capability (D1 today, more later) is tracked as a `CapabilityGrant` in
 * a flat array rather than a dedicated per-capability field, so more than one
 * module (the governed SQL query operation, the promotion path, the WFP worker
 * deployer's binding-injection seam) needs to find "the grant for capability X"
 * on an app. Centralized here instead of duplicating the `.find()` call.
 */
export function findCapabilityGrant(
  app: App,
  capability: CapabilityKind,
): CapabilityGrant | undefined {
  return app.capabilityGrants.find((grant) => grant.capability === capability);
}
