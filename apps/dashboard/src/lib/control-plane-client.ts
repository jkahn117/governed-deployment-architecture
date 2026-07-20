import { env } from "cloudflare:workers";
import { headers } from "next/headers";
import type {
  ApproveBuildResponse,
  CreateAppResponse,
  DiffAppSourceResponse,
  EnqueueMockArtifactsPushResponse,
  GetAppDeploymentInstructionsResponse,
  GetAppLogsResponse,
  GetCurrentBuildForAppResponse,
  GetPlatformOverviewResponse,
  GetTenantAiUsageMetricsResponse,
  GetTenantQuotaUsageResponse,
  ListAppPolicyDecisionsResponse,
  ListAppVersionsResponse,
  ListAppsResponse,
  PrepareSourceRepositoryResponse,
  QueryAppDatabaseResponse,
} from "@gda/contracts";

import type { DashboardAppSummary } from "@/lib/mock-apps";

/**
 * Server-only client for the control-plane HTTP API.
 *
 * Why server-only: it reads the `CONTROL_PLANE` service binding via
 * `cloudflare:workers`, so it must run in the RSC/SSR (workerd) environment, never
 * the browser. The dashboard's whole control-plane surface goes through here,
 * which keeps the API origin and trust material off the client and gives the UI a
 * single typed seam to swap mocks for real endpoints later.
 *
 * Identity is forwarded, never asserted: we copy the inbound request's Access JWT
 * / dev `x-gda-*` headers onto the sub-request, mirroring the control plane's own
 * `extractForwardableAuthHeaders`. The control plane resolves the caller; the
 * dashboard only relays the trust material.
 */

// Identity-bearing headers relayed to the control plane (must match the
// control-plane identity boundary's accepted header names).
const IDENTITY_HEADER_NAMES = [
  "cf-access-jwt-assertion",
  "x-gda-tenant-id",
  "x-gda-actor-id",
  "x-gda-actor-email",
] as const;

// Discriminated result so read-only views can render deny/not-found/error states
// as data instead of throwing. `status` is the control-plane HTTP status.
export type ControlPlaneResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string };

// Prototype default app created by the dashboard bootstrap flow. One app per
// tenant keeps the live demo path explicit until product app creation exists.
export const defaultTenantApp = {
  name: "Customer Demo",
  slug: "customer-demo",
  templateId: "static-app-starter",
  templateVersionId: "static-app-starter@0.1.0",
  commitSha: "1111111111111111111111111111111111111111",
  changedPaths: ["app/page.tsx"],
  sourceRepositorySizeBytes: 1024,
} as const;

// Builds the header set for an internal control-plane call, relaying caller
// identity from the inbound dashboard request.
async function buildForwardedHeaders(): Promise<Headers> {
  const incoming = await headers();
  const forwarded = new Headers({ "content-type": "application/json" });

  for (const name of IDENTITY_HEADER_NAMES) {
    const value = incoming.get(name);
    if (value !== null) {
      forwarded.set(name, value);
    }
  }

  return forwarded;
}

// Invokes a single `/operations/*` endpoint over the service binding. The
// hostname is arbitrary for a Worker-to-Worker binding; routing is path-based.
async function callOperation<T>(
  operation: string,
  body: Record<string, unknown>,
): Promise<ControlPlaneResult<T>> {
  const forwardedHeaders = await buildForwardedHeaders();

  let response: Response;
  try {
    response = await env.CONTROL_PLANE.fetch(
      new Request(`https://control-plane/operations/${operation}`, {
        method: "POST",
        headers: forwardedHeaders,
        body: JSON.stringify(body),
      }),
    );
  } catch (cause) {
    // Binding unavailable (e.g. control plane not running in local dev).
    const message = cause instanceof Error ? cause.message : "control plane unreachable";
    return { ok: false, status: 0, error: message };
  }

  const rawBody = await response.text();
  const parsedBody = parseControlPlaneBody(rawBody);

  if (!response.ok) {
    const error = readControlPlaneError(parsedBody) ?? `control plane returned ${response.status}`;
    return { ok: false, status: response.status, error };
  }

  return { ok: true, status: response.status, data: parsedBody as T };
}

function parseControlPlaneBody(rawBody: string): unknown {
  if (rawBody.length === 0) {
    return undefined;
  }

  try {
    return JSON.parse(rawBody);
  } catch {
    // Some failures (for example, an older bound control-plane Worker without a
    // newly added operation) can return plain text. Treat that as error data so
    // server-rendered dashboard pages display their failure card instead of
    // throwing during render.
    return { error: { message: rawBody } };
  }
}

function readControlPlaneError(parsedBody: unknown): string | undefined {
  if (typeof parsedBody !== "object" || parsedBody === null || !("error" in parsedBody)) {
    return undefined;
  }

  const error = (parsedBody as { error: unknown }).error;

  if (typeof error === "string") {
    return error;
  }

  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message: unknown }).message;
    return typeof message === "string" ? message : undefined;
  }

  return undefined;
}

// Enumerates the tenant's apps via the real control-plane endpoint. The full App
// record is returned; we project it to DashboardAppSummary so callers and views
// are unaffected by the swap from the previous mock.
export async function listApps(): Promise<DashboardAppSummary[]> {
  const result = await listAppsResult();

  if (!result.ok) {
    // On error (e.g. control plane unreachable in dev) return an empty list so
    // the app-list page renders gracefully instead of throwing.
    return [];
  }

  return result.data.apps.map((app) => ({
    id: app.id,
    slug: app.slug,
    name: app.name,
    publicUrl: buildFixedAppUrl(app.slug),
  }));
}

// Returns the raw control-plane list result for write orchestration paths that
// need to distinguish an empty tenant from an unreachable/unauthorized API.
export async function listAppsResult(): Promise<ControlPlaneResult<ListAppsResponse>> {
  return callOperation<ListAppsResponse>("listApps", {});
}

// Builds the fixed public app URL from the app record's slug. The app is served
// subdomain-per-app at `https://<slug>.<router-host>/` (#16; see app-router and
// the WFP deployer), so this is the stable URL created with the app — it is valid
// before any deployment exists and must not be confused with
// `latestDeployment.url`. The router origin comes from APP_ROUTER_BASE_URL
// (mirrors the control plane's var); it falls back to the stub host for local
// dev without config.
export function buildFixedAppUrl(appSlug: string): string {
  const configuredOrigin =
    typeof env.APP_ROUTER_BASE_URL === "string" && env.APP_ROUTER_BASE_URL.length > 0
      ? env.APP_ROUTER_BASE_URL
      : "https://apps.gda.local";
  const url = new URL(configuredOrigin);
  url.hostname = `${appSlug}.${url.hostname}`;
  url.pathname = "/";
  return url.toString();
}

// Reads deployment status + source repository coordinates for one app. Real,
// single-read endpoint that only needs an app id.
export async function getAppDeploymentInstructions(
  appId: string,
): Promise<ControlPlaneResult<GetAppDeploymentInstructionsResponse>> {
  return callOperation<GetAppDeploymentInstructionsResponse>(
    "getAppDeploymentInstructions",
    { appId },
  );
}

// Discovers the current build for an app by app id alone (newest running/queued
// build, else newest attempt). This is the build/preview view's bootstrap and
// refresh read: it needs no commit SHA, so the dashboard no longer depends on
// mock source coordinates to find a build.
export async function getCurrentBuildForApp(
  appId: string,
): Promise<ControlPlaneResult<GetCurrentBuildForAppResponse>> {
  return callOperation<GetCurrentBuildForAppResponse>("getCurrentBuildForApp", {
    appId,
  });
}

// Cross-tenant platform overview read for the prototype. The control plane marks
// the endpoint with SHIM(admin-auth); dashboard callers only forward identity and
// do not assert an admin role locally.
export async function getPlatformOverview(
  horizon: "1h" | "24h" | "7d" | "30d",
): Promise<ControlPlaneResult<GetPlatformOverviewResponse>> {
  return callOperation<GetPlatformOverviewResponse>("getPlatformOverview", { horizon });
}

// The dashboard's ONLY write: a verified human promotes a preview-ready build to
// deployment. Identity is resolved server-side from the forwarded Access token.
export async function approveBuild(
  buildAttemptId: string,
): Promise<ControlPlaneResult<ApproveBuildResponse>> {
  return callOperation<ApproveBuildResponse>("approveBuild", { buildAttemptId });
}

// Creates the prototype tenant app. Tenancy is still resolved by the control
// plane; the dashboard only supplies app/template facts.
export async function createDefaultTenantApp(): Promise<ControlPlaneResult<CreateAppResponse>> {
  return callOperation<CreateAppResponse>("createApp", {
    name: defaultTenantApp.name,
    slug: defaultTenantApp.slug,
    templateId: defaultTenantApp.templateId,
    templateVersionId: defaultTenantApp.templateVersionId,
  });
}

// Governed SQL access to a worker-app's platform-provisioned D1 database. The
// control plane is the only credentialed path to it (ADR-0003), so the dashboard
// SQL console relays SQL through this single operation; identity is forwarded,
// never asserted. Returns the discriminated result so the console can render
// 404/409/503/SQL-error states as data.
export async function queryAppDatabase(
  appId: string,
  sql: string,
): Promise<ControlPlaneResult<QueryAppDatabaseResponse>> {
  return callOperation<QueryAppDatabaseResponse>("queryAppDatabase", { appId, sql });
}

// Reads the last 20 policy decisions for an app, newest-first. Used by the
// dashboard Policy tab to surface governance audit history for reviewers.
export async function listAppPolicyDecisions(
  appId: string,
): Promise<ControlPlaneResult<ListAppPolicyDecisionsResponse>> {
  return callOperation<ListAppPolicyDecisionsResponse>("listAppPolicyDecisions", { appId });
}

// Lists retained AppVersions (source commit history) for the Diff tab. Newest
// first; includes path-level source summaries when the producing build recorded them.
export async function listAppVersions(
  appId: string,
): Promise<ControlPlaneResult<ListAppVersionsResponse>> {
  return callOperation<ListAppVersionsResponse>("listAppVersions", { appId });
}

// True base..head source file contents for the Diff tab (Pierre renderer).
// Control plane reads Artifacts binding content; the dashboard only receives capped text pairs.
export async function diffAppSource(
  appId: string,
  baseAppVersionId: string,
  headAppVersionId: string,
): Promise<ControlPlaneResult<DiffAppSourceResponse>> {
  return callOperation<DiffAppSourceResponse>("diffAppSource", {
    appId,
    baseAppVersionId,
    headAppVersionId,
  });
}

// Reads aggregate AI usage metrics (requests, tokens, latency) for the tenant
// across all apps. The default horizon is "24h"; the footer passes this through
// unchanged so the badge reflects recent activity rather than all-time totals.
export async function getTenantAiUsageMetrics(
  horizon: "1h" | "24h" | "7d" | "30d" = "24h",
): Promise<ControlPlaneResult<GetTenantAiUsageMetricsResponse>> {
  return callOperation<GetTenantAiUsageMetricsResponse>(
    "getTenantAiUsageMetrics",
    { horizon },
  );
}

// Reads current usage vs. limit for each tracked tenant quota dimension.
// Used by the quota footer on all pages; tenant is resolved server-side.
export async function getTenantQuotaUsage(): Promise<
  ControlPlaneResult<GetTenantQuotaUsageResponse>
> {
  return callOperation<GetTenantQuotaUsageResponse>("getTenantQuotaUsage", {});
}

// Prepares the app's Artifacts-backed source repository before the first push.
export async function prepareSourceRepository(
  appId: string,
): Promise<ControlPlaneResult<PrepareSourceRepositoryResponse>> {
  return callOperation<PrepareSourceRepositoryResponse>(
    "prepareSourceRepository",
    { appId },
  );
}

// Reads recent log entries for one app from the gda_app_logs WAE dataset (written
// by the Tail Worker). Returns newest-first, capped at the control plane's default
// (50). Tenant isolation is enforced server-side; the dashboard forwards identity.
export async function getAppLogs(
  appId: string,
): Promise<ControlPlaneResult<GetAppLogsResponse>> {
  return callOperation<GetAppLogsResponse>("getAppLogs", { appId });
}

// Enqueues the first mock Artifacts push used by the live prototype before real
// Artifacts events are wired to the queue.
export async function enqueueDefaultArtifactsPush(
  appId: string,
): Promise<ControlPlaneResult<EnqueueMockArtifactsPushResponse>> {
  return callOperation<EnqueueMockArtifactsPushResponse>(
    "enqueueMockArtifactsPush",
    {
      appId,
      commitSha: defaultTenantApp.commitSha,
      changedPaths: [...defaultTenantApp.changedPaths],
      sourceRepositorySizeBytes: defaultTenantApp.sourceRepositorySizeBytes,
    },
  );
}
