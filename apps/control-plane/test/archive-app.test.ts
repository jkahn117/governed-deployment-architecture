import type { App } from "@gda/contracts";
import { describe, expect, it, vi } from "vitest";

import { archiveApp } from "../src/apps/archive/archive-app.js";
import { compose } from "../src/compose.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

describe("archive app", () => {
  it("persists archival, purges the route, then starts deterministic cleanup", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createApp());
    const calls: string[] = [];

    const result = await archiveApp({
      repository,
      caller: { tenantId: "tenant-1", actorId: "actor-1" },
      request: { appId: "app-1" },
      services: (await compose({
        APP_DIRECTORY: {
          purgeAppRoute: async () => {
            expect((await repository.getApp("app-1"))?.status).toBe("archived");
            calls.push("purge");
          },
        },
        ARCHIVE_APP_WORKFLOW: {
          create: async () => {
            calls.push("create");
            return { id: "archive-app-app-1" };
          },
        },
      }))!,
    });

    expect(result.status).toBe(202);
    expect(calls).toEqual(["purge", "create"]);
    await expect(repository.getApp("app-1")).resolves.toMatchObject({
      status: "archived",
      capabilityGrants: [{ status: "paused", resourceRef: "database-1" }],
    });
  });

  it("performs no mutation or workflow action when the policy write fails", async () => {
    const backingRepository = createInMemoryControlPlaneRepository();
    await backingRepository.saveApp(createApp());
    const create = vi.fn();
    const repository = {
      ...backingRepository,
      savePolicyDecision: vi.fn(async () => {
        throw new Error("audit unavailable");
      }),
    };

    await expect(
      archiveApp({
        repository,
        caller: { tenantId: "tenant-1", actorId: "actor-1" },
        request: { appId: "app-1" },
        services: (await compose({ ARCHIVE_APP_WORKFLOW: { create } }))!,
      }),
    ).rejects.toThrow("audit unavailable");

    await expect(backingRepository.getApp("app-1")).resolves.toMatchObject({ status: "active" });
    expect(create).not.toHaveBeenCalled();
  });

  it("restarts a failed deterministic cleanup and records another policy decision", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(
      createApp({
        status: "archived",
        archivedAt: "2026-07-29T00:00:00.000Z",
        archiveCleanup: {
          status: "failed",
          workflowInstanceId: "archive-app-app-1",
          failedStage: "delete-user-script",
          error: "temporary failure",
          updatedAt: "2026-07-29T00:10:00.000Z",
        },
      }),
    );
    const restart = vi.fn(async () => undefined);

    const result = await archiveApp({
      repository,
      caller: { tenantId: "tenant-1", actorId: "actor-1" },
      request: { appId: "app-1" },
      services: (await compose({
        ARCHIVE_APP_WORKFLOW: {
          get: vi.fn(async () => ({
            status: async () => ({ status: "errored" }),
            restart,
          })),
        },
      }))!,
    });

    expect(result.status).toBe(202);
    expect(restart).toHaveBeenCalledOnce();
    await expect(repository.getApp("app-1")).resolves.toMatchObject({
      archiveCleanup: { status: "pending", workflowInstanceId: "archive-app-app-1" },
    });
    await expect(repository.countPolicyDecisionsForApp("app-1")).resolves.toBe(1);
  });

  it("restarts a terminated cleanup whose persisted state is still running", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(
      createApp({
        status: "archived",
        archivedAt: "2026-07-29T00:00:00.000Z",
        archiveCleanup: {
          status: "running",
          workflowInstanceId: "archive-app-app-1",
          updatedAt: "2026-07-29T00:10:00.000Z",
        },
      }),
    );
    const restart = vi.fn(async () => undefined);

    await archiveApp({
      repository,
      caller: { tenantId: "tenant-1", actorId: "actor-1" },
      request: { appId: "app-1" },
      services: (await compose({
        ARCHIVE_APP_WORKFLOW: {
          get: async () => ({ status: async () => ({ status: "terminated" }), restart }),
        },
      }))!,
    });

    expect(restart).toHaveBeenCalledOnce();
    await expect(repository.getApp("app-1")).resolves.toMatchObject({
      archiveCleanup: { status: "pending" },
    });
  });
});

function createApp(overrides: Partial<App> = {}): App {
  return {
    id: "app-1",
    tenantId: "tenant-1",
    slug: "app-1",
    name: "App 1",
    templateId: "template-1",
    templateVersionId: "template-version-1",
    platformHostname: "app-1.apps.example.com",
    status: "active",
    capabilityGrants: [
      {
        capability: "d1",
        resourceRef: "database-1",
        status: "enabled",
        grantedAt: "2026-07-01T00:00:00.000Z",
      },
    ],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}
