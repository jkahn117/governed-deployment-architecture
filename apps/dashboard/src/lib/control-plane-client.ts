import type { OperationId, OperationRequest, OperationResponse } from "@gda/operations";
import { env } from "cloudflare:workers";
import { headers } from "next/headers";

import { invokeCatalogOperation } from "@/lib/catalog-operation";
import type { DashboardAppSummary } from "@/lib/mock-apps";
import { cachedRead, DEFAULT_TTL_SECONDS, tenantScopedKey } from "@/lib/server-cache";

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

type DashboardOperationResult<Id extends OperationId> = Promise<
  ControlPlaneResult<OperationResponse<Id>>
>;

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
async function callOperation<Id extends OperationId>(
  operationId: Id,
  body: OperationRequest<Id>,
): DashboardOperationResult<Id> {
  try {
    return await invokeCatalogOperation(operationId, body, async (validatedBody) => {
      const forwardedHeaders = await buildForwardedHeaders();
      return env.CONTROL_PLANE.fetch(
        new Request(`https://control-plane/operations/${operationId}`, {
          method: "POST",
          headers: forwardedHeaders,
          body: JSON.stringify(validatedBody),
        }),
      );
    });
  } catch (cause) {
    // Preserve the existing renderable binding failure behavior at status 0.
    const message = cause instanceof Error ? cause.message : "control plane unreachable";
    return { ok: false, status: 0, error: message };
  }
}

// Cached variant of callOperation for read-only operations. The cache key is
// tenant-scoped (via the forwarded `x-gda-tenant-id` header) plus the
// operation id and canonicalized body, so tenant-scoped reads with empty
// bodies (listApps, getTenantQuotaUsage, getTenantAiUsageMetrics) stay
// isolated while app-scoped reads de-duplicate per app. Only successful
// results are cached (ok:true); failures always fall through fresh so a
// transient control-plane error never poisons the cache. When the tenant id
// is unavailable the key is undefined and caching is skipped entirely. Writes
// and tenant-supplied-SQL/query reads keep using callOperation directly.
async function callReadOperation<Id extends OperationId>(
  operationId: Id,
  body: OperationRequest<Id>,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
): DashboardOperationResult<Id> {
  const key = await tenantScopedKey(operationId, JSON.stringify(body));
  return cachedRead(
    key,
    ttlSeconds,
    () => callOperation(operationId, body),
    (result) => result.ok,
  );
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
    status: app.status,
    ...(app.archivedAt === undefined ? {} : { archivedAt: app.archivedAt }),
    ...(app.archiveCleanup === undefined ? {} : { archiveCleanup: app.archiveCleanup }),
  }));
}

// Returns the raw control-plane list result for write orchestration paths that
// need to distinguish an empty tenant from an unreachable/unauthorized API.
export async function listAppsResult(): DashboardOperationResult<"listApps"> {
  return callReadOperation("listApps", {});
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
): DashboardOperationResult<"getAppDeploymentInstructions"> {
  return callReadOperation("getAppDeploymentInstructions", { appId });
}

// Discovers the current build for an app by app id alone (newest running/queued
// build, else newest attempt). This is the build/preview view's bootstrap and
// refresh read: it needs no commit SHA, so the dashboard no longer depends on
// mock source coordinates to find a build.
export async function getCurrentBuildForApp(
  appId: string,
): DashboardOperationResult<"getCurrentBuildForApp"> {
  return callReadOperation("getCurrentBuildForApp", {
    appId,
  });
}

// Cross-tenant platform overview read for the prototype. The control plane marks
// the endpoint with SHIM(admin-auth); dashboard callers only forward identity and
// do not assert an admin role locally.
export async function getPlatformOverview(
  horizon: "1h" | "24h" | "7d" | "30d",
): DashboardOperationResult<"getPlatformOverview"> {
  return callReadOperation("getPlatformOverview", { horizon });
}

// A verified human promotes a preview-ready build to
// deployment. Identity is resolved server-side from the forwarded Access token.
export async function approveBuild(
  buildAttemptId: string,
): DashboardOperationResult<"approveBuild"> {
  return callOperation("approveBuild", { buildAttemptId });
}

// Irreversibly archives a tenant app. Repeating this operation is also the
// control-plane contract for restarting failed cleanup.
export async function archiveApp(appId: string): DashboardOperationResult<"archiveApp"> {
  return callOperation("archiveApp", { appId });
}

// Creates the prototype tenant app. Tenancy is still resolved by the control
// plane; the dashboard only supplies app/template facts.
export async function createDefaultTenantApp(): DashboardOperationResult<"createApp"> {
  return callOperation("createApp", {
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
): DashboardOperationResult<"queryAppDatabase"> {
  return callOperation("queryAppDatabase", { appId, sql });
}

// Reads the last 20 policy decisions for an app, newest-first. Used by the
// dashboard Policy tab to surface governance audit history for reviewers.
export async function listAppPolicyDecisions(
  appId: string,
): DashboardOperationResult<"listAppPolicyDecisions"> {
  return callReadOperation("listAppPolicyDecisions", { appId });
}

// Lists retained AppVersions (source commit history) for the Diff tab. Newest
// first; includes path-level source summaries when the producing build recorded them.
export async function listAppVersions(appId: string): DashboardOperationResult<"listAppVersions"> {
  return callReadOperation("listAppVersions", { appId });
}

// True base..head source file contents for the Diff tab (Pierre renderer).
// Control plane reads Artifacts binding content; the dashboard only receives capped text pairs.
// Intentionally not cached: the payload is large and on-demand (a user picks two
// versions), so caching it would bloat the per-colo cache for little reuse.
export async function diffAppSource(
  appId: string,
  baseAppVersionId: string,
  headAppVersionId: string,
): DashboardOperationResult<"diffAppSource"> {
  return callOperation("diffAppSource", {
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
): DashboardOperationResult<"getTenantAiUsageMetrics"> {
  return callReadOperation("getTenantAiUsageMetrics", { horizon });
}

// Reads current usage vs. limit for each tracked tenant quota dimension.
// Used by the quota footer on all pages; tenant is resolved server-side.
export async function getTenantQuotaUsage(): DashboardOperationResult<"getTenantQuotaUsage"> {
  return callReadOperation("getTenantQuotaUsage", {});
}

// Prepares the app's Artifacts-backed source repository before the first push.
export async function prepareSourceRepository(
  appId: string,
): DashboardOperationResult<"prepareSourceRepository"> {
  return callOperation("prepareSourceRepository", { appId });
}

// Reads recent log entries for one app from the gda_app_logs WAE dataset (written
// by the Tail Worker). Returns newest-first, capped at the control plane's default
// (50). Tenant isolation is enforced server-side; the dashboard forwards identity.
export async function getAppLogs(appId: string): DashboardOperationResult<"getAppLogs"> {
  return callReadOperation("getAppLogs", { appId });
}

// Reads the platform-synthesized wrangler config persisted on the latest
// deployment. Shows what the platform actually deployed on the tenant's behalf
// (bindings, compatibility flags, observability, tags). Used by the dashboard
// Config tab. Tenant isolation enforced server-side; identity is forwarded.
export async function getAppConfig(appId: string): DashboardOperationResult<"getAppConfig"> {
  return callReadOperation("getAppConfig", { appId });
}
