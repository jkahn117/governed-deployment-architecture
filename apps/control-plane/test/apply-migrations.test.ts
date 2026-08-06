import type { ArtifactIdentity } from "@gda/contracts";
import { describe, expect, it } from "vitest";

import {
  createCloudflareD1MigrationApplier,
  extractMigrationsFromArtifact,
} from "../src/platforms/apply-migrations.js";
import type { ArtifactStore } from "../src/platforms/artifact-store.js";
import type { WfpAssetFile } from "../src/platforms/deploy/wfp-deployer.js";

const artifactIdentity: ArtifactIdentity = {
  artifactsNamespace: "gda",
  repositoryName: "tenant-tenant-1-app-app-1",
  ref: "refs/heads/main",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  manifestHash: "manifest-hash-123",
  templateId: "worker-app-starter",
  templateVersionId: "worker-app-starter@0.1.0",
};

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function presentArtifactStore(): ArtifactStore {
  return {
    async put() {},
    async get() {
      // Bytes are ignored because the reader is overridden in these tests.
      return { contentType: "application/gzip", bytes: new Uint8Array() };
    },
  };
}

describe("extractMigrationsFromArtifact", () => {
  it("keeps only migrations/*.sql files, decoded and sorted by name", () => {
    const files: WfpAssetFile[] = [
      { path: "/_worker.js", bytes: encode("export default {};") },
      { path: "/index.html", bytes: encode("<h1>Hi</h1>") },
      { path: "/assets/app.js", bytes: encode("console.log(1);") },
      { path: "/migrations/0002_add.sql", bytes: encode("create table b(y);") },
      { path: "/migrations/0001_init.sql", bytes: encode("create table a(x);") },
      { path: "/migrations/notes.txt", bytes: encode("ignored") },
    ];

    expect(extractMigrationsFromArtifact(files)).toEqual([
      { name: "0001_init.sql", sql: "create table a(x);" },
      { name: "0002_add.sql", sql: "create table b(y);" },
    ]);
  });
});

describe("createCloudflareD1MigrationApplier", () => {
  it("applies only not-yet-applied migrations, in order, and records them", async () => {
    const sentBodies: Array<{ sql: string; params?: string[] }> = [];

    // Fake D1 query endpoint: report 0001 as already applied; succeed otherwise.
    const fetcher = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { sql: string; params?: string[] };
      sentBodies.push(body);
      const isSelect = body.sql.startsWith("SELECT name FROM");
      const result = [
        {
          results: isSelect ? [{ name: "0001_init.sql" }] : [],
          success: true,
          meta: {},
        },
      ];

      return new Response(JSON.stringify({ success: true, result, errors: [], messages: [] }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const applier = createCloudflareD1MigrationApplier({
      accountId: "account-123",
      apiToken: "token-123",
      artifactStore: presentArtifactStore(),
      fetcher,
      readArtifactArchive: async () => [
        { path: "/migrations/0001_init.sql", bytes: encode("create table a(x);") },
        { path: "/migrations/0002_add.sql", bytes: encode("create table b(y);") },
      ],
    });

    await applier.apply({ appId: "app-1", databaseId: "db-uuid-123", artifactIdentity });

    const sqls = sentBodies.map((body) => body.sql);
    // Tracking table ensured, applied set read, then only the new migration runs
    // plus its tracking insert — 0001 is skipped because it is already applied.
    expect(sqls[0]).toContain("CREATE TABLE IF NOT EXISTS _gda_migrations");
    expect(sqls[1]).toContain("SELECT name FROM _gda_migrations");
    expect(sqls[2]).toBe("create table b(y);");
    expect(sqls[3]).toContain("INSERT OR IGNORE INTO _gda_migrations");
    expect(sentBodies[3]?.params?.[0]).toBe("0002_add.sql");
    expect(sentBodies).toHaveLength(4);
    expect(sqls).not.toContain("create table a(x);");
  });

  it("makes no database calls when the artifact carries no migrations", async () => {
    let called = false;
    const fetcher = (async () => {
      called = true;

      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const applier = createCloudflareD1MigrationApplier({
      accountId: "account-123",
      apiToken: "token-123",
      artifactStore: presentArtifactStore(),
      fetcher,
      readArtifactArchive: async () => [
        { path: "/_worker.js", bytes: encode("export default {};") },
        { path: "/index.html", bytes: encode("<h1>Hi</h1>") },
      ],
    });

    await applier.apply({ appId: "app-1", databaseId: "db-uuid-123", artifactIdentity });
    expect(called).toBe(false);
  });

  it("throws a clear error when the artifact archive is missing", async () => {
    const applier = createCloudflareD1MigrationApplier({
      accountId: "account-123",
      apiToken: "token-123",
      artifactStore: {
        async put() {},
        async get() {
          return undefined;
        },
      },
    });

    await expect(
      applier.apply({ appId: "app-1", databaseId: "db-uuid-123", artifactIdentity }),
    ).rejects.toThrow("migration apply: artifact archive not found: manifest-hash-123");
  });
});
