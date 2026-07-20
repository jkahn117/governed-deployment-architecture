import { isRecord } from "../util/records.js";

/**
 * Low-level Cloudflare D1 REST query client.
 *
 * Shared by the migration applier (orchestrator) and the governed
 * query_app_database operation (data access). It is the credentialed seam that
 * runs SQL against a platform-provisioned, per-app D1 database via the D1
 * query REST API (POST /accounts/{accountId}/d1/database/{databaseId}/query).
 *
 * The control plane is the only place that holds the account credentials these
 * databases live behind (ADR-0003), so all SQL — schema migrations and tenant
 * data edits alike — flows through here. Side-effect-free at module load.
 *
 * NOTE(live-verify): not yet smoked against a live account, mirroring the D1
 * create call in orchestrator/provisioners/d1.ts.
 */

type Fetcher = typeof fetch;

// One executed statement's result. The D1 query endpoint returns an array of
// these (one per statement when the SQL contains several joined by semicolons).
export type D1StatementResult = {
  results: Array<Record<string, unknown>>;
  success: boolean;
  rowsRead?: number;
  rowsWritten?: number;
};

export type RunD1QueryInput = {
  accountId: string;
  apiToken: string;
  databaseId: string;
  // SQL to execute; may contain multiple statements joined by semicolons, which
  // D1 executes as a batch.
  sql: string;
  // Optional positional bind parameters for `?` placeholders in the SQL.
  params?: string[];
  fetcher?: Fetcher;
};

// Executes SQL against one D1 database and returns the per-statement results.
// Throws with surfaced Cloudflare error detail on a failed API call so callers
// (migration apply, query operation) can fail clearly.
export async function runD1Query(input: RunD1QueryInput): Promise<D1StatementResult[]> {
  const fetcher = input.fetcher ?? fetch;
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${input.accountId}` +
    `/d1/database/${input.databaseId}/query`;
  const response = await fetcher(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      sql: input.sql,
      ...(input.params !== undefined ? { params: input.params } : {}),
    }),
  });
  const body = (await response.json().catch(() => undefined)) as unknown;

  if (!response.ok || !isRecord(body) || body["success"] !== true) {
    throw new Error(`Cloudflare D1 query failed${describeD1Failure(body)}`);
  }

  const result = body["result"];

  if (!Array.isArray(result)) {
    return [];
  }

  // Map the D1 wire shape onto the internal statement-result type.
  return result.map((entry) => {
    const meta = isRecord(entry) && isRecord(entry["meta"]) ? entry["meta"] : undefined;
    const rows = isRecord(entry) && Array.isArray(entry["results"]) ? entry["results"] : [];

    return {
      results: rows.filter(isRecord) as Array<Record<string, unknown>>,
      success: isRecord(entry) && entry["success"] === true,
      ...(meta !== undefined && typeof meta["rows_read"] === "number"
        ? { rowsRead: meta["rows_read"] }
        : {}),
      ...(meta !== undefined && typeof meta["rows_written"] === "number"
        ? { rowsWritten: meta["rows_written"] }
        : {}),
    };
  });
}

// Surfaces Cloudflare API error/message detail without leaking the token, so a
// live query failure identifies the real SQL/permission/quota issue.
function describeD1Failure(body: unknown): string {
  if (!isRecord(body)) {
    return "";
  }

  const detail = [body["errors"], body["messages"]]
    .filter(Array.isArray)
    .flat()
    .map((entry) => {
      if (!isRecord(entry)) {
        return "";
      }

      const code = typeof entry["code"] === "number" ? `${entry["code"]}: ` : "";
      const message = typeof entry["message"] === "string" ? entry["message"] : "";

      return `${code}${message}`.trim();
    })
    .filter((message) => message.length > 0)
    .join(", ");

  return detail.length === 0 ? "" : `: ${detail}`;
}
