import type {
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
  MockArtifactsPushEvent,
} from "@gda/contracts";
import type { CanonicalBuildWorkflowPayload } from "@gda/build-lifecycle";
// Type-only import: erased at runtime, so this file is safe to load in Node tests.
import type { Sandbox } from "@cloudflare/sandbox";
import type { ControlPlaneRepository } from "./persistence/repository.js";
import { isRecord } from "./util/records.js";

/**
 * Cloudflare binding accessors for the control-plane prototype.
 *
 * Handlers and services read bindings off an `unknown` Hono env so unit tests
 * can supply small doubles without coupling to Workers runtime internals. Each
 * accessor returns `undefined` when the binding is missing, letting callers
 * degrade to a 503 instead of throwing.
 */

// Per-instance handle returned by CanonicalBuildWorkflowBinding.get().
// Used by the approve-build endpoint to send the human approval event.
export type CanonicalBuildWorkflowInstanceBinding = {
  sendEvent(event: { type: string; payload?: unknown }): Promise<void>;
  status(): Promise<{ status: string }>;
};

export type CanonicalBuildWorkflowBinding = {
  create(options: {
    id: string;
    params: CanonicalBuildWorkflowPayload;
  }): Promise<{ id: string }>;
  // Returns a handle to a running (or waiting) Workflow instance by its id.
  // Used to send events (e.g., human approval) to a paused waitForEvent step.
  get(instanceId: string): Promise<CanonicalBuildWorkflowInstanceBinding>;
};

export type BuildSessionObjectStub = {
  setBuildAttempt(buildAttempt: BuildAttempt): Promise<void>;
  setSession(buildSession: BuildSession): Promise<void>;
  appendEvents(buildEvents: BuildProgressEvent[]): Promise<void>;
  getSnapshot(): Promise<{
    buildAttempt: BuildAttempt | undefined;
    buildSession: BuildSession | undefined;
    buildEvents: BuildProgressEvent[];
  }>;
};

export type BuildSessionNamespaceBinding = {
  getByName(name: string): BuildSessionObjectStub;
};

export type ArtifactsPushQueueBinding = {
  send(message: MockArtifactsPushEvent): Promise<void>;
};

export type AppDirectoryEntrypointBinding = Service & {
  purgeAppRoute(slug: string): Promise<unknown>;
};

// R2 bucket binding for built artifact archives, optional until wrangler config
// explicitly provisions it for the prototype environment.
export type ArtifactArchiveBucketBinding = Pick<R2Bucket, "get" | "put">;

export type WfpDeployConfig = {
  accountId: string;
  apiToken: string;
  namespace: string;
  routerBaseUrl: string;
};

export type ControlPlaneAccountApiConfig = {
  accountId: string;
  apiToken: string;
};

export type ControlPlanePublicOriginConfig = {
  publicOrigin: string;
};

// The shared-store Durable Object stub mirrors the repository port: each RPC
// method matches a ControlPlaneRepository method (all already async/serializable).
export type ControlPlaneStoreStub = ControlPlaneRepository;

export type ControlPlaneStoreNamespaceBinding = {
  getByName(name: string): ControlPlaneStoreStub;
};

// Reads a named Cloudflare binding off the Worker env by key.
//
// `env` is typed `unknown` so unit tests can supply small partial doubles, but
// the binding is read through the generated `Env` contract (the key must be a
// real binding name) rather than by duck-typing the handle. Binding handles are
// frequently callable RPC stubs, so a `typeof handle.method === "function"` /
// `isRecord` guard silently rejects a valid stub (see AGENTS.md and the Artifacts
// repo-token false-negative). Returns `undefined` when `env` is not an object or
// the binding is absent (dev/local/test), letting callers degrade gracefully.
function readBinding<T>(env: unknown, key: keyof Env): T | undefined {
  if (!isRecord(env)) {
    return undefined;
  }

  return env[key] as T | undefined;
}

// Reads the Workflow binding from the Worker env so tests can provide small doubles.
export function getCanonicalBuildWorkflow(
  env: unknown,
): CanonicalBuildWorkflowBinding | undefined {
  return readBinding<CanonicalBuildWorkflowBinding>(env, "CANONICAL_BUILD_WORKFLOW");
}

// Reads the build-session Durable Object namespace from the Worker env.
export function getBuildSessionNamespace(
  env: unknown,
): BuildSessionNamespaceBinding | undefined {
  return readBinding<BuildSessionNamespaceBinding>(env, "BUILD_SESSIONS");
}

// Reads the shared control-plane store Durable Object namespace, the single
// cross-isolate persistence boundary shared by the fetch handler and the Workflow.
export function getControlPlaneStoreNamespace(
  env: unknown,
): ControlPlaneStoreNamespaceBinding | undefined {
  return readBinding<ControlPlaneStoreNamespaceBinding>(env, "CONTROL_PLANE_STORE");
}

// Reads the Sandbox container-backed Durable Object namespace (the build runner
// execution environment) without coupling Node tests to the Workers SDK.
export function getSandboxNamespace(
  env: unknown,
): DurableObjectNamespace<Sandbox> | undefined {
  return readBinding<DurableObjectNamespace<Sandbox>>(env, "Sandbox");
}

// Reads the optional preview hostname var used by the Sandbox runner to expose
// port URLs. Empty string is treated as absent (not configured).
export function getSandboxPreviewHostname(env: unknown): string | undefined {
  if (!isRecord(env)) {
    return undefined;
  }

  const hostname = env["SANDBOX_PREVIEW_HOSTNAME"];

  if (typeof hostname !== "string" || hostname.trim() === "") {
    return undefined;
  }

  return hostname;
}

// Reads the queue producer binding used by the mock Artifacts push shim.
export function getArtifactsPushQueue(env: unknown): ArtifactsPushQueueBinding | undefined {
  return readBinding<ArtifactsPushQueueBinding>(env, "ARTIFACTS_PUSH_QUEUE");
}

// Reads the self service binding to AppDirectoryEntrypoint. Route cache purges
// must execute in that named entrypoint because Workers Cache is scoped there.
export function getAppDirectoryEntrypoint(
  env: unknown,
): AppDirectoryEntrypointBinding | undefined {
  return readBinding<AppDirectoryEntrypointBinding>(env, "APP_DIRECTORY");
}

// Reads the optional R2 bucket used by the ArtifactStore port.
export function getArtifactArchiveBucket(env: unknown): ArtifactArchiveBucketBinding | undefined {
  return readBinding<ArtifactArchiveBucketBinding>(env, "ARTIFACT_ARCHIVES");
}

// Reads the single control-plane account API token used for all Cloudflare REST
// mutations owned by the prototype: WFP publishes, D1, Artifacts, Queues, and
// event subscriptions. The token value must be stored as a Worker secret.
export function getControlPlaneAccountApiConfig(
  env: unknown,
): ControlPlaneAccountApiConfig | undefined {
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
export function getWfpDeployConfig(env: unknown): WfpDeployConfig | undefined {
  if (!isRecord(env) || env["WFP_DEPLOY_ENABLED"] !== "true") {
    return undefined;
  }

  const accountApiConfig = getControlPlaneAccountApiConfig(env);
  const namespace = readNonEmptyString(env, "WFP_DISPATCH_NAMESPACE");
  const routerBaseUrl = readNonEmptyString(env, "APP_ROUTER_BASE_URL");

  if (
    accountApiConfig === undefined ||
    namespace === undefined ||
    routerBaseUrl === undefined
  ) {
    return undefined;
  }

  return { ...accountApiConfig, namespace, routerBaseUrl };
}

// Reads the optional browser-routable control-plane origin used for Agent URLs.
// Empty by default because the dashboard currently uses a service binding for
// server reads and should not open browser WebSockets to a placeholder host.
export function getControlPlanePublicOriginConfig(
  env: unknown,
): ControlPlanePublicOriginConfig | undefined {
  if (!isRecord(env)) {
    return undefined;
  }

  const publicOrigin = readNonEmptyString(env, "CONTROL_PLANE_PUBLIC_ORIGIN");

  if (publicOrigin === undefined) {
    return undefined;
  }

  return { publicOrigin };
}

// Placeholder origins used when the live vars are unset (dev/local/tests). They
// keep the `.local` convention used elsewhere (mock-apps, stub deployer) so the
// computed URLs stay valid and recognisably non-production.
const fallbackAppRouterBaseUrl = "https://apps.gda.local";
const fallbackDashboardBaseUrl = "https://dashboard.gda.local";

// Origin the app-router serves deployed apps from. The deployer derives each
// app's public URL as `<slug>.<router-host>`, so the control plane reports the
// same base when telling the caller where the app will go live.
export function getAppRouterBaseUrl(env: unknown): string {
  if (!isRecord(env)) {
    return fallbackAppRouterBaseUrl;
  }

  return readNonEmptyString(env, "APP_ROUTER_BASE_URL") ?? fallbackAppRouterBaseUrl;
}

// Browser origin of the governance dashboard. Used to deep-link a caller to the
// per-app approval page (`<base>/apps/<appId>`) so a human can approve a build.
export function getDashboardBaseUrl(env: unknown): string {
  if (!isRecord(env)) {
    return fallbackDashboardBaseUrl;
  }

  return readNonEmptyString(env, "DASHBOARD_BASE_URL") ?? fallbackDashboardBaseUrl;
}

function readNonEmptyString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];

  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }

  return value;
}
