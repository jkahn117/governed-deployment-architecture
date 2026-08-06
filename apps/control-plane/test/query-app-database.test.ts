import type { App } from "@gda/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { queryAppDatabase } from "../src/apps/query-app-database.js";
import { compose } from "../src/compose.js";
import type { CallerContext } from "../src/identity.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

const caller: CallerContext = { tenantId: "tenant-1", actorId: "actor-1" };

// Live WFP env so getWfpDeployConfig resolves (the query path needs credentials).
const liveEnv = {
  WFP_DEPLOY_ENABLED: "true",
  CONTROL_PLANE_ACCOUNT_ID: "account-123",
  CONTROL_PLANE_API_TOKEN: "token-123",
  WFP_DISPATCH_NAMESPACE: "gda-production",
  APP_ROUTER_BASE_URL: "https://router.example",
};

function workerApp(overrides: Partial<App> = {}): App {
  return {
    id: "app-1",
    tenantId: "tenant-1",
    slug: "catalog",
    name: "Catalog",
    projectName: "quiet-river-12345678",
    templateId: "worker-app-starter",
    templateVersionId: "worker-app-starter@0.1.0",
    platformHostname: "catalog.apps.gda.local",
    status: "active",
    capabilityGrants: [
      {
        capability: "d1",
        resourceRef: "db-uuid-123",
        status: "enabled",
        grantedAt: "2026-06-15T00:00:00.000Z",
      },
    ],
    createdAt: "2026-06-15T00:00:00.000Z",
    updatedAt: "2026-06-15T00:00:00.000Z",
    ...overrides,
  };
}

async function withApp(app: App) {
  const repository = createInMemoryControlPlaneRepository();
  await repository.saveApp(app);

  return repository;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("queryAppDatabase", () => {
  it("returns 404 for an app owned by another tenant", async () => {
    const repository = await withApp(workerApp({ tenantId: "tenant-2" }));

    const result = await queryAppDatabase({
      repository,
      caller,
      request: { appId: "app-1", sql: "select 1;" },
      services: (await compose(liveEnv))!,
    });

    expect(result.status).toBe(404);
    await expect(repository.countPolicyDecisionsForApp("app-1")).resolves.toBe(1);
  });

  it("returns 409 when the app has no provisioned database", async () => {
    const repository = await withApp(workerApp({ capabilityGrants: [] }));

    const result = await queryAppDatabase({
      repository,
      caller,
      request: { appId: "app-1", sql: "select 1;" },
      services: (await compose(liveEnv))!,
    });

    expect(result.status).toBe(409);
    await expect(repository.countPolicyDecisionsForApp("app-1")).resolves.toBe(1);
  });

  it("returns 503 when live deployment configuration is absent", async () => {
    const repository = await withApp(workerApp());

    const result = await queryAppDatabase({
      repository,
      caller,
      request: { appId: "app-1", sql: "select 1;" },
      services: (await compose({}))!,
    });

    expect(result.status).toBe(503);
    await expect(repository.countPolicyDecisionsForApp("app-1")).resolves.toBe(1);
  });

  it("proxies SQL to the D1 query API and returns statement results", async () => {
    const repository = await withApp(workerApp());
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: [{ results: [{ id: 1, name: "Mug" }], success: true, meta: { rows_read: 1 } }],
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await queryAppDatabase({
      repository,
      caller,
      request: { appId: "app-1", sql: "select * from products;" },
      services: (await compose(liveEnv))!,
    });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      statements: [{ results: [{ id: 1, name: "Mug" }], success: true, rowsRead: 1 }],
    });
    // The query hit the per-app database id via the D1 query REST endpoint.
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.cloudflare.com/client/v4/accounts/account-123/d1/database/db-uuid-123/query",
      expect.objectContaining({ method: "POST" }),
    );
    await expect(repository.countPolicyDecisionsForApp("app-1")).resolves.toBe(1);
  });

  it("blocks schema-destructive console SQL before D1 execution", async () => {
    const repository = await withApp(workerApp());
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await queryAppDatabase({
      repository,
      caller,
      request: { appId: "app-1", sql: "drop table products;" },
      services: (await compose(liveEnv))!,
    });

    expect(result.status).toBe(403);
    expect(result.body).toEqual({
      error: {
        message:
          "SQL console blocked this statement: DROP statements can remove tables or indexes needed by the app",
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(repository.countPolicyDecisionsForApp("app-1")).resolves.toBe(1);
  });

  it("blocks broad deletes but allows deletes scoped by WHERE", async () => {
    const repository = await withApp(workerApp());
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: [{ results: [], success: true, meta: { rows_written: 1 } }],
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const broadDelete = await queryAppDatabase({
      repository,
      caller,
      request: { appId: "app-1", sql: "delete from products;" },
      services: (await compose(liveEnv))!,
    });

    expect(broadDelete.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();

    const scopedDelete = await queryAppDatabase({
      repository,
      caller,
      request: { appId: "app-1", sql: "delete from products where id = 1;" },
      services: (await compose(liveEnv))!,
    });

    expect(scopedDelete.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    await expect(repository.countPolicyDecisionsForApp("app-1")).resolves.toBe(2);
  });
});
