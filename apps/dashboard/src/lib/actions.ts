"use server";

import type {
  ArchiveAppResponse,
  ApproveBuildResponse,
  DiffAppSourceResponse,
  GetAppConfigResponse,
  GetAppDeploymentInstructionsResponse,
  GetAppLogsResponse,
  GetPlatformOverviewResponse,
  ListAppPolicyDecisionsResponse,
  ListAppVersionsResponse,
  QueryAppDatabaseResponse,
} from "@gda/contracts";

import {
  approveBuild,
  archiveApp,
  diffAppSource,
  getAppConfig,
  getAppDeploymentInstructions,
  getAppLogs,
  getPlatformOverview,
  listAppPolicyDecisions,
  listAppVersions,
  queryAppDatabase,
  type ControlPlaneResult,
} from "@/lib/control-plane-client";
import { type MetricsHorizon, type MetricsOverviewResult } from "@/lib/metrics-types";

// Server action for initial archive requests and failed-cleanup retries. The
// control plane resolves identity, enforces policy, and owns lifecycle mutation.
export async function archiveAppAction(
  appId: string,
): Promise<ControlPlaneResult<ArchiveAppResponse>> {
  return archiveApp(appId);
}

// Server action through which a verified human approves a
// preview-ready build for deployment. Defined as a "use server" action so the
// interactive (client) build view can invoke it while the control-plane call —
// and the forwarded Access identity — stay server-side. Returns the discriminated
// result so the client can render allow/deny/error without throwing.
export async function approveBuildAction(
  buildAttemptId: string,
): Promise<ControlPlaneResult<ApproveBuildResponse>> {
  return approveBuild(buildAttemptId);
}

// Server action used to refresh deployment status for an app once, on demand.
// AppDetailLive calls this when the build-session WebSocket reports a build has
// settled, so the Deployment card reflects a just-promoted (or failed) deployment
// without polling. Keeps the control-plane call (and forwarded Access identity)
// server-side.
export async function appDeploymentInstructionsAction(
  appId: string,
): Promise<ControlPlaneResult<GetAppDeploymentInstructionsResponse>> {
  return getAppDeploymentInstructions(appId);
}

// Server action backing the app detail SQL console: relays a tenant's SQL to its
// worker-app database through the governed control-plane operation, keeping the
// forwarded Access identity server-side. Returns the discriminated result so the
// client console renders results or the deny/error state without throwing.
export async function queryAppDatabaseAction(
  appId: string,
  sql: string,
): Promise<ControlPlaneResult<QueryAppDatabaseResponse>> {
  return queryAppDatabase(appId, sql);
}

// Server action for the Policy tab: fetches the last 20 policy decisions for an
// app. Keeps the control-plane call and forwarded identity server-side.
export async function listAppPolicyDecisionsAction(
  appId: string,
): Promise<ControlPlaneResult<ListAppPolicyDecisionsResponse>> {
  return listAppPolicyDecisions(appId);
}

// Server action for the Diff tab: re-fetches retained AppVersions (source commits
// + path summaries) on demand. No polling — one-shot refresh only.
export async function listAppVersionsAction(
  appId: string,
): Promise<ControlPlaneResult<ListAppVersionsResponse>> {
  return listAppVersions(appId);
}

// Server action for Diff tab file contents: one-shot base..head source compare.
export async function diffAppSourceAction(
  appId: string,
  baseAppVersionId: string,
  headAppVersionId: string,
): Promise<ControlPlaneResult<DiffAppSourceResponse>> {
  return diffAppSource(appId, baseAppVersionId, headAppVersionId);
}

// Server action backing the metrics horizon selector. The dashboard keeps the
// WAE credentials server-side, so the client only sees the already-scoped result.
// Callers must supply the app identifiers the current tenant owns (the page resolves
// those from the control plane and passes them down) and a valid horizon value.
export async function getMetricsOverviewAction(
  appSlugs: string[],
  horizon: MetricsHorizon,
  platformWide = false,
): Promise<MetricsOverviewResult> {
  const { getMetricsOverview } = await import("@/lib/metrics-client");

  return getMetricsOverview(appSlugs, horizon, { platformWide });
}

export type PlatformOverviewDataResult = {
  metrics: MetricsOverviewResult;
  overview: ControlPlaneResult<GetPlatformOverviewResponse>;
};

// Server action backing the platform overview segmented time-range control. Both
// WAE metrics and control-plane build/user rollups use the same horizon so the
// client can refresh the page sections without doing a full navigation.
// Server action for the app detail Logs panel: fetches recent log entries for one
// app from the gda_app_logs WAE dataset via the control plane. Keeps WAE
// credentials and the control-plane call server-side.
export async function getAppLogsAction(
  appId: string,
): Promise<ControlPlaneResult<GetAppLogsResponse>> {
  return getAppLogs(appId);
}

// Server action for the Config tab: fetches the platform-synthesized wrangler
// config persisted on the latest deployment. Keeps the control-plane call and
// forwarded identity server-side.
export async function getAppConfigAction(
  appId: string,
): Promise<ControlPlaneResult<GetAppConfigResponse>> {
  return getAppConfig(appId);
}

export async function getPlatformOverviewDataAction(
  horizon: MetricsHorizon,
): Promise<PlatformOverviewDataResult> {
  const { getMetricsOverview } = await import("@/lib/metrics-client");
  const [metrics, overview] = await Promise.all([
    getMetricsOverview([], horizon, { platformWide: true }),
    getPlatformOverview(horizon),
  ]);

  return { metrics, overview };
}
