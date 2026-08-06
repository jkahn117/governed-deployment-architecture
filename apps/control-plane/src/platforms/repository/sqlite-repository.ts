import type {
  App,
  AppVersion,
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
  Deployment,
  PolicyDecision,
} from "@gda/contracts";
import { appSchema } from "@gda/contracts";

import { isRecord } from "../../lib.js";
import {
  selectCurrentBuildAttempt,
  type CanonicalBuildSourceClaim,
  type ControlPlaneRepository,
} from "./repository.js";

/**
 * SQLite-backed adapter for the {@link ControlPlaneRepository} port.
 *
 * This is the durable replacement for the in-memory adapter: it runs against a
 * Durable Object's embedded SQLite store (`ctx.storage.sql`), so records survive
 * isolate eviction and are shared cross-isolate via the single
 * {@link ControlPlaneStoreObject} instance.
 *
 * Storage model (prototype): one typed table per record type. Columns exist for
 * exactly the fields the repository filters, orders, or counts on; the full
 * record is round-tripped through a `data` JSON column so nested value objects
 * (sourceIdentity, artifactIdentity, sourceRepository) keep full fidelity without
 * decomposing every field into its own column. This keeps the queries honest
 * (real typed columns, not a single blob keyed by id) while staying light enough
 * for a prototype.
 */

// Row shape returned for the JSON-backed reads: only the serialized record matters.
type DataRow = { data: string };
// Row shape for COUNT(*) aggregates.
type CountRow = { count: number };

// Parses a stored record column back into its domain type. Records are validated
// by their producing service before they are written, so reads cast rather than
// re-validate (matching the in-memory adapter's behavior).
function parseRecord<T>(data: string): T {
  return JSON.parse(data) as T;
}

// Durable Objects SQLite surfaces UNIQUE failures as Error messages containing
// "UNIQUE constraint failed". Match that shape without depending on error codes.
function isSqliteUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return /unique constraint failed/i.test(error.message);
}

// Normalizes persisted App JSON from pre-ADR-0005 rows. Those rows lacked the
// generalized capabilityGrants array and some worker-app records carried the old
// d1DatabaseId field; normalize at the storage boundary so API contracts stay strict.
export function parseStoredAppRecord(data: string): App {
  const parsed = JSON.parse(data) as unknown;

  if (!isRecord(parsed)) {
    return appSchema.parse(parsed);
  }

  const { d1DatabaseId: legacyD1DatabaseId, ...appCandidate } = parsed;
  const capabilityGrants = Array.isArray(appCandidate["capabilityGrants"])
    ? appCandidate["capabilityGrants"]
    : [];

  return appSchema.parse({
    ...appCandidate,
    capabilityGrants:
      typeof legacyD1DatabaseId === "string" && legacyD1DatabaseId.length > 0
        ? [
            ...capabilityGrants,
            {
              capability: "d1",
              resourceRef: legacyD1DatabaseId,
              status: "enabled",
              grantedAt:
                typeof appCandidate["updatedAt"] === "string"
                  ? appCandidate["updatedAt"]
                  : appCandidate["createdAt"],
            },
          ]
        : capabilityGrants,
  });
}

export type SqliteTransactionSync = <T>(closure: () => T) => T;

export function createSqliteControlPlaneRepository(
  sql: SqlStorage,
  transactionSync: SqliteTransactionSync,
): ControlPlaneRepository {
  // Schema is created idempotently so the DO can construct the repository on
  // every isolate start without a separate migration step (prototype).
  sql.exec(`
    CREATE TABLE IF NOT EXISTS apps (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      artifacts_namespace TEXT,
      repository_name TEXT,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS build_attempts (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      deploy_branch TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      data TEXT NOT NULL
    );
    -- One canonical BuildAttempt per pushed source; concurrent intake loses at insert.
    CREATE UNIQUE INDEX IF NOT EXISTS build_attempts_source_key
      ON build_attempts (app_id, deploy_branch, commit_sha);
    CREATE TABLE IF NOT EXISTS build_sessions (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS build_progress_events (
      id TEXT PRIMARY KEY,
      build_attempt_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_versions (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deployments (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS policy_decisions (
      id TEXT PRIMARY KEY,
      app_id TEXT,
      data TEXT NOT NULL
    );
  `);

  // Returns the COUNT(*) of a single-aggregate query; the cursor always has one row.
  const count = (query: string, ...bindings: unknown[]): number =>
    sql.exec<CountRow>(query, ...bindings).one().count;

  // Returns the first matching record's parsed data, or undefined if none matched.
  const findOne = <T>(query: string, ...bindings: unknown[]): T | undefined => {
    const rows = sql.exec<DataRow>(query, ...bindings).toArray();
    const firstRow = rows[0];
    return firstRow === undefined ? undefined : parseRecord<T>(firstRow.data);
  };

  const findOneApp = (query: string, ...bindings: unknown[]): App | undefined => {
    const rows = sql.exec<DataRow>(query, ...bindings).toArray();
    const firstRow = rows[0];
    return firstRow === undefined ? undefined : parseStoredAppRecord(firstRow.data);
  };

  return {
    async countAppsForTenant(tenantId) {
      return sql
        .exec<DataRow>("SELECT data FROM apps WHERE tenant_id = ?", tenantId)
        .toArray()
        .map((row) => parseStoredAppRecord(row.data))
        .filter((appRecord) => appRecord.status === "active").length;
    },
    async countDeploymentsForTenant(tenantId, since) {
      // The deployments table stores tenantId inside the JSON data column;
      // join via the apps table to stay schema-compatible with the prototype.
      if (since === undefined) {
        return count(
          "SELECT COUNT(*) AS count FROM deployments d JOIN apps a ON a.id = d.app_id WHERE a.tenant_id = ?",
          tenantId,
        );
      }
      // createdAt lives inside the JSON record, so apply the rolling-window filter
      // in JS (same approach as the per-app count) rather than expanding the schema.
      return sql
        .exec<DataRow>(
          "SELECT d.data AS data FROM deployments d JOIN apps a ON a.id = d.app_id WHERE a.tenant_id = ?",
          tenantId,
        )
        .toArray()
        .map((row) => parseRecord<Deployment>(row.data))
        .filter((deployment) => deployment.createdAt >= since).length;
    },
    async listAppsForTenant(tenantId) {
      // Returns all tenant apps ordered by insertion (rowid); the dashboard renders
      // them in creation order, which is stable and requires no extra column.
      return sql
        .exec<DataRow>("SELECT data FROM apps WHERE tenant_id = ? ORDER BY rowid ASC", tenantId)
        .toArray()
        .map((row) => parseStoredAppRecord(row.data));
    },
    async listAllApps() {
      // Platform overview read model: intentionally cross-tenant for the prototype.
      return sql
        .exec<DataRow>("SELECT data FROM apps ORDER BY rowid ASC")
        .toArray()
        .map((row) => parseStoredAppRecord(row.data));
    },
    async countAppVersionsForApp(appId) {
      return count("SELECT COUNT(*) AS count FROM app_versions WHERE app_id = ?", appId);
    },
    async countDeploymentsForApp(appId, since) {
      // Lifetime count when no window is given; the simple COUNT(*) suffices.
      if (since === undefined) {
        return count("SELECT COUNT(*) AS count FROM deployments WHERE app_id = ?", appId);
      }
      // createdAt lives inside the JSON record, so apply the rolling-window filter
      // in JS (same approach as listBuildAttempts) rather than expanding the schema.
      return sql
        .exec<DataRow>("SELECT data FROM deployments WHERE app_id = ?", appId)
        .toArray()
        .map((row) => parseRecord<Deployment>(row.data))
        .filter((deployment) => deployment.createdAt >= since).length;
    },
    async countPolicyDecisionsForApp(appId) {
      return count("SELECT COUNT(*) AS count FROM policy_decisions WHERE app_id = ?", appId);
    },
    async getApp(appId) {
      return findOneApp("SELECT data FROM apps WHERE id = ?", appId);
    },
    async getAppBySlug(slug) {
      // Avoid schema churn for the prototype: slug is inside the stored App JSON.
      return sql
        .exec<DataRow>("SELECT data FROM apps")
        .toArray()
        .map((row) => parseStoredAppRecord(row.data))
        .find((appRecord) => appRecord.slug === slug);
    },
    async getAppBySourceRepository(input) {
      return findOneApp(
        "SELECT data FROM apps WHERE artifacts_namespace = ? AND repository_name = ?",
        input.artifactsNamespace,
        input.repositoryName,
      );
    },
    async saveApp(appRecord) {
      // Upsert: app records are re-saved when source-repository preparation lands.
      sql.exec(
        `INSERT INTO apps (id, tenant_id, artifacts_namespace, repository_name, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           artifacts_namespace = excluded.artifacts_namespace,
           repository_name = excluded.repository_name,
           data = excluded.data`,
        appRecord.id,
        appRecord.tenantId,
        appRecord.sourceRepository?.artifactsNamespace ?? null,
        appRecord.sourceRepository?.repositoryName ?? null,
        JSON.stringify(appRecord),
      );
    },
    async saveAppIfActive(appRecord) {
      if (findOneApp("SELECT data FROM apps WHERE id = ?", appRecord.id)?.status !== "active") {
        return false;
      }
      sql.exec(
        `UPDATE apps SET tenant_id = ?, artifacts_namespace = ?, repository_name = ?, data = ?
         WHERE id = ?`,
        appRecord.tenantId,
        appRecord.sourceRepository?.artifactsNamespace ?? null,
        appRecord.sourceRepository?.repositoryName ?? null,
        JSON.stringify(appRecord),
        appRecord.id,
      );
      return true;
    },
    async getLatestDeploymentForApp(appId) {
      // "Latest" mirrors the in-memory adapter's last-write-wins: the highest
      // implicit rowid for the app is the most recently inserted deployment.
      return findOne<Deployment>(
        "SELECT data FROM deployments WHERE app_id = ? ORDER BY rowid DESC LIMIT 1",
        appId,
      );
    },
    async getLatestSuccessfulDeploymentForApp(appId) {
      return sql
        .exec<DataRow>("SELECT data FROM deployments WHERE app_id = ?", appId)
        .toArray()
        .map((row) => parseRecord<Deployment>(row.data))
        .filter(
          (deployment) => deployment.status === "active" || deployment.status === "rolled-back",
        )
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    },
    async getDeployment(deploymentId) {
      return findOne<Deployment>("SELECT data FROM deployments WHERE id = ?", deploymentId);
    },
    async getBuildAttemptBySource(input) {
      return findOne<BuildAttempt>(
        "SELECT data FROM build_attempts WHERE app_id = ? AND deploy_branch = ? AND commit_sha = ?",
        input.appId,
        input.deployBranch,
        input.commitSha,
      );
    },
    async claimCanonicalBuildSource(input) {
      // Insert-or-recover under UNIQUE(app_id, deploy_branch, commit_sha). A
      // conflict means another native instance already owns the source key.
      try {
        return transactionSync(() => {
          sql.exec(
            `INSERT INTO build_attempts (id, app_id, deploy_branch, commit_sha, data)
             VALUES (?, ?, ?, ?, ?)`,
            input.buildAttempt.id,
            input.buildAttempt.appId,
            input.buildAttempt.sourceIdentity.deployBranch,
            input.buildAttempt.sourceIdentity.commitSha,
            JSON.stringify(input.buildAttempt),
          );
          sql.exec(
            `INSERT INTO build_sessions (id, data) VALUES (?, ?)
             ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
            input.buildSession.id,
            JSON.stringify(input.buildSession),
          );
          for (const buildEvent of input.buildEvents) {
            sql.exec(
              `INSERT INTO build_progress_events (id, build_attempt_id, sequence, data)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 build_attempt_id = excluded.build_attempt_id,
                 sequence = excluded.sequence,
                 data = excluded.data`,
              buildEvent.id,
              buildEvent.buildAttemptId,
              buildEvent.sequence,
              JSON.stringify(buildEvent),
            );
          }

          return {
            role: "winner",
            created: true,
            buildAttempt: input.buildAttempt,
            buildSession: input.buildSession,
            buildEvents: input.buildEvents,
          } satisfies CanonicalBuildSourceClaim;
        });
      } catch (error: unknown) {
        if (!isSqliteUniqueConstraintError(error)) {
          throw error;
        }

        const existing = findOne<BuildAttempt>(
          "SELECT data FROM build_attempts WHERE app_id = ? AND deploy_branch = ? AND commit_sha = ?",
          input.buildAttempt.appId,
          input.buildAttempt.sourceIdentity.deployBranch,
          input.buildAttempt.sourceIdentity.commitSha,
        );
        if (existing === undefined) {
          throw new Error("source claim conflict without a recoverable BuildAttempt");
        }

        const buildSessionId = existing.buildSessionId;
        if (buildSessionId === undefined) {
          throw new Error(
            `canonical build ${existing.id} is missing buildSessionId after source claim`,
          );
        }
        const buildSession = findOne<BuildSession>(
          "SELECT data FROM build_sessions WHERE id = ?",
          buildSessionId,
        );
        if (buildSession === undefined) {
          throw new Error(
            `canonical build session ${buildSessionId} is missing after source claim`,
          );
        }
        const buildEvents = sql
          .exec<DataRow>(
            "SELECT data FROM build_progress_events WHERE build_attempt_id = ? ORDER BY sequence ASC",
            existing.id,
          )
          .toArray()
          .map((row) => parseRecord<BuildProgressEvent>(row.data));
        const sameWinner =
          existing.workflowInstanceId !== undefined &&
          existing.workflowInstanceId === input.buildAttempt.workflowInstanceId;

        return {
          role: sameWinner ? "winner" : "duplicate",
          created: false,
          buildAttempt: existing,
          buildSession,
          buildEvents,
        } satisfies CanonicalBuildSourceClaim;
      }
    },
    async getCurrentBuildForApp(appId) {
      // Read every attempt for the app and pick the current one in JS so ordering
      // uses the durable `createdAt` timestamp inside the JSON record, not rowid.
      const attemptsForApp = sql
        .exec<DataRow>("SELECT data FROM build_attempts WHERE app_id = ?", appId)
        .toArray()
        .map((row) => parseRecord<BuildAttempt>(row.data));
      return selectCurrentBuildAttempt(attemptsForApp);
    },
    async getBuildAttempt(buildAttemptId) {
      return findOne<BuildAttempt>("SELECT data FROM build_attempts WHERE id = ?", buildAttemptId);
    },
    async listBuildAttempts(input) {
      // createdAt lives inside the JSON record, so filter/sort in JS for the
      // prototype instead of expanding the storage schema for one read model.
      return sql
        .exec<DataRow>("SELECT data FROM build_attempts")
        .toArray()
        .map((row) => parseRecord<BuildAttempt>(row.data))
        .filter(
          (buildAttempt) =>
            input.createdAtOrAfter === undefined ||
            buildAttempt.createdAt >= input.createdAtOrAfter,
        )
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    },
    async getBuildSession(buildSessionId) {
      return findOne<BuildSession>("SELECT data FROM build_sessions WHERE id = ?", buildSessionId);
    },
    async listBuildProgressEvents(buildAttemptId) {
      return sql
        .exec<DataRow>(
          "SELECT data FROM build_progress_events WHERE build_attempt_id = ? ORDER BY sequence ASC",
          buildAttemptId,
        )
        .toArray()
        .map((row) => parseRecord<BuildProgressEvent>(row.data));
    },
    async saveBuildAttempt(buildAttempt) {
      // Upsert: a build attempt is re-saved as it transitions queued -> running -> terminal.
      sql.exec(
        `INSERT INTO build_attempts (id, app_id, deploy_branch, commit_sha, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           app_id = excluded.app_id,
           deploy_branch = excluded.deploy_branch,
           commit_sha = excluded.commit_sha,
           data = excluded.data`,
        buildAttempt.id,
        buildAttempt.appId,
        buildAttempt.sourceIdentity.deployBranch,
        buildAttempt.sourceIdentity.commitSha,
        JSON.stringify(buildAttempt),
      );
    },
    async saveBuildSession(buildSession) {
      // Upsert: the session is re-saved as its status moves open -> closed/expired.
      sql.exec(
        `INSERT INTO build_sessions (id, data) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
        buildSession.id,
        JSON.stringify(buildSession),
      );
    },
    async saveBuildProgressEvents(buildEvents) {
      // Events are append-only; the id upsert keeps the write idempotent on retry.
      for (const buildEvent of buildEvents) {
        sql.exec(
          `INSERT INTO build_progress_events (id, build_attempt_id, sequence, data)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             build_attempt_id = excluded.build_attempt_id,
             sequence = excluded.sequence,
             data = excluded.data`,
          buildEvent.id,
          buildEvent.buildAttemptId,
          buildEvent.sequence,
          JSON.stringify(buildEvent),
        );
      }
    },
    async saveAppVersion(appVersion) {
      // App versions are immutable; an upsert is defensive against retried writes.
      sql.exec(
        `INSERT INTO app_versions (id, app_id, data) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET app_id = excluded.app_id, data = excluded.data`,
        appVersion.id,
        appVersion.appId,
        JSON.stringify(appVersion),
      );
    },
    async listAppVersionsForApp(appId, limit) {
      // createdAt lives in the JSON record; filter/order in JS (same pattern as
      // countDeploymentsForApp with a rolling window) rather than schema churn.
      return sql
        .exec<DataRow>("SELECT data FROM app_versions WHERE app_id = ?", appId)
        .toArray()
        .map((row) => parseRecord<AppVersion>(row.data))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .slice(0, limit);
    },
    async getAppVersion(appVersionId) {
      const row = sql
        .exec<DataRow>("SELECT data FROM app_versions WHERE id = ?", appVersionId)
        .toArray()[0];
      return row === undefined ? undefined : parseRecord<AppVersion>(row.data);
    },
    async saveDeployment(deployment) {
      sql.exec(
        `INSERT INTO deployments (id, app_id, data) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET app_id = excluded.app_id, data = excluded.data`,
        deployment.id,
        deployment.appId,
        JSON.stringify(deployment),
      );
    },
    async savePolicyDecision(policyDecision) {
      // Policy decisions are append-only audit records; ids are unique per decision.
      sql.exec(
        `INSERT INTO policy_decisions (id, app_id, data) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET app_id = excluded.app_id, data = excluded.data`,
        policyDecision.id,
        policyDecision.appId ?? null,
        JSON.stringify(policyDecision),
      );
    },
    async getPolicyDecision(policyDecisionId) {
      return findOne<PolicyDecision>(
        "SELECT data FROM policy_decisions WHERE id = ?",
        policyDecisionId,
      );
    },
    async listPolicyDecisionsForApp(appId, limit) {
      // Order by rowid DESC to get insertion order newest-first; cap via LIMIT.
      return sql
        .exec<DataRow>(
          "SELECT data FROM policy_decisions WHERE app_id = ? ORDER BY rowid DESC LIMIT ?",
          appId,
          limit,
        )
        .toArray()
        .map((row) => parseRecord<PolicyDecision>(row.data));
    },
  };
}
