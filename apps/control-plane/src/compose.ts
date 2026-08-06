import type { CiSandbox } from "@cloudflare/ci/worker";
import type { BuildAttempt, BuildProgressEvent, BuildSession } from "@gda/contracts";
import type { ArtifactDeployTarget } from "@gda/contracts";

import type { AppRouteCacheInvalidator } from "./builds/types.js";
import { createWorkflowManager, type WorkflowManager } from "./builds/workflow-manager.js";
import type { WfpDeployConfig, ControlPlaneAccountApiConfig } from "./config.js";
import { isRecord, readNonEmptyString } from "./lib.js";
import type { AiGatekeeperBinding } from "./platforms/ai-gateway.js";
import { resolveAiCapabilityProvisioner, getAiGatekeeperBinding } from "./platforms/ai-gateway.js";
import type { AppCapabilities } from "./platforms/app-capabilities.js";
import { createAppCapabilities } from "./platforms/app-capabilities.js";
import { resolveMigrationApplier } from "./platforms/apply-migrations.js";
import type { ArtifactStore } from "./platforms/artifact-store.js";
import { createArtifactStore } from "./platforms/artifact-store.js";
import type { ArtifactsManager } from "./platforms/artifacts/artifacts-manager.js";
import { resolveArtifactsManager } from "./platforms/artifacts/artifacts-manager.js";
import { createCiRunnerManager, type CiRunnerManager } from "./platforms/ci/ci-runner-manager.js";
import {
  createStubReviewSandboxManager,
  type ReviewSandboxManager,
} from "./platforms/ci/review-sandbox-manager.js";
import { resolveDatabaseProvisioner } from "./platforms/d1-provisioner.js";
import type { Deployer, DeployerForTarget } from "./platforms/deploy/deployer.js";
import { createStubDeployer } from "./platforms/deploy/stub-deployer.js";
import type { ControlPlaneRepository } from "./platforms/repository/repository.js";
import { createInMemoryControlPlaneRepository } from "./platforms/repository/repository.js";
import {
  resolveControlPlaneRepository,
  type ControlPlaneStoreNamespaceBinding,
} from "./platforms/repository/resolve-repository.js";

// ---------------------------------------------------------------------------
// Narrow binding types
//
// Typed against the generated Env contract — key names are validated at
// compile time. Defined here (the single composition root) so no other module
// needs to import bindings.ts or re-declare these shapes.
// ---------------------------------------------------------------------------

// Per-instance handle returned by the CI_WORKFLOW binding's .get() call.
// Used by WorkflowManager to send the human approval event.
export type CanonicalBuildWorkflowInstanceBinding = {
  sendEvent(event: { type: string; payload?: unknown }): Promise<void>;
  status(): Promise<{ status: string }>;
  terminate(): Promise<void>;
};

// Narrow CI_WORKFLOW port: WorkflowManager owns creation; compose only reads
// get() to build the manager.
export type CanonicalBuildWorkflowBinding = {
  get(instanceId: string): Promise<CanonicalBuildWorkflowInstanceBinding>;
};

// Full generated type for the app cleanup Workflow — no narrowing needed.
export type ArchiveAppWorkflowBinding = Env["ARCHIVE_APP_WORKFLOW"];

// Narrow DO stub for one build session — matches the BuildSessionObject RPC surface.
export type BuildSessionObjectStub = {
  setBuildAttempt(buildAttempt: BuildAttempt): Promise<void>;
  setSession(buildSession: BuildSession): Promise<void>;
  appendEvents(buildEvents: BuildProgressEvent[]): Promise<void>;
  getSnapshot(): Promise<
    | {
        buildAttempt: BuildAttempt | undefined;
        buildSession: BuildSession | undefined;
        buildEvents: BuildProgressEvent[];
      }
    | undefined
  >;
};

// Narrow DO namespace: getByName returns the per-build session stub.
export type BuildSessionNamespaceBinding = {
  getByName(name: string): BuildSessionObjectStub;
};

// Self service binding used by AppDirectoryEntrypoint for route-cache purges.
type AppDirectoryEntrypointBinding = Service & {
  purgeAppRoute(slug: string): Promise<unknown>;
};

// Assembled browser-routable control-plane origin (for Agent WebSocket URLs).
export type ControlPlanePublicOriginConfig = {
  publicOrigin: string;
};

// ---------------------------------------------------------------------------
// Private binding readers
//
// All read through the generated Env key so the compiler validates key names.
// `env` is typed unknown so unit tests can supply partial doubles without
// casting to the full Env shape.
// ---------------------------------------------------------------------------

function readBinding<T>(env: unknown, key: Extract<keyof Env, string>): T | undefined {
  if (!isRecord(env)) return undefined;
  return env[key] as T | undefined;
}

function getCanonicalBuildWorkflow(env: unknown): CanonicalBuildWorkflowBinding | undefined {
  return readBinding<CanonicalBuildWorkflowBinding>(env, "CI_WORKFLOW");
}

function getArchiveAppWorkflow(env: unknown): ArchiveAppWorkflowBinding | undefined {
  return readBinding<ArchiveAppWorkflowBinding>(env, "ARCHIVE_APP_WORKFLOW");
}

function getBuildSessionNamespace(env: unknown): BuildSessionNamespaceBinding | undefined {
  return readBinding<BuildSessionNamespaceBinding>(env, "BUILD_SESSIONS");
}

function getControlPlaneStoreNamespace(
  env: unknown,
): ControlPlaneStoreNamespaceBinding | undefined {
  return readBinding<ControlPlaneStoreNamespaceBinding>(env, "CONTROL_PLANE_STORE");
}

function getCiSandboxNamespace(env: unknown): DurableObjectNamespace<CiSandbox> | undefined {
  return readBinding<DurableObjectNamespace<CiSandbox>>(env, "SANDBOX");
}

function getSandboxPreviewHostname(env: unknown): string | undefined {
  if (!isRecord(env)) return undefined;
  const hostname = env["SANDBOX_PREVIEW_HOSTNAME"];
  if (typeof hostname !== "string" || hostname.trim() === "") return undefined;
  return hostname;
}

function getArtifactsBinding(env: unknown): Artifacts | undefined {
  return readBinding<Artifacts>(env, "ARTIFACTS");
}

function getAppDirectoryEntrypoint(env: unknown): AppDirectoryEntrypointBinding | undefined {
  return readBinding<AppDirectoryEntrypointBinding>(env, "APP_DIRECTORY");
}

function getArtifactArchiveBucket(
  env: unknown,
): Pick<R2Bucket, "delete" | "get" | "list" | "put"> | undefined {
  return readBinding<Pick<R2Bucket, "delete" | "get" | "list" | "put">>(env, "ARTIFACT_ARCHIVES");
}

function getControlPlanePublicOriginConfig(
  env: unknown,
): ControlPlanePublicOriginConfig | undefined {
  if (!isRecord(env)) return undefined;
  const publicOrigin = readNonEmptyString(env, "CONTROL_PLANE_PUBLIC_ORIGIN");
  if (publicOrigin === undefined) return undefined;
  return { publicOrigin };
}

// ---------------------------------------------------------------------------
// Private config assembly
// ---------------------------------------------------------------------------

const fallbackAppRouterBaseUrl = "https://apps.gda.local";
const fallbackDashboardBaseUrl = "https://dashboard.gda.local";

function getControlPlaneAccountApiConfig(env: unknown): ControlPlaneAccountApiConfig | undefined {
  if (!isRecord(env)) return undefined;
  const accountId = readNonEmptyString(env, "CONTROL_PLANE_ACCOUNT_ID");
  const apiToken = readNonEmptyString(env, "CONTROL_PLANE_API_TOKEN");
  if (accountId === undefined || apiToken === undefined) return undefined;
  return { accountId, apiToken };
}

function getWfpDeployConfig(env: unknown): WfpDeployConfig | undefined {
  if (!isRecord(env) || env["WFP_DEPLOY_ENABLED"] !== "true") return undefined;
  const accountApiConfig = getControlPlaneAccountApiConfig(env);
  const namespace = readNonEmptyString(env, "WFP_DISPATCH_NAMESPACE");
  const routerBaseUrl = readNonEmptyString(env, "APP_ROUTER_BASE_URL");
  if (accountApiConfig === undefined || namespace === undefined || routerBaseUrl === undefined) {
    return undefined;
  }
  return { ...accountApiConfig, namespace, routerBaseUrl };
}

function getAppRouterBaseUrl(env: unknown): string {
  if (!isRecord(env)) return fallbackAppRouterBaseUrl;
  return readNonEmptyString(env, "APP_ROUTER_BASE_URL") ?? fallbackAppRouterBaseUrl;
}

function getDashboardBaseUrl(env: unknown): string {
  if (!isRecord(env)) return fallbackDashboardBaseUrl;
  return readNonEmptyString(env, "DASHBOARD_BASE_URL") ?? fallbackDashboardBaseUrl;
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

/**
 * All resolved ports the control plane needs, composed once from a Worker env.
 *
 * Handlers and workflow steps receive `Services`, never the raw binding bag.
 * Optional fields are `undefined` when the corresponding binding is absent
 * (dev/test), letting callers degrade gracefully instead of throwing.
 *
 * `buildSession` is intentionally absent — it is payload-keyed (by
 * `buildAttemptId`), not env-global. Use {@link resolveBuildSession} to extract
 * the per-build session from `buildSessionNamespace`.
 *
 * `deployerForTarget` is a resolver, not a resolved deployer: which adapter
 * publishes an artifact depends on the app's template deploy target, which is
 * per-app runtime data unknown at composition time.
 */
export type Services = {
  repository: ControlPlaneRepository;
  artifactStore: ArtifactStore;
  deployerForTarget: DeployerForTarget;
  appCapabilities: AppCapabilities;
  appRouteCacheInvalidator?: AppRouteCacheInvalidator;
  /** Manager facade for approval, termination, and status (ADR-0009). */
  workflowManager?: WorkflowManager;
  /**
   * CI runner command facade. Always present as a pure command builder;
   * domain code must not import `@cloudflare/ci` directly.
   */
  ciRunnerManager: CiRunnerManager;
  /**
   * Review sandbox lifecycle. Operational handle naming and idempotent
   * destroy; durable artifact custody stays on artifactStore only.
   */
  reviewSandboxManager: ReviewSandboxManager;
  buildSessionNamespace?: BuildSessionNamespaceBinding;
  controlPlanePublicOrigin?: ControlPlanePublicOriginConfig;
  artifactsManager?: ArtifactsManager;
  appRouterBaseUrl: string;
  dashboardBaseUrl: string;
  wfpDeployConfig?: WfpDeployConfig;
  controlPlaneAccountApiConfig?: ControlPlaneAccountApiConfig;
  archiveAppWorkflow?: ArchiveAppWorkflowBinding;
  aiGatekeeper?: AiGatekeeperBinding;
};

/**
 * Composition root: builds the full {@link Services} set from a Worker `env`.
 *
 * Returns `undefined` when `env` is not a record (null, undefined, primitive).
 * Resolvers have stub fallbacks for binding-absent records, so `compose({})`
 * always succeeds with stubs.
 */
export async function compose(env: unknown): Promise<Services | undefined> {
  if (!isRecord(env)) return undefined;

  const wfpDeployConfig = getWfpDeployConfig(env);
  const controlPlaneAccountApiConfig = getControlPlaneAccountApiConfig(env);

  const storeNamespace = getControlPlaneStoreNamespace(env);
  const repository =
    storeNamespace !== undefined
      ? resolveControlPlaneRepository(storeNamespace)
      : createInMemoryControlPlaneRepository();
  const artifactStore = createArtifactStore(getArtifactArchiveBucket(env));

  const databaseProvisioner = resolveDatabaseProvisioner(wfpDeployConfig);
  const aiCapabilityProvisioner = resolveAiCapabilityProvisioner(env);
  const migrationApplier = resolveMigrationApplier(wfpDeployConfig, artifactStore);
  const appCapabilities = createAppCapabilities({
    databaseProvisioner,
    aiCapabilityProvisioner,
    migrationApplier,
  });

  const deployerForTarget: DeployerForTarget = (deployTarget) =>
    resolveDeployer(wfpDeployConfig, artifactStore, deployTarget);

  const appRouteCacheInvalidator = getAppDirectoryEntrypoint(env);
  const canonicalBuildWorkflow = getCanonicalBuildWorkflow(env);
  const workflowManager =
    canonicalBuildWorkflow === undefined
      ? undefined
      : createWorkflowManager(canonicalBuildWorkflow);
  const ciRunnerManager = createCiRunnerManager();
  const reviewSandboxManager = await resolveReviewSandboxManager(env);
  const buildSessionNamespace = getBuildSessionNamespace(env);
  const controlPlanePublicOrigin = getControlPlanePublicOriginConfig(env);

  const artifactsManager = resolveArtifactsManager(getArtifactsBinding(env));
  const appRouterBaseUrl = getAppRouterBaseUrl(env);
  const dashboardBaseUrl = getDashboardBaseUrl(env);
  const archiveAppWorkflow = getArchiveAppWorkflow(env);
  const aiGatekeeper = getAiGatekeeperBinding(env);

  return {
    repository,
    artifactStore,
    deployerForTarget,
    appCapabilities,
    appRouterBaseUrl,
    dashboardBaseUrl,
    ...(appRouteCacheInvalidator !== undefined ? { appRouteCacheInvalidator } : {}),
    ...(workflowManager !== undefined ? { workflowManager } : {}),
    ciRunnerManager,
    reviewSandboxManager,
    ...(buildSessionNamespace !== undefined ? { buildSessionNamespace } : {}),
    ...(controlPlanePublicOrigin !== undefined ? { controlPlanePublicOrigin } : {}),
    ...(artifactsManager !== undefined ? { artifactsManager } : {}),
    ...(wfpDeployConfig !== undefined ? { wfpDeployConfig } : {}),
    ...(controlPlaneAccountApiConfig !== undefined ? { controlPlaneAccountApiConfig } : {}),
    ...(archiveAppWorkflow !== undefined ? { archiveAppWorkflow } : {}),
    ...(aiGatekeeper !== undefined ? { aiGatekeeper } : {}),
  };
}

/** Resolves only the retained-review Sandbox adapter; CI owns stage runners. */
async function resolveReviewSandboxManager(env: unknown): Promise<ReviewSandboxManager> {
  const sandboxNamespace = getCiSandboxNamespace(env);
  if (sandboxNamespace === undefined) {
    return createStubReviewSandboxManager();
  }
  const { createSandboxReviewSandboxManager } =
    await import("./platforms/ci/sandbox-review-sandbox-manager.js");
  const previewHostname = getSandboxPreviewHostname(env);
  return createSandboxReviewSandboxManager({
    sandboxNamespace,
    ...(previewHostname !== undefined ? { previewHostname } : {}),
  });
}

/**
 * Preserves Sandbox preview routing while adapting the official SANDBOX name to
 * the raw SDK's fixed `Sandbox` proxy input. Binding access stays in compose.
 */
export async function proxySandboxRequest(
  request: Request,
  env: unknown,
): Promise<Response | null> {
  const sandboxNamespace = getCiSandboxNamespace(env);
  if (sandboxNamespace === undefined) return null;
  const { proxyToSandbox } = await import("@cloudflare/sandbox");
  return proxyToSandbox(request, { Sandbox: sandboxNamespace });
}

/**
 * Selects the deployer for the current environment.
 *
 * Real WFP adapters are imported lazily only when explicit WFP deploy config is
 * complete. This keeps Node tests and unconfigured local dev on the stub while
 * allowing approved live environments to publish through WFP.
 */
async function resolveDeployer(
  wfpDeployConfig: WfpDeployConfig | undefined,
  artifactStore: ArtifactStore,
  deployTarget: ArtifactDeployTarget,
): Promise<Deployer> {
  if (wfpDeployConfig !== undefined) {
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

  // Stub deployer for tests and local dev without WFP credentials.
  return createStubDeployer(artifactStore);
}

/**
 * Resolves the payload-keyed build session DO from the env-global namespace.
 *
 * `buildSession` is keyed by `buildAttemptId` (per-build), not env-global,
 * so it stays out of the shared `Services` bag. This helper lives here so
 * domain code never accesses the namespace binding directly.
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
