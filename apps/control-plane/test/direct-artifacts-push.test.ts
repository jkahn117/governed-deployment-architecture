import type { App } from "@gda/contracts";
import { GIT_ZERO_COMMIT_SHA } from "@gda/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  ARTIFACTS_PUSH_INTAKE_ACTOR_ID,
  acceptDirectArtifactsPush,
  branchNameFromRef,
  isBranchRef,
  parseDirectArtifactsPushEvent,
} from "../src/builds/direct-artifacts-push.js";
import { compose } from "../src/compose.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

/**
 * Seam: acceptDirectArtifactsPush / parseDirectArtifactsPushEvent
 *
 * Direct Artifacts push intake validates the event, resolves app + deploy branch,
 * attributes the system actor, and claims one canonical BuildAttempt. Rejected
 * inputs create no durable attempt and perform no checkout.
 */
describe("direct Artifacts push intake", () => {
  it("parses a valid direct push event", () => {
    const parsed = parseDirectArtifactsPushEvent(validDirectEvent());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.event.type).toBe("cf.artifacts.repo.pushed");
      expect(parsed.event.payload.after).toBe("2222222222222222222222222222222222222222");
    }
  });

  it("rejects malformed events before claim", () => {
    const parsed = parseDirectArtifactsPushEvent({ type: "not-a-push" });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reason).toBe("invalid-event");
    }
  });

  it("accepts branch refs and rejects tags", () => {
    expect(isBranchRef("refs/heads/main")).toBe(true);
    expect(branchNameFromRef("refs/heads/main")).toBe("main");
    expect(isBranchRef("refs/tags/v1.0.0")).toBe(false);
    expect(branchNameFromRef("refs/tags/v1.0.0")).toBeUndefined();
  });

  it("accepts a valid deploy-branch push and claims a build with the system actor", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createActiveApp());
    const services = await createServicesWithWorkflow(repository);

    const result = await acceptDirectArtifactsPush({
      repository,
      services,
      event: validDirectEvent(),
      nativeWorkflowInstanceId: "native-instance-1",
      now: "2026-08-05T12:00:00.000Z",
    });

    expect(result.status).toBe("accepted");
    if (result.status !== "accepted") {
      return;
    }
    expect(result.enqueued.created).toBe(true);
    expect(result.enqueued.buildAttempt.workflowInstanceId).toBe("native-instance-1");
    expect(result.enqueued.workflowPayload.actorId).toBe(ARTIFACTS_PUSH_INTAKE_ACTOR_ID);
    await expect(repository.listBuildAttempts({})).resolves.toHaveLength(1);
  });

  it("accepts an initial push with an all-zero before commit", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createActiveApp());
    const services = await createServicesWithWorkflow(repository);

    const result = await acceptDirectArtifactsPush({
      repository,
      services,
      event: validDirectEvent({
        before: GIT_ZERO_COMMIT_SHA,
        after: "3333333333333333333333333333333333333333",
      }),
      nativeWorkflowInstanceId: "native-initial",
    });

    expect(result.status).toBe("accepted");
    await expect(repository.listBuildAttempts({})).resolves.toHaveLength(1);
  });

  it("rejects unmanaged repositories without creating a build", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const services = await createServicesWithWorkflow(repository);

    const result = await acceptDirectArtifactsPush({
      repository,
      services,
      event: validDirectEvent({ repoName: "unknown-repo" }),
      nativeWorkflowInstanceId: "native-unmanaged",
    });

    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.reason).toBe("unmanaged-repository");
    }
    await expect(repository.listBuildAttempts({})).resolves.toEqual([]);
  });

  it("rejects archived apps without creating a build", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp({
      ...createActiveApp(),
      status: "archived",
      archivedAt: "2026-07-29T00:00:00.000Z",
    });
    const services = await createServicesWithWorkflow(repository);

    const result = await acceptDirectArtifactsPush({
      repository,
      services,
      event: validDirectEvent(),
      nativeWorkflowInstanceId: "native-archived",
    });

    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.reason).toBe("archived-app");
    }
    await expect(repository.listBuildAttempts({})).resolves.toEqual([]);
  });

  it("rejects feature branches and tags before claim", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createActiveApp());
    const services = await createServicesWithWorkflow(repository);

    const feature = await acceptDirectArtifactsPush({
      repository,
      services,
      event: validDirectEvent({ ref: "refs/heads/feature/x" }),
      nativeWorkflowInstanceId: "native-feature",
    });
    const tag = await acceptDirectArtifactsPush({
      repository,
      services,
      event: validDirectEvent({ ref: "refs/tags/v1" }),
      nativeWorkflowInstanceId: "native-tag",
    });

    expect(feature.status).toBe("rejected");
    if (feature.status === "rejected") {
      expect(feature.reason).toBe("non-deploy-branch");
    }
    expect(tag.status).toBe("rejected");
    if (tag.status === "rejected") {
      expect(tag.reason).toBe("unsupported-ref");
    }
    await expect(repository.listBuildAttempts({})).resolves.toEqual([]);
  });

  it("rejects deleted refs (all-zero after) before claim", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createActiveApp());
    const services = await createServicesWithWorkflow(repository);

    const result = await acceptDirectArtifactsPush({
      repository,
      services,
      event: validDirectEvent({ after: GIT_ZERO_COMMIT_SHA }),
      nativeWorkflowInstanceId: "native-deleted-ref",
    });

    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.reason).toBe("deleted-ref");
    }
    await expect(repository.listBuildAttempts({})).resolves.toEqual([]);
  });

  it("returns the canonical winner for a duplicate native instance", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createActiveApp());
    const services = await createServicesWithWorkflow(repository);
    const event = validDirectEvent();

    const first = await acceptDirectArtifactsPush({
      repository,
      services,
      event,
      nativeWorkflowInstanceId: "native-winner",
    });
    const second = await acceptDirectArtifactsPush({
      repository,
      services,
      event,
      nativeWorkflowInstanceId: "native-loser",
    });

    expect(first.status).toBe("accepted");
    expect(second.status).toBe("duplicate");
    if (first.status === "accepted" && second.status === "duplicate") {
      expect(second.enqueued.buildAttempt.id).toBe(first.enqueued.buildAttempt.id);
      expect(second.enqueued.buildAttempt.workflowInstanceId).toBe("native-winner");
    }
    await expect(repository.listBuildAttempts({})).resolves.toHaveLength(1);
  });

  it("does not treat Git author metadata as actor identity", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createActiveApp());
    const services = await createServicesWithWorkflow(repository);

    const result = await acceptDirectArtifactsPush({
      repository,
      services,
      event: {
        ...validDirectEvent(),
        payload: {
          ...validDirectEvent().payload,
          commits: [
            {
              id: "2222222222222222222222222222222222222222",
              message: "tenant edit",
              author: { name: "Eve", email: "eve@evil.example" },
              committer: { name: "Eve", email: "eve@evil.example" },
            },
          ],
        },
      },
      nativeWorkflowInstanceId: "native-author-check",
    });

    expect(result.status).toBe("accepted");
    if (result.status === "accepted") {
      expect(result.enqueued.workflowPayload.actorId).toBe(ARTIFACTS_PUSH_INTAKE_ACTOR_ID);
      expect(result.enqueued.workflowPayload.actorId).not.toContain("Eve");
    }
  });
});

function validDirectEvent(
  overrides: {
    ref?: string;
    before?: string;
    after?: string;
    repoName?: string;
    namespace?: string;
  } = {},
) {
  return {
    id: "payload-id-optional",
    type: "cf.artifacts.repo.pushed" as const,
    source: {
      type: "artifacts.repo" as const,
      namespace: overrides.namespace ?? "gda",
      repoName: overrides.repoName ?? "app-1-repo",
    },
    payload: {
      ref: overrides.ref ?? "refs/heads/main",
      before: overrides.before ?? "1111111111111111111111111111111111111111",
      after: overrides.after ?? "2222222222222222222222222222222222222222",
      commits: [],
      totalCommitsCount: 1,
      commitsTruncated: false,
    },
  };
}

function createActiveApp(): App {
  return {
    id: "app-1",
    tenantId: "tenant-1",
    slug: "app-1",
    name: "App 1",
    templateId: "template_static",
    templateVersionId: "template_version_static",
    platformHostname: "app-1.apps.example.com",
    status: "active",
    sourceRepository: {
      artifactsNamespace: "gda",
      repositoryName: "app-1-repo",
      deployBranch: "main",
      gitRemoteUrl: "https://artifacts.example/gda/app-1-repo.git",
      preparationReadyAt: "2026-07-01T00:00:00.000Z",
    },
    capabilityGrants: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
}

async function createServicesWithWorkflow(
  repository: ReturnType<typeof createInMemoryControlPlaneRepository>,
) {
  const services = await compose({
    CI_WORKFLOW: {
      async get() {
        return {
          async sendEvent() {},
          async status() {
            return { status: "running" };
          },
          async terminate() {},
        };
      },
    },
    BUILD_SESSIONS: {
      getByName() {
        return {
          async setBuildAttempt() {},
          async setSession() {},
          async appendEvents() {},
          async getSnapshot() {
            return { buildAttempt: undefined, buildSession: undefined, buildEvents: [] };
          },
        };
      },
    },
  });

  if (services === undefined) {
    throw new Error("services unavailable");
  }

  // Route repository through the composed services while keeping the test store.
  return {
    ...services,
    repository,
  };
}

// Keep vi available for future spy extensions without unused-import noise.
void vi;
