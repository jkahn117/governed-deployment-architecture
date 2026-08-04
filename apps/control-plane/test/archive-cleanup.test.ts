import type { App } from "@gda/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  archiveCleanupStageNames,
  runArchiveCleanupStages,
} from "../src/apps/archive/archive-cleanup.js";
import { cancelNonterminalBuilds } from "../src/apps/archive/archive-cleanup-runtime.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";
import { compose, type Services } from "../src/compose.js";

describe("archive cleanup", () => {
  it("runs stages sequentially and checkpoints completion", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createArchivedApp());
    const calls: string[] = [];

    await runArchiveCleanupStages({
      repository,
      appId: "app-1",
      workflowInstanceId: "archive-app-app-1",
      stages: archiveCleanupStageNames.map((name) => ({
        name,
        run: async () => { calls.push(name); },
      })),
      runStep: async (_name, action) => action(),
      now: () => "2026-07-29T01:00:00.000Z",
    });

    expect(calls).toEqual(archiveCleanupStageNames);
    await expect(repository.getApp("app-1")).resolves.toMatchObject({
      archiveCleanup: {
        status: "complete",
        lastCompletedStage: "delete-artifact-archives",
      },
    });
  });

  it("records the exhausted stage and stops later cleanup", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createArchivedApp());
    const laterStage = vi.fn();

    await expect(runArchiveCleanupStages({
      repository,
      appId: "app-1",
      workflowInstanceId: "archive-app-app-1",
      stages: [
        { name: "purge-route-cache", run: async () => undefined },
        { name: "cancel-builds", run: async () => { throw new Error("terminate failed"); } },
        { name: "delete-push-subscription", run: laterStage },
      ],
      runStep: async (_name, action) => action(),
      now: () => "2026-07-29T01:00:00.000Z",
    })).rejects.toThrow("terminate failed");

    expect(laterStage).not.toHaveBeenCalled();
    await expect(repository.getApp("app-1")).resolves.toMatchObject({
      archiveCleanup: {
        status: "failed",
        lastCompletedStage: "purge-route-cache",
        failedStage: "cancel-builds",
        error: "terminate failed",
      },
    });
  });

  it("terminates nonterminal build workflows and persists canceled terminal state", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveBuildAttempt({
      id: "build-1",
      appId: "app-1",
      tenantId: "tenant-1",
      sourceIdentity: {
        artifactsNamespace: "gda",
        repositoryName: "app-1-repo",
        ref: "refs/heads/main",
        commitSha: "1111111111111111111111111111111111111111",
        deployBranch: "main",
      },
      status: "running",
      workflowInstanceId: "build-workflow-1",
      buildSessionId: "session-1",
      createdAt: "2026-07-29T00:00:00.000Z",
    });
    await repository.saveBuildSession({
      id: "session-1",
      buildAttemptId: "build-1",
      status: "open",
      expiresAt: "2026-07-30T00:00:00.000Z",
    });
    const terminate = vi.fn(async () => undefined);

    // Build a minimal Services with the stubs from compose({}) and override the
    // fields this test exercises (repository + canonical build workflow).
    const baseServices = (await compose({}))!;
    const services: Services = {
      ...baseServices,
      repository,
      canonicalBuildWorkflow: {
        create: vi.fn(async () => ({ id: "test-instance" })),
        get: vi.fn(async () => ({
          sendEvent: vi.fn(async () => {}),
          status: async () => ({ status: "running" }),
          terminate,
        })),
      },
    };

    await cancelNonterminalBuilds({
      services,
      appId: "app-1",
    });

    expect(terminate).toHaveBeenCalledOnce();
    await expect(repository.getBuildAttempt("build-1")).resolves.toMatchObject({
      status: "canceled",
      failureMessage: "app was archived",
    });
    await expect(repository.getBuildSession("session-1")).resolves.toMatchObject({
      status: "closed",
    });
    await expect(repository.listBuildProgressEvents("build-1")).resolves.toEqual([
      expect.objectContaining({ stage: "canceled", message: expect.stringContaining("archived") }),
    ]);
  });
});

function createArchivedApp(): App {
  return {
    id: "app-1",
    tenantId: "tenant-1",
    slug: "app-1",
    name: "App 1",
    templateId: "template-1",
    templateVersionId: "template-version-1",
    platformHostname: "app-1.apps.example.com",
    status: "archived",
    archivedAt: "2026-07-29T00:00:00.000Z",
    archiveCleanup: {
      status: "pending",
      workflowInstanceId: "archive-app-app-1",
      updatedAt: "2026-07-29T00:00:00.000Z",
    },
    capabilityGrants: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
  };
}
