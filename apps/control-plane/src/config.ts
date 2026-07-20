import { type QuotaDimensions, quotaDimensionsSchema } from "@gda/contracts";

/**
 * Prototype configuration constants for the control plane.
 *
 * These defaults let policy run before a persistence/config layer exists. They
 * live in one module so the Application Manager and Build Orchestrator share the
 * same governed quota numbers instead of redefining them per handler.
 */

// Rolling window (hours) for the per-app deployment quota. The deployment limit
// below is enforced as "at most N deployments within this window" rather than a
// lifetime cap, so an app that hits the ceiling recovers once older deployments
// age out of the window instead of being blocked forever.
export const deploymentQuotaWindowHours = 24;

// Prototype quota defaults let handlers call policy before a persistence layer exists.
export const prototypeQuotaLimits: QuotaDimensions = quotaDimensionsSchema.parse({
  maxAppsPerTenant: 10,
  maxRetainedAppVersionsPerApp: 20,
  maxSourceRepositorySizeBytes: 25_000_000,
  maxBuiltArtifactSizeBytes: 10_000_000,
  maxCanonicalBuildDurationSeconds: 300,
  maxRetainedDeploymentsPerApp: 20,
  maxRetainedAuditEventsPerApp: 100,
});

// Prototype AI request-count limit per app. The AI gatekeeper enforces this as a
// request counter today; a later token-based quota can reuse the same dashboard
// dimension after the gatekeeper starts incrementing by token count instead.
export const defaultAiRequestLimit = 100;
