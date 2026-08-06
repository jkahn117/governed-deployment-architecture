import { type GetAppLogsRequest, getAppLogsResponseSchema } from "@gda/contracts";

import { badGateway, type JsonResult, notFound, serviceUnavailable } from "../api/json.js";
import type { Services } from "../compose.js";
import type { CallerContext } from "../identity.js";
import { createWfpScriptName } from "../platforms/deploy/identities.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

/**
 * getAppLogs: dashboard-only WAE read for per-app log entries.
 *
 * Queries the `gda_app_logs` Analytics Engine dataset written by the Tail Worker
 * attached to gda-app-router. Returns log entries newest-first, capped at the
 * requested limit (default 50, max 200).
 *
 * Tenant isolation: the caller's app ownership is verified through the repository
 * (the same ownership check used by queryAppDatabase). If the app does not belong
 * to the caller's tenant, the repository returns undefined and we 404.
 *
 * WAE SQL column aliases (match the tail-worker's writeDataPoint order):
 *   blob1 → scriptName, blob2 → message, blob3 → level, blob4 → outcome,
 *   double1 → timestampMs
 *
 * The tail worker only knows the WFP script name, not the durable app id (the
 * script name is a one-way hash of the id). So the join key is the script name:
 * we recompute the deployed user Worker's script name from the app record (the
 * same derivation as the app-directory resolver) and filter blob1 on it.
 */

// Default number of log entries returned when the caller omits `limit`.
const DEFAULT_LOG_LIMIT = 50;

// WAE SQL query. The dataset name must match the tail-worker's binding dataset.
// We filter by blob1 (scriptName) and order newest-first by double1 (timestampMs).
// The LIMIT is injected as a plain integer (no user-controlled string content).
function buildAppLogsSql(scriptName: string, limit: number): string {
  // sqlString escapes single quotes to prevent injection via the scriptName value.
  return `
SELECT
  blob2 AS message,
  blob3 AS level,
  double1 AS timestampMs
FROM gda_app_logs
WHERE blob1 = ${sqlString(scriptName)}
  AND timestamp > NOW() - INTERVAL '7' DAY
ORDER BY timestampMs DESC
LIMIT ${String(limit)}
FORMAT JSON`;
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

type WaeRow = {
  message?: unknown;
  level?: unknown;
  timestampMs?: unknown;
};

type WaeJsonResponse = {
  data?: unknown[];
};

// Converts a WAE row to an AppLogEntry. Missing or invalid fields fall back to
// safe defaults so a malformed WAE response does not break the dashboard render.
function rowToLogEntry(row: WaeRow): { timestamp: string; message: string; level: string } {
  const timestampMs =
    typeof row.timestampMs === "number"
      ? row.timestampMs
      : typeof row.timestampMs === "string"
        ? Number(row.timestampMs)
        : 0;

  const timestamp =
    Number.isFinite(timestampMs) && timestampMs > 0
      ? new Date(timestampMs).toISOString()
      : new Date().toISOString();

  const message = typeof row.message === "string" ? row.message : String(row.message ?? "");
  const level = typeof row.level === "string" && row.level.length > 0 ? row.level : "log";

  return { timestamp, message, level };
}

export async function getAppLogs(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: GetAppLogsRequest;
  services: Services;
}): Promise<JsonResult> {
  const { appId, limit: requestedLimit } = input.request;
  const limit = requestedLimit ?? DEFAULT_LOG_LIMIT;

  // Verify the caller's tenant owns this app (same pattern as listAppPolicyDecisions).
  // A missing app or a tenantId mismatch both read as 404 — never disclose the
  // existence of another tenant's app.
  let appRecord: Awaited<ReturnType<typeof input.repository.getApp>>;

  try {
    appRecord = await input.repository.getApp(appId);
  } catch (error) {
    return serviceUnavailable(`store read failed: ${String(error)}`);
  }

  if (appRecord === undefined || appRecord.tenantId !== input.caller.tenantId) {
    return notFound("app was not found");
  }

  // The tail worker keys logs by WFP script name, so recompute the deployed user
  // Worker's script name from the app record (same derivation as the app-directory
  // resolver). Until the app has been deployed it has no source repository / project
  // name, so there is no script and therefore no logs — return the empty state.
  const appName = appRecord.sourceRepository?.repositoryName ?? appRecord.projectName;

  if (appName === undefined) {
    return { status: 200, body: getAppLogsResponseSchema.parse({ logs: [] }) };
  }

  const scriptName = createWfpScriptName({ appName });

  // Resolve the account API credentials for the WAE SQL endpoint.
  const accountApiConfig = input.services.controlPlaneAccountApiConfig;

  if (accountApiConfig === undefined) {
    // WAE credentials not configured — return empty logs so the dashboard renders
    // the "no logs yet" state instead of an error on unconfigured deployments.
    return {
      status: 200,
      body: getAppLogsResponseSchema.parse({ logs: [] }),
    };
  }

  const { accountId, apiToken } = accountApiConfig;
  const sql = buildAppLogsSql(scriptName, limit);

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

    // A missing dataset just means no logs have been written yet (Tail Worker
    // not deployed or no traffic). Return empty so the dashboard shows the
    // "no logs yet" state rather than surfacing an infrastructure error.
    if (isMissingDatasetError(errorText)) {
      return {
        status: 200,
        body: getAppLogsResponseSchema.parse({ logs: [] }),
      };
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

  return {
    status: 200,
    body: getAppLogsResponseSchema.parse({
      logs: rows.map(rowToLogEntry),
    }),
  };
}

function isMissingDatasetError(errorText: string): boolean {
  const lower = errorText.toLowerCase();

  return (
    lower.includes("gda_app_logs") &&
    (lower.includes("unknown table") ||
      lower.includes("does not exist") ||
      lower.includes("doesn't exist"))
  );
}
