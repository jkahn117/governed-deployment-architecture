import {
  type App,
  type GetTenantAiUsageMetricsRequest,
  type TenantAiUsageHorizon,
  type TenantAiUsageSummary,
  getTenantAiUsageMetricsResponseSchema,
} from "@gda/contracts";

import { badGateway, type JsonResult, serviceUnavailable } from "../api/json.js";
import type { Services } from "../compose.js";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

const METRICS_DATASET = "gda_app_router_metrics";
const METRICS_NAMESPACE = "governed-deployment";
const METRICS_SERVICE_NAME = "ai-gatekeeper";
const DEFAULT_HORIZON: TenantAiUsageHorizon = "24h";
const TOP_MODEL_LIMIT = 5;

const HORIZON_CONFIG: Record<TenantAiUsageHorizon, { label: string; sql: string }> = {
  "1h": { label: "Last 1h", sql: "INTERVAL '1' HOUR" },
  "24h": { label: "Last 24h", sql: "INTERVAL '1' DAY" },
  "7d": { label: "Last 7d", sql: "INTERVAL '7' DAY" },
  "30d": { label: "Last 30d", sql: "INTERVAL '30' DAY" },
};

type WaeJsonResponse = {
  data?: unknown[];
};

type WaeRow = {
  appId?: unknown;
  metricName?: unknown;
  model?: unknown;
  metricValue?: unknown;
  samples?: unknown;
};

type MutableUsageSummary = {
  requests: number;
  denied: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyValue: number;
  latencySamples: number;
};

type MutableModelUsage = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

type OwnedApp = Pick<App, "id" | "slug">;

/**
 * Handler for the dashboard-only tenant AI usage operation.
 *
 * Reads WAE rows emitted by the platform-owned AI gatekeeper. Tenant isolation is
 * enforced before querying by listing apps owned by the caller's tenant and
 * filtering WAE on those app ids; callers never provide their own tenant id.
 */
export async function getTenantAiUsageMetrics(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: GetTenantAiUsageMetricsRequest;
  services: Services;
}): Promise<JsonResult> {
  const horizon = input.request.horizon ?? DEFAULT_HORIZON;
  const horizonConfig = HORIZON_CONFIG[horizon];

  let apps: App[];

  try {
    apps = await input.repository.listAppsForTenant(input.caller.tenantId);
  } catch (error) {
    return serviceUnavailable(`store read failed: ${String(error)}`);
  }

  const ownedApps = apps.map((appRecord) => ({ id: appRecord.id, slug: appRecord.slug }));

  if (ownedApps.length === 0) {
    return okResponse(horizonConfig.label, ownedApps, []);
  }

  const accountApiConfig = input.services.controlPlaneAccountApiConfig;

  if (accountApiConfig === undefined) {
    // WAE credentials are optional in local/test deployments; return the empty
    // reporting state rather than failing the dashboard shell.
    return okResponse(horizonConfig.label, ownedApps, []);
  }

  const sql = buildTenantAiUsageSql(
    ownedApps.map((appRecord) => appRecord.id),
    horizonConfig.sql,
  );
  let response: Response;

  try {
    response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountApiConfig.accountId}/analytics_engine/sql`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${accountApiConfig.apiToken}`,
          "content-type": "text/plain",
        },
        body: sql,
        cache: "no-store",
      },
    );
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "WAE query failed";
    return badGateway(message);
  }

  if (!response.ok) {
    const errorText = await response.text();

    if (isMissingDatasetError(errorText)) {
      return okResponse(horizonConfig.label, ownedApps, []);
    }

    return badGateway(
      `WAE query failed (${String(response.status)}): ${errorText.trim().slice(0, 200)}`,
    );
  }

  let body: WaeJsonResponse;

  try {
    body = (await response.json()) as WaeJsonResponse;
  } catch {
    return badGateway("WAE returned an unreadable response");
  }

  const rows = (body.data ?? []).filter(
    (row): row is WaeRow => typeof row === "object" && row !== null,
  );

  return okResponse(horizonConfig.label, ownedApps, rows);
}

function buildTenantAiUsageSql(appIds: string[], windowSql: string): string {
  return `
SELECT
  blob5 AS appId,
  blob3 AS metricName,
  blob7 AS model,
  SUM(_sample_interval * double1) AS metricValue,
  SUM(_sample_interval) AS samples
FROM ${METRICS_DATASET}
WHERE timestamp > NOW() - ${windowSql}
  AND blob1 = ${sqlString(METRICS_NAMESPACE)}
  AND blob2 = ${sqlString(METRICS_SERVICE_NAME)}
  AND blob5 IN (${appIds.map(sqlString).join(", ")})
GROUP BY appId, metricName, model
FORMAT JSON`;
}

function okResponse(windowLabel: string, ownedApps: OwnedApp[], rows: WaeRow[]): JsonResult {
  const usage = readUsageRows(ownedApps, rows);

  return {
    status: 200,
    body: getTenantAiUsageMetricsResponseSchema.parse({
      windowLabel,
      summary: toUsageSummary(usage.summary),
      apps: ownedApps.map((appRecord) => ({
        appId: appRecord.id,
        slug: appRecord.slug,
        ...toUsageSummary(usage.byApp.get(appRecord.id) ?? createMutableUsageSummary()),
      })),
      models: Array.from(usage.byModel.entries())
        .map(([model, modelUsage]) => ({ model, ...modelUsage }))
        .sort((left, right) => right.requests - left.requests)
        .slice(0, TOP_MODEL_LIMIT),
    }),
  };
}

function readUsageRows(
  ownedApps: OwnedApp[],
  rows: WaeRow[],
): {
  summary: MutableUsageSummary;
  byApp: Map<string, MutableUsageSummary>;
  byModel: Map<string, MutableModelUsage>;
} {
  const ownedAppIds = new Set(ownedApps.map((appRecord) => appRecord.id));
  const summary = createMutableUsageSummary();
  const byApp = new Map<string, MutableUsageSummary>();
  const byModel = new Map<string, MutableModelUsage>();

  for (const row of rows) {
    const appId = readString(row, "appId");
    const metricName = readString(row, "metricName");
    const model = readString(row, "model") ?? "unknown";
    const metricValue = readNumber(row, "metricValue") ?? 0;
    const samples = readNumber(row, "samples") ?? 0;

    if (appId === undefined || metricName === undefined || !ownedAppIds.has(appId)) {
      continue;
    }

    const appSummary = byApp.get(appId) ?? createMutableUsageSummary();
    byApp.set(appId, appSummary);
    applyMetric(summary, metricName, metricValue, samples);
    applyMetric(appSummary, metricName, metricValue, samples);

    applyModelMetric(byModel, model, metricName, metricValue);
  }

  return { summary, byApp, byModel };
}

function applyMetric(
  summary: MutableUsageSummary,
  metricName: string,
  metricValue: number,
  samples: number,
): void {
  if (metricName === "aiRequests") {
    summary.requests += metricValue;
  } else if (metricName === "aiRequestsDenied") {
    summary.denied += metricValue;
  } else if (metricName === "aiErrors") {
    summary.errors += metricValue;
  } else if (metricName === "aiInputTokens") {
    summary.inputTokens += metricValue;
  } else if (metricName === "aiOutputTokens") {
    summary.outputTokens += metricValue;
  } else if (metricName === "aiTotalTokens") {
    summary.totalTokens += metricValue;
  } else if (metricName === "aiRequestLatency") {
    summary.latencyValue += metricValue;
    summary.latencySamples += samples;
  }
}

function applyModelMetric(
  byModel: Map<string, MutableModelUsage>,
  model: string,
  metricName: string,
  metricValue: number,
): void {
  const modelUsage = byModel.get(model) ?? createMutableModelUsage();
  let changed = true;

  if (metricName === "aiRequests") {
    modelUsage.requests += metricValue;
  } else if (metricName === "aiInputTokens") {
    modelUsage.inputTokens += metricValue;
  } else if (metricName === "aiOutputTokens") {
    modelUsage.outputTokens += metricValue;
  } else if (metricName === "aiTotalTokens") {
    modelUsage.totalTokens += metricValue;
  } else {
    changed = false;
  }

  if (changed) {
    byModel.set(model, modelUsage);
  }
}

function createMutableUsageSummary(): MutableUsageSummary {
  return {
    requests: 0,
    denied: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    latencyValue: 0,
    latencySamples: 0,
  };
}

function createMutableModelUsage(): MutableModelUsage {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
}

function toUsageSummary(summary: MutableUsageSummary): TenantAiUsageSummary {
  return {
    requests: summary.requests,
    denied: summary.denied,
    errors: summary.errors,
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    totalTokens: summary.totalTokens,
    ...(summary.latencySamples > 0
      ? { avgLatencyMs: summary.latencyValue / summary.latencySamples }
      : {}),
  };
}

function readString(row: WaeRow, key: keyof WaeRow): string | undefined {
  const value = row[key];

  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(row: WaeRow, key: keyof WaeRow): number | undefined {
  const value = row[key];

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  return undefined;
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function isMissingDatasetError(errorText: string): boolean {
  const lower = errorText.toLowerCase();

  return (
    lower.includes(METRICS_DATASET) &&
    (lower.includes("unknown table") ||
      lower.includes("does not exist") ||
      lower.includes("doesn't exist"))
  );
}
