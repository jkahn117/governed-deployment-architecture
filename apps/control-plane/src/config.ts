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

// Assembled WFP deploy configuration: account credentials + dispatch namespace +
// router URL. Built by compose.ts from raw binding reads when WFP_DEPLOY_ENABLED
// is "true" and all required vars are present. Lives here (not in bindings.ts)
// because it is a composed config value, not a raw edge binding read.
export type WfpDeployConfig = {
  accountId: string;
  apiToken: string;
  namespace: string;
  routerBaseUrl: string;
};

// Assembled control-plane account API config: the single account ID + API token
// used for all Cloudflare REST mutations owned by the prototype (WFP publishes,
// D1, Artifacts, Queues, event subscriptions). Built by compose.ts from raw
// binding reads. Lives here (not in bindings.ts) because it is a composed config
// value, not a raw edge binding read.
export type ControlPlaneAccountApiConfig = {
  accountId: string;
  apiToken: string;
};
