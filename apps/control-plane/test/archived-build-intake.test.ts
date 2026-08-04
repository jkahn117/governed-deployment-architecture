import type { App } from "@gda/contracts";
import { describe, expect, it, vi } from "vitest";
import { compose } from "../src/compose.js";
import { handleArtifactsPushQueueBatch } from "../src/builds/artifacts-push-queue.js";
import { enqueueMockArtifactsPush } from "../src/builds/enqueue-mock-artifacts-push.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

describe("archived app build intake", () => {
  it("rejects mock intake before publishing a queue message", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createArchivedApp());
    const send = vi.fn();

    // Compose services from the same env shape the worker would receive so the
    // mock-push flag and queue binding are resolved consistently.
    const services = await compose({
      ENABLE_MOCK_ARTIFACTS_PUSH: "true",
      ARTIFACTS_PUSH_QUEUE: { send },
    });

    const result = await enqueueMockArtifactsPush({
      repository,
      caller: { tenantId: "tenant-1", actorId: "actor-1" },
      request: {
        appId: "app-1",
        commitSha: "2222222222222222222222222222222222222222",
        changedPaths: ["src/index.ts"],
        sourceRepositorySizeBytes: 100,
      },
      diagnostics: { correlationId: "correlation-1" },
      services: services!,
    });

    expect(result.status).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });

  it("acknowledges a stale real event without creating a build", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createArchivedApp());

    await handleArtifactsPushQueueBatch({
      repository,
      services: (await compose({}))!,
      messages: [{
        body: {
          type: "cf.artifacts.repo.pushed",
          source: { type: "artifacts.repo", namespace: "gda", repoName: "app-1-repo" },
          payload: {
            ref: "refs/heads/main",
            before: "1111111111111111111111111111111111111111",
            after: "2222222222222222222222222222222222222222",
            commits: [],
            totalCommitsCount: 1,
            commitsTruncated: false,
          },
          metadata: { eventSubscriptionId: "subscription-1" },
        },
      }],
    });

    await expect(repository.listBuildAttempts({})).resolves.toEqual([]);
  });
});

function createArchivedApp(): App {
  return {
    id: "app-1",
    tenantId: "tenant-1",
    slug: "app-1",
    name: "App 1",
    templateId: "template_worker",
    templateVersionId: "template_version_worker_v1",
    platformHostname: "app-1.apps.example.com",
    status: "archived",
    archivedAt: "2026-07-29T00:00:00.000Z",
    sourceRepository: {
      artifactsNamespace: "gda",
      repositoryName: "app-1-repo",
      deployBranch: "main",
      gitRemoteUrl: "https://artifacts.example/gda/app-1-repo.git",
      preparationReadyAt: "2026-07-01T00:00:00.000Z",
    },
    capabilityGrants: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
  };
}
