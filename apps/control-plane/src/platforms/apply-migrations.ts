import type { ArtifactIdentity } from "@gda/contracts";

import type { WfpDeployConfig } from "../config.js";
import type { ArtifactArchive, ArtifactStore } from "./artifact-store.js";
import { runD1Query } from "./d1-rest.js";
import { readTarGzipArtifactArchive } from "./deploy/artifact-archive-reader.js";
import type { WfpAssetFile } from "./deploy/wfp-deployer.js";

/**
 * Database migration application seam for worker-app deployments.
 *
 * worker-app templates ship their schema as numbered SQL files under
 * `migrations/`. The build carries those files into the artifact (shape-dist
 * copies them into `dist/migrations/`); the control plane applies them against
 * the app's platform-provisioned D1 database after provisioning and before
 * deploy (ADR-0003). The build cannot apply migrations itself: at build time the
 * database does not exist yet and the sandbox holds no account credentials.
 *
 * This port keeps that side effect behind an interface so the promotion path can
 * run deterministically in tests/smoke/dev (no-op stub) and call the real D1
 * REST API only in approved live environments. Side-effect-free at load.
 */

// One migration file extracted from the artifact: its filename (used as the
// run-once identity) and its SQL contents.
export type MigrationFile = {
  name: string;
  sql: string;
};

export type ApplyMigrationsInput = {
  appId: string;
  // The provisioned D1 database id to migrate.
  databaseId: string;
  // Content address of the built artifact whose `migrations/` files to apply.
  artifactIdentity: ArtifactIdentity;
};

// The promotion path depends on this port, not on any concrete provider.
export interface MigrationApplier {
  apply(input: ApplyMigrationsInput): Promise<void>;
}

// Platform-owned table tracking which migrations have already run against an
// app's database, so re-deploys apply only new ones (additive, run-once).
const MIGRATIONS_TABLE = "_gda_migrations";

// No-op applier for tests and local dev without live WFP config.
function createStubMigrationApplier(): MigrationApplier {
  return {
    async apply(_input: ApplyMigrationsInput): Promise<void> {},
  };
}

export type CloudflareD1MigrationApplierOptions = {
  accountId: string;
  apiToken: string;
  artifactStore: ArtifactStore;
  fetcher?: typeof fetch;
  // Archive expander; overridable in tests so they need not build a real gzip
  // tar. Defaults to the production tar.gz reader.
  readArtifactArchive?: (archive: ArtifactArchive) => Promise<WfpAssetFile[]>;
};

/**
 * Live Cloudflare D1 migration applier.
 *
 * Reads the built artifact's `migrations/*.sql` files, ensures a tracking table
 * exists, and applies each not-yet-applied migration in filename order via the
 * D1 query REST API. Account-mutating, so it is selected only when live WFP
 * config + `CONTROL_PLANE_API_TOKEN` are present (see resolveMigrationApplier).
 *
 * NOTE(d1-migrations-atomicity): the migration SQL and its tracking-table
 * insert are two separate D1 calls. If a migration's SQL succeeds but the
 * tracking insert fails, a later deploy re-runs that migration; for the
 * prototype this is an accepted edge (numbered seed migrations should prefer
 * idempotent inserts). NOTE(live-verify): not yet smoked against a live account.
 */
export function createCloudflareD1MigrationApplier(
  options: CloudflareD1MigrationApplierOptions,
): MigrationApplier {
  const credentials = { accountId: options.accountId, apiToken: options.apiToken };
  const fetcher = options.fetcher;
  const readArchive = options.readArtifactArchive ?? readTarGzipArtifactArchive;

  // Runs one SQL statement against the target database with shared credentials.
  const query = (databaseId: string, sql: string, params?: string[]) =>
    runD1Query({
      ...credentials,
      databaseId,
      sql,
      ...(params !== undefined ? { params } : {}),
      ...(fetcher !== undefined ? { fetcher } : {}),
    });

  return {
    async apply(input: ApplyMigrationsInput): Promise<void> {
      const archive = await options.artifactStore.get({
        appId: input.appId,
        artifactIdentity: input.artifactIdentity,
      });

      if (archive === undefined) {
        throw new Error(
          `migration apply: artifact archive not found: ${input.artifactIdentity.manifestHash}`,
        );
      }

      const files = await readArchive(archive);
      const migrations = extractMigrationsFromArtifact(files);

      // A worker-app with no migration files needs no schema work. The artifact
      // contract requires the init migration, so this is mostly defensive.
      if (migrations.length === 0) {
        return;
      }

      // Ensure the tracking table, then read which migrations already ran.
      await query(
        input.databaseId,
        `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} ` +
          `(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);`,
      );
      const appliedRows = await query(input.databaseId, `SELECT name FROM ${MIGRATIONS_TABLE};`);
      const alreadyApplied = new Set(
        (appliedRows[0]?.results ?? []).map((row) => String(row["name"])),
      );

      // Apply only new migrations, in filename order, recording each as applied.
      for (const migration of migrations) {
        if (alreadyApplied.has(migration.name)) {
          continue;
        }

        await query(input.databaseId, migration.sql);
        await query(
          input.databaseId,
          `INSERT OR IGNORE INTO ${MIGRATIONS_TABLE} (name, applied_at) VALUES (?, ?);`,
          [migration.name, new Date().toISOString()],
        );
      }
    },
  };
}

/** Returns the live D1 migration applier when WFP config is present, no-op stub otherwise. */
export function resolveMigrationApplier(
  wfpDeployConfig: WfpDeployConfig | undefined,
  artifactStore: ArtifactStore,
): MigrationApplier {
  if (wfpDeployConfig !== undefined) {
    return createCloudflareD1MigrationApplier({
      accountId: wfpDeployConfig.accountId,
      apiToken: wfpDeployConfig.apiToken,
      artifactStore,
    });
  }

  return createStubMigrationApplier();
}

/**
 * Extracts and orders the migration files carried in the built artifact.
 *
 * shape-dist copies the template's `migrations/` directory into the artifact's
 * `dist/migrations/`, so the archive entries arrive as `/migrations/<name>.sql`
 * (the tar reader prefixes a leading slash). Returns them sorted by filename so
 * numbered migrations apply in order. The wfp-worker deployer excludes this same
 * subtree from served assets, so the SQL is never publicly exposed.
 */
export function extractMigrationsFromArtifact(files: WfpAssetFile[]): MigrationFile[] {
  const decoder = new TextDecoder();

  return files
    .map((file) => ({ file, name: migrationName(file.path) }))
    .filter((entry): entry is { file: WfpAssetFile; name: string } => entry.name !== undefined)
    .map((entry) => ({ name: entry.name, sql: decoder.decode(entry.file.bytes) }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

// Returns the migration filename for an artifact path under `migrations/`, or
// undefined for any non-migration file. Accepts an optional leading slash.
function migrationName(path: string): string | undefined {
  const match = /^\/?migrations\/([^/]+\.sql)$/.exec(path);

  return match?.[1];
}
