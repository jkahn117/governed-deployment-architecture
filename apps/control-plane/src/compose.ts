import type { ArtifactDeployTarget } from "@gda/contracts";
import type { BuildRunner } from "./platforms/build-runner/build-runner.js";
import { createStubBuildRunner } from "./platforms/build-runner/stub-build-runner.js";
import type { ArtifactStore } from "./platforms/artifact-store.js";
import type { Deployer, DeployerForTarget } from "./platforms/deploy/deployer.js";
import { createStubDeployer } from "./platforms/deploy/stub-deployer.js";
import type { ControlPlaneRepository } from "./platforms/repository/repository.js";
import type { AppCapabilities } from "./platforms/app-capabilities.js";
import type { AppRouteCacheInvalidator } from "./builds/types.js";
import type { ArtifactsManager } from "./platforms/artifacts/artifacts-manager.js";
import type { AiGatekeeperBinding } from "./platforms/ai-gateway.js";
import type {
  BuildSessionNamespaceBinding,
  BuildSessionObjectStub,
  CanonicalBuildWorkflowBinding,
  ControlPlanePublicOriginConfig,
  ArchiveAppWorkflowBinding,
  ArtifactsPushQueueBinding,
} from "./bindings.js";
import type { WfpDeployConfig, ControlPlaneAccountApiConfig } from "./config.js";

// Re-export so builds/ code can use the stub type without importing bindings.ts.
export type { BuildSessionObjectStub } from "./bindings.js";

// compose is the single importer of bindings.ts and resolve-* factories.
// Domain code imports Services, never env.
import { resolveControlPlaneRepository } from "./platforms/repository/resolve-repository.js";
import { createArtifactStore } from "./platforms/artifact-store.js";
import { resolveDatabaseProvisioner } from "./platforms/d1-provisioner.js";
import { resolveAiCapabilityProvisioner, getAiGatekeeperBinding } from "./platforms/ai-gateway.js";
import { resolveMigrationApplier } from "./platforms/apply-migrations.js";
import { createAppCapabilities } from "./platforms/app-capabilities.js";
import { resolveArtifactsManager } from "./platforms/artifacts/artifacts-manager.js";
import {
  getBuildSessionNamespace,
  getCanonicalBuildWorkflow,
  getAppDirectoryEntrypoint,
  getControlPlanePublicOriginConfig,
  getArchiveAppWorkflow,
  getArtifactsPushQueue,
  getArtifactsBinding,
  getArtifactsPushQueueName,
  getArtifactArchiveBucket,
  getControlPlaneStoreNamespace,
  getSandboxNamespace,
  getSandboxPreviewHostname,
  readNonEmptyString,
} from "./bindings.js";
import { isRecord } from "./lib.js";

/**
 * All resolved ports the control plane needs, composed once from a Worker env.
 *
 * This is the domain-facing alternative to passing `env` everywhere: handlers
 * and workflow steps receive `Services`, never the raw binding bag. Optional
 * fields are `undefined` when the corresponding binding is absent (dev/test),
 * letting callers degrade gracefully instead of throwing.
 *
 * `buildSession` is intentionally absent — it is payload-keyed (by
 * `buildAttemptId`), not env-global. Use {@link resolveBuildSession} to extract
 * the per-build session from `buildSessionNamespace`.
 *
 * `buildSessionNamespace` carries the env-global DO namespace (not the
 * per-build session). The per-build session is payload-keyed and resolved via
 * {@link resolveBuildSession}; the namespace is env-global so it belongs here.
 *
 * `deployerForTarget` is a resolver, not a resolved deployer: which adapter
 * publishes an artifact depends on the app's template deploy target, which is
 * per-app runtime data unknown at composition time. The resolver closes over
 * the deploy config here so promotion can select a target without `env`.
 *
 * HTTP handler ports (`artifactsManager`, `appRouterBaseUrl`, `dashboardBaseUrl`,
 * `artifactsPushQueue`, `wfpDeployConfig`, `controlPlaneAccountApiConfig`,
 * `archiveAppWorkflow`, `aiGatekeeper`, `mockArtifactsPushEnabled`) are resolved
 * here so operation handlers never import `bindings.ts` directly.
 */
export type Services = {
  repository: ControlPlaneRepository;
  buildRunner: BuildRunner;
  artifactStore: ArtifactStore;
  deployerForTarget: DeployerForTarget;
  appCapabilities: AppCapabilities;
  appRouteCacheInvalidator?: AppRouteCacheInvalidator;
  canonicalBuildWorkflow?: CanonicalBuildWorkflowBinding;
  buildSessionNamespace?: BuildSessionNamespaceBinding;
  controlPlanePublicOrigin?: ControlPlanePublicOriginConfig;
  // HTTP handler ports — resolved once by compose so handlers never import bindings.ts.
  artifactsManager?: ArtifactsManager;
  appRouterBaseUrl: string;
  dashboardBaseUrl: string;
  artifactsPushQueue?: ArtifactsPushQueueBinding;
  wfpDeployConfig?: WfpDeployConfig;
  controlPlaneAccountApiConfig?: ControlPlaneAccountApiConfig;
  archiveAppWorkflow?: ArchiveAppWorkflowBinding;
  aiGatekeeper?: AiGatekeeperBinding;
  // Dev-only flag for the mock Artifacts push shim.
  mockArtifactsPushEnabled: boolean;
};

// --- Private config assembly (moved from bindings.ts) ---
// These functions compose raw binding reads into config values. They live in
// compose.ts (the single composition root) so bindings.ts stays edge-only.

// Placeholder origins used when the live vars are unset (dev/local/tests). They
// keep the `.local` convention used elsewhere (mock-apps, stub deployer) so the
// computed URLs stay valid and recognisably non-production.
const fallbackAppRouterBaseUrl = "https://apps.gda.local";
const fallbackDashboardBaseUrl = "https://dashboard.gda.local";

// Reads the single control-plane account API token used for all Cloudflare REST
// mutations owned by the prototype: WFP publishes, D1, Artifacts, Queues, and
// event subscriptions. The token value must be stored as a Worker secret.
function getControlPlaneAccountApiConfig(env: unknown): ControlPlaneAccountApiConfig | undefined {
  if (!isRecord(env)) {
    return undefined;
  }

  const accountId = readNonEmptyString(env, "CONTROL_PLANE_ACCOUNT_ID");
  const apiToken = readNonEmptyString(env, "CONTROL_PLANE_API_TOKEN");

  if (accountId === undefined || apiToken === undefined) {
    return undefined;
  }

  return { accountId, apiToken };
}

// Reads the explicit live WFP deploy configuration. Account credentials come from
// CONTROL_PLANE_ACCOUNT_ID + CONTROL_PLANE_API_TOKEN; non-secret vars remain
// empty/disabled in committed config until a live account smoke is approved.
function getWfpDeployConfig(env: unknown): WfpDeployConfig | undefined {
  if (!isRecord(env) || env["WFP_DEPLOY_ENABLED"] !== "true") {
    return undefined;
  }

  const accountApiConfig = getControlPlaneAccountApiConfig(env);
  const namespace = readNonEmptyString(env, "WFP_DISPATCH_NAMESPACE");
  const routerBaseUrl = readNonEmptyString(env, "APP_ROUTER_BASE_URL");

  if (
    accountApiConfig === undefined
    || namespace === undefined
    || routerBaseUrl === undefined
  ) {
    return undefined;
  }

  return { ...accountApiConfig, namespace, routerBaseUrl };
}

// Origin the app-router serves deployed apps from. The deployer derives each
// app's public URL as `<slug>.<router-host>`, so the control plane reports the
// same base when telling the caller where the app will go live.
function getAppRouterBaseUrl(env: unknown): string {
  if (!isRecord(env)) {
    return fallbackAppRouterBaseUrl;
  }

  return readNonEmptyString(env, "APP_ROUTER_BASE_URL") ?? fallbackAppRouterBaseUrl;
}

// Browser origin of the governance dashboard. Used to deep-link a caller to the
// per-app approval page (`<base>/apps/<appId>`) so a human can approve a build.
function getDashboardBaseUrl(env: unknown): string {
  if (!isRecord(env)) {
    return fallbackDashboardBaseUrl;
  }

  return readNonEmptyString(env, "DASHBOARD_BASE_URL") ?? fallbackDashboardBaseUrl;
}

/**
 * Composition root: builds the full {@link Services} set from a Worker `env`.
 *
 * Delegates to the existing `resolve-*` factories and `bindings.ts` accessors
 * internally — the new shape exists beside the old, nothing breaks. This is
 * the expand step: domain code can start importing `Services` without any
 * handler signature changing yet.
 *
 * Returns `undefined` when `env` is not a record (null, undefined, primitive) —
 * there is nothing to compose from. All resolvers have stub fallbacks for
 * binding-absent records, so `compose({})` always succeeds with stubs.
 */
export async function compose(env: unknown): Promise<Services | undefined> {
  // No env at all — nothing to compose from. Callers pass {} for stub fallbacks.
  if (!isRecord(env)) {
    return undefined;
  }

  // Config assembly (private to compose.ts — no longer in bindings.ts).
  const wfpDeployConfig = getWfpDeployConfig(env);
  const controlPlaneAccountApiConfig = getControlPlaneAccountApiConfig(env);

  // Raw binding reads — the only bindings.ts calls in the composition root.
  const repository = resolveControlPlaneRepository(getControlPlaneStoreNamespace(env));
  const buildRunner = await resolveBuildRunner(env);
  const artifactStore = createArtifactStore(getArtifactArchiveBucket(env));

  // Capability provisioners and migration applier receive resolved config
  // values (not env) so platform factories have no bindings.ts dependency.
  const databaseProvisioner = resolveDatabaseProvisioner(wfpDeployConfig);
  const aiCapabilityProvisioner = resolveAiCapabilityProvisioner(env);
  const migrationApplier = resolveMigrationApplier(wfpDeployConfig, artifactStore);
  const appCapabilities = createAppCapabilities({
    databaseProvisioner,
    aiCapabilityProvisioner,
    migrationApplier,
  });

  // Deployer depends on deployTarget (app-specific runtime data), so compose
  // hands domain code a resolver instead of a single pre-selected adapter.
  const deployerForTarget: DeployerForTarget = (deployTarget) =>
    resolveDeployer(wfpDeployConfig, artifactStore, deployTarget);

  // Optional bindings — present only in deployed/wrangler-dev environments.
  const appRouteCacheInvalidator = getAppDirectoryEntrypoint(env);
  const canonicalBuildWorkflow = getCanonicalBuildWorkflow(env);
  const buildSessionNamespace = getBuildSessionNamespace(env);
  const controlPlanePublicOrigin = getControlPlanePublicOriginConfig(env);

  // HTTP handler ports — resolved here so operation handlers read from Services,
  // never from bindings.ts.
  const artifactsManager = resolveArtifactsManager(
    getArtifactsBinding(env),
    controlPlaneAccountApiConfig,
    getArtifactsPushQueueName(env),
  );
  const appRouterBaseUrl = getAppRouterBaseUrl(env);
  const dashboardBaseUrl = getDashboardBaseUrl(env);
  const artifactsPushQueue = getArtifactsPushQueue(env);
  const archiveAppWorkflow = getArchiveAppWorkflow(env);
  const aiGatekeeper = getAiGatekeeperBinding(env);
  const mockArtifactsPushEnabled = isRecord(env) && env["ENABLE_MOCK_ARTIFACTS_PUSH"] === "true";

  return {
    repository,
    buildRunner,
    artifactStore,
    deployerForTarget,
    appCapabilities,
    appRouterBaseUrl,
    dashboardBaseUrl,
    mockArtifactsPushEnabled,
    ...(appRouteCacheInvalidator !== undefined ? { appRouteCacheInvalidator } : {}),
    ...(canonicalBuildWorkflow !== undefined ? { canonicalBuildWorkflow } : {}),
    ...(buildSessionNamespace !== undefined ? { buildSessionNamespace } : {}),
    ...(controlPlanePublicOrigin !== undefined ? { controlPlanePublicOrigin } : {}),
    ...(artifactsManager !== undefined ? { artifactsManager } : {}),
    ...(artifactsPushQueue !== undefined ? { artifactsPushQueue } : {}),
    ...(wfpDeployConfig !== undefined ? { wfpDeployConfig } : {}),
    ...(controlPlaneAccountApiConfig !== undefined ? { controlPlaneAccountApiConfig } : {}),
    ...(archiveAppWorkflow !== undefined ? { archiveAppWorkflow } : {}),
    ...(aiGatekeeper !== undefined ? { aiGatekeeper } : {}),
  };
}

/**
 * Selects the build runner for the current environment.
 *
 * When the Sandbox container binding is present (deployed / `wrangler dev` with
 * Docker), the real Cloudflare Sandbox runner runs the build in a container. The
 * Sandbox SDK is imported lazily so Node tests/smoke — which have no Sandbox
 * binding — never load the Workers-only module and instead fall back to the
 * deterministic stub runner.
 *
 * Private to compose.ts; all consumers receive the resolved runner via Services.
 */
async function resolveBuildRunner(env: unknown): Promise<BuildRunner> {
  const sandboxNamespace = getSandboxNamespace(env);

  if (sandboxNamespace !== undefined) {
    const { createSandboxBuildRunner } = await import(
      "./platforms/build-runner/sandbox-build-runner.js"
    );
    // previewHostname may be undefined if SANDBOX_PREVIEW_HOSTNAME is not set;
    // the runner degrades gracefully and skips exposePort in that case.
    const previewHostname = getSandboxPreviewHostname(env);
    return createSandboxBuildRunner(sandboxNamespace, previewHostname);
  }

  // SHIM(build-runner-stub): no Sandbox binding — exercise the flow with a stub.
  return createStubBuildRunner();
}

/**
 * Selects the deployer for the current environment.
 *
 * When the Workers-for-Platforms binding/credentials are present (deployed, with
 * a provisioned dispatch namespace), the real adapter publishes the artifact to
 * the serving runtime. Otherwise — Node tests/smoke and `wrangler dev` without
 * a namespace — it falls back to the deterministic stub deployer.
 *
 * The real adapter is imported lazily only when explicit WFP deploy config is
 * complete. This keeps Node tests/smoke and unconfigured local dev on the stub
 * while allowing approved live environments to publish through WFP.
 */
async function resolveDeployer(
  wfpDeployConfig: WfpDeployConfig | undefined,
  artifactStore: ArtifactStore,
  // Serving target the app's template declares. Selects which live WFP adapter
  // publishes the artifact: assets-only (static-app) vs. module worker + D1
  // (worker-app). Required — a default here previously swallowed the target and
  // published every app, including worker-apps, through the assets-only adapter.
  deployTarget: ArtifactDeployTarget,
): Promise<Deployer> {
  if (wfpDeployConfig !== undefined) {
    // worker-app target: publish a module Worker + assets and bind D1. Selected
    // only with live WFP config; the real publish lives in wfp-worker-deployer.ts.
    if (deployTarget === "wfp-worker") {
      const [{ createWfpWorkerDeployer }, { createCloudflareWfpClient }] = await Promise.all([
        import("./platforms/deploy/wfp-worker-deployer.js"),
        import("./platforms/deploy/wfp-client.js"),
      ]);

      return createWfpWorkerDeployer({
        ...wfpDeployConfig,
        artifactStore,
        wfpClient: createCloudflareWfpClient(wfpDeployConfig),
      });
    }

    const [{ createWfpDeployer }, { createCloudflareWfpClient }] = await Promise.all([
      import("./platforms/deploy/wfp-deployer.js"),
      import("./platforms/deploy/wfp-client.js"),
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

/**
 * Resolves the payload-keyed build session DO from the env-global namespace.
 *
 * `buildSession` is keyed by `buildAttemptId` (per-build), not by env (global),
 * so it stays out of the shared `Services` bag. This helper lives in the compose
 * module so domain code never imports `bindings.ts` directly — the namespace
 * is already on `services`, and this function extracts the per-build stub.
 *
 * Returns `undefined` when the namespace is absent (binding-less dev/test) or
 * when `services` itself is undefined (compose could not resolve).
 */
export function resolveBuildSession(
  services: Services | undefined,
  payload: { buildAttemptId: string },
): BuildSessionObjectStub | undefined {
  if (services === undefined || services.buildSessionNamespace === undefined) {
    return undefined;
  }

  return services.buildSessionNamespace.getByName(payload.buildAttemptId);
}
