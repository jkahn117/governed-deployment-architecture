import { env } from "cloudflare:workers";

import {
  DEFAULT_METRICS_HORIZON,
  type MetricsHorizon,
  type MetricsOverviewResult,
  type MetricsOverviewValues,
} from "@/lib/metrics-types";
import { cachedRead, DEFAULT_TTL_SECONDS, tenantScopedKey } from "@/lib/server-cache";

const METRICS_NAMESPACE = "governed-deployment";
const METRICS_SERVICE_NAME = "app-router";
const DEFAULT_METRICS_DATASET = "gda_app_router_metrics";

const HORIZON_CONFIG: Record<MetricsHorizon, { label: string; sql: string }> = {
  "1h": { label: "Last 1h", sql: "INTERVAL '1' HOUR" },
  "24h": { label: "Last 24h", sql: "INTERVAL '1' DAY" },
  "7d": { label: "Last 7d", sql: "INTERVAL '7' DAY" },
  "30d": { label: "Last 30d", sql: "INTERVAL '30' DAY" },
};

type MetricsQueryEnv = Env & {
  CLOUDFLARE_API_TOKEN?: string;
};

type AnalyticsEngineJsonResponse = {
  data?: unknown[];
};

const emptyMetrics: MetricsOverviewValues = {
  pageViews: 0,
  requests: 0,
  errors: 0,
  avgLatencyMs: undefined,
};

// Server-only Analytics Engine read model for the dashboard metrics cards. Reads
// go directly to WAE instead of routing through app-router so the data plane stays
// write-only and the dashboard owns its reporting credentials.
//
// Tenant isolation boundary: WAE rows carry no tenant dimension, so this read can
// only be scoped by an owned app identifier. Callers MUST pass identifiers the
// caller's tenant owns (resolved from the control plane's already tenant-scoped
// app list); the query then filters `blob5 IN (...)`. An empty list returns empty metrics WITHOUT
// querying — there is deliberately no "no filter" fallback, because an unscoped
// query aggregates every tenant's apps together (the cross-tenant leak this guards
// against).
//
// Caching: the WAE query is the dashboard's slowest read, so it is wrapped in the
// best-effort Cache API layer (see server-cache.ts). The key is tenant-scoped (via
// the forwarded `x-gda-tenant-id` header) plus the slug allow-list, horizon, and
// platformWide flag, so tenant-scoped reads stay isolated and the platform-wide
// overview is keyed per-caller (an unauthorized caller's miss hits WAE and is
// denied by the control plane / empty-result, never a cached copy of another
// tenant's data). Only ok:true results are cached; query failures fall through.
export async function getMetricsOverview(
  appMetricKeys: string[],
  horizon: MetricsHorizon = DEFAULT_METRICS_HORIZON,
  options: { platformWide?: boolean } = {},
): Promise<MetricsOverviewResult> {
  const key = await tenantScopedKey(
    "metrics",
    appMetricKeys.join("|"),
    horizon,
    String(options.platformWide === true),
  );
  return cachedRead(
    key,
    DEFAULT_TTL_SECONDS,
    () => readMetricsOverview(appMetricKeys, horizon, options),
    (r) => r.ok,
  );
}

// Uncached WAE read; see getMetricsOverview above for the cached public entry.
async function readMetricsOverview(
  appMetricKeys: string[],
  horizon: MetricsHorizon = DEFAULT_METRICS_HORIZON,
  options: { platformWide?: boolean } = {},
): Promise<MetricsOverviewResult> {
  const horizonConfig = HORIZON_CONFIG[horizon];

  // No owned apps -> nothing this tenant may see. Short-circuit so we never emit
  // an unfiltered query that would read other tenants' rows.
  if (!options.platformWide && appMetricKeys.length === 0) {
    return {
      ok: true,
      values: emptyMetrics,
      windowLabel: horizonConfig.label,
    };
  }

  const metricsEnv = env as MetricsQueryEnv;
  const accountId = metricsEnv.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = metricsEnv.CLOUDFLARE_API_TOKEN;

  if (accountId === undefined || accountId.length === 0) {
    return {
      ok: false,
      reason: "unconfigured",
      message: "Set CLOUDFLARE_ACCOUNT_ID to query app-router metrics.",
    };
  }

  if (apiToken === undefined || apiToken.length === 0) {
    return {
      ok: false,
      reason: "unconfigured",
      message: "Set CLOUDFLARE_API_TOKEN with Account Analytics Read permission.",
    };
  }

  const dataset = resolveMetricsDataset(metricsEnv.APP_ROUTER_METRICS_DATASET);
  const query = buildMetricsOverviewSql({
    dataset,
    appMetricKeys,
    windowSql: horizonConfig.sql,
    platformWide: options.platformWide === true,
  });
  let response: Response;

  try {
    response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "text/plain",
        },
        body: query,
        cache: "no-store",
      },
    );
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Analytics Engine query failed.";
    return { ok: false, reason: "query-failed", message };
  }

  if (!response.ok) {
    const errorText = await response.text();

    if (isMissingDatasetError(errorText, dataset)) {
      return {
        ok: true,
        values: emptyMetrics,
        windowLabel: horizonConfig.label,
      };
    }

    return {
      ok: false,
      reason: "query-failed",
      message: formatAnalyticsEngineError(response.status, errorText),
    };
  }

  let body: AnalyticsEngineJsonResponse;

  try {
    body = (await response.json()) as AnalyticsEngineJsonResponse;
  } catch {
    return {
      ok: false,
      reason: "query-failed",
      message: "Analytics Engine returned an unreadable response.",
    };
  }
  const row = body.data?.[0];

  if (row === undefined) {
    return {
      ok: true,
      values: emptyMetrics,
      windowLabel: horizonConfig.label,
    };
  }

  const values = readMetricsRows(body.data ?? []);

  return {
    ok: true,
    values,
    windowLabel: horizonConfig.label,
  };
}

function resolveMetricsDataset(configuredDataset: string | undefined): string {
  if (configuredDataset === undefined || configuredDataset.length === 0) {
    return DEFAULT_METRICS_DATASET;
  }

  if (!/^[A-Za-z0-9_]+$/.test(configuredDataset)) {
    return DEFAULT_METRICS_DATASET;
  }

  return configuredDataset;
}

// Builds the overview query. Tenant pages are always scoped to a non-empty
// app-identifier allow-list (`blob5 IN (...)`); the platform overview passes
// `platformWide` to intentionally skip that filter for the SHIM(admin-auth)
// prototype page.
function buildMetricsOverviewSql(input: {
  dataset: string;
  appMetricKeys: string[];
  windowSql: string;
  platformWide: boolean;
}): string {
  const appFilter = input.platformWide
    ? ""
    : `AND blob5 IN (${input.appMetricKeys.map(sqlString).join(", ")})`;

  return `
SELECT
  blob3 AS metric_name,
  SUM(_sample_interval * double1) AS metric_value,
  SUM(_sample_interval) AS samples
FROM ${input.dataset}
WHERE timestamp > NOW() - ${input.windowSql}
  AND blob1 = ${sqlString(METRICS_NAMESPACE)}
  AND blob2 = ${sqlString(METRICS_SERVICE_NAME)}
  ${appFilter}
GROUP BY metric_name
FORMAT JSON`;
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function readNumber(row: object, key: string): number | undefined {
  if (!(key in row)) {
    return undefined;
  }

  const value = (row as Record<string, unknown>)[key];

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  return undefined;
}

function readMetricsRows(rows: unknown[]): MetricsOverviewValues {
  let pageViews = 0;
  let requests = 0;
  let errors = 0;
  let latencyValue = 0;
  let latencySamples = 0;

  for (const row of rows) {
    if (typeof row !== "object" || row === null) {
      continue;
    }

    const metricName = readString(row, "metric_name");
    const metricValue = readNumber(row, "metric_value") ?? 0;
    const samples = readNumber(row, "samples") ?? 0;

    if (metricName === "pageViews") {
      pageViews = metricValue;
    } else if (metricName === "requests") {
      requests = metricValue;
    } else if (metricName === "errors") {
      errors = metricValue;
    } else if (metricName === "requestLatency") {
      latencyValue = metricValue;
      latencySamples = samples;
    }
  }

  return {
    pageViews,
    requests,
    errors,
    avgLatencyMs: latencySamples > 0 ? latencyValue / latencySamples : undefined,
  };
}

function readString(row: object, key: string): string | undefined {
  if (!(key in row)) {
    return undefined;
  }

  const value = (row as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function isMissingDatasetError(errorText: string, dataset: string): boolean {
  const lowerErrorText = errorText.toLowerCase();
  const lowerDataset = dataset.toLowerCase();

  return (
    lowerErrorText.includes(lowerDataset) &&
    (lowerErrorText.includes("unknown table") ||
      lowerErrorText.includes("does not exist") ||
      lowerErrorText.includes("doesn't exist"))
  );
}

function formatAnalyticsEngineError(status: number, errorText: string): string {
  const trimmedError = errorText.trim().replaceAll(/\s+/g, " ");

  if (trimmedError.length === 0) {
    return `Analytics Engine query failed with status ${String(status)}.`;
  }

  return `Analytics Engine query failed with status ${String(status)}: ${trimmedError.slice(0, 240)}`;
}
