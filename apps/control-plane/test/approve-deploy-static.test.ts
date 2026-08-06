import type {
  App,
  ArtifactDeployTarget,
  ArtifactIdentity,
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
} from "@gda/contracts";
import { operationCatalog } from "@gda/operations";
import {
  staticAppStarterTemplateId,
  staticAppStarterTemplateVersionId,
} from "@gda/template-registry";
import { describe, expect, it } from "vitest";

import { approveBuild } from "../src/builds/approve-build.js";
import { executePromotion } from "../src/builds/promotion-phase.js";
import { createRecordingWorkflowManager } from "../src/builds/workflow-manager.js";
import type { Services } from "../src/compose.js";
import type { BuildSessionObjectStub } from "../src/compose.js";
import {} from "../src/platforms/ci/review-sandbox-manager.js";
import type { Deployer } from "../src/platforms/deploy/deployer.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";
import { createStubAppCapabilities } from "./support/app-capabilities.js";
import { createRecordingReviewSandboxManager } from "./support/review-sandbox-manager.js";

/**
 * Approve + static promote (ADR-0009 ticket 05).
 *
 * Pins human-only approval, durable preview-ready gates, native instance event
 * delivery via workflowManager, and idempotent static promotion from
 * ArtifactStore identity with review-sandbox destroy on success.
 */

const now = "2026-08-05T14:00:00.000Z";
const appId = "app_approve_static";
const buildAttemptId = "build_approve_static";
const buildSessionId = "session_approve_static";
const workflowInstanceId = "workflow-approve-static";
const tenantId = "tenant-approve-static";
const actorId = "actor-approve-static";

const artifactIdentity: ArtifactIdentity = {
  artifactsNamespace: "gda",
  repositoryName: "approve-static",
  ref: "refs/heads/main",
  commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  manifestHash: "manifest-approve-static",
  templateId: staticAppStarterTemplateId,
  templateVersionId: staticAppStarterTemplateVersionId,
};

function createSessionObject(): BuildSessionObjectStub {
  const events = new Map<string, BuildProgressEvent>();
  return {
    async setBuildAttempt() {},
    async setSession() {},
    async appendEvents(buildEvents: BuildProgressEvent[]) {
      for (const event of buildEvents) {
        events.set(event.id, event);
      }
    },
    async getSnapshot() {
      return {
        buildAttempt: undefined,
        buildSession: undefined,
        buildEvents: [...events.values()],
      };
    },
  };
}

/** Minimal Services stub: approveBuild only needs workflowManager for these cases. */
function servicesWithWorkflow(
  workflowManager: ReturnType<typeof createRecordingWorkflowManager>,
): Services {
  return { workflowManager } as unknown as Services;
}

function previewReadyAttempt(overrides: Partial<BuildAttempt> = {}): BuildAttempt {
  return {
    id: buildAttemptId,
    appId,
    tenantId,
    sourceIdentity: {
      artifactsNamespace: artifactIdentity.artifactsNamespace,
      repositoryName: artifactIdentity.repositoryName,
      ref: artifactIdentity.ref,
      commitSha: artifactIdentity.commitSha,
      deployBranch: "main",
    },
    status: "running",
    workflowInstanceId,
    buildSessionId,
    artifactIdentity,
    previewSandboxName: "approve-static-aaaaaaa",
    previewExpiresAt: "2026-08-05T15:30:00.000Z",
    createdAt: now,
    startedAt: now,
    ...overrides,
  };
}

describe("approveBuild human-only surface", () => {
  it("marks approveBuild human-only and omits it from the MCP surface", () => {
    expect(operationCatalog.approveBuild.human).toBe(true);
    expect(operationCatalog.approveBuild.surfaces.mcp).toBeUndefined();

    for (const entry of Object.values(operationCatalog)) {
      if (entry.human) {
        expect(entry.surfaces.mcp).toBeUndefined();
      }
    }
  });
});

describe("approveBuild gate and workflow event", () => {
  it("rejects wrong tenant without sending a workflow event", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveBuildAttempt(previewReadyAttempt());
    const workflowManager = createRecordingWorkflowManager();

    const result = await approveBuild({
      repository,
      caller: { tenantId: "tenant-other", actorId: "actor-other" },
      request: { buildAttemptId },
      diagnostics: { correlationId: "corr-wrong-tenant" },
      services: servicesWithWorkflow(workflowManager),
    });

    expect(result.status).toBe(404);
    expect(workflowManager.sent).toEqual([]);
  });

  it("rejects attempts missing durable preview-ready signals", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const workflowManager = createRecordingWorkflowManager();
    const diagnostics = { correlationId: "corr-gate" };

    const base = previewReadyAttempt();
    const { previewExpiresAt: _window, artifactIdentity: _identity, ...noReady } = base;
    await repository.saveBuildAttempt(noReady as BuildAttempt);
    const noWindow = await approveBuild({
      repository,
      caller: { tenantId, actorId },
      request: { buildAttemptId },
      diagnostics,
      services: servicesWithWorkflow(workflowManager),
    });
    expect(noWindow.status).toBe(409);
    expect(workflowManager.sent).toEqual([]);

    const { artifactIdentity: _omitIdentity, ...withWindowOnly } = previewReadyAttempt({
      id: "build_missing_identity",
    });
    await repository.saveBuildAttempt(withWindowOnly as BuildAttempt);
    const noIdentity = await approveBuild({
      repository,
      caller: { tenantId, actorId },
      request: { buildAttemptId: "build_missing_identity" },
      diagnostics,
      services: servicesWithWorkflow(workflowManager),
    });
    expect(noIdentity.status).toBe(409);
    expect(workflowManager.sent).toEqual([]);

    await repository.saveBuildAttempt(
      previewReadyAttempt({
        id: "build_not_running",
        status: "succeeded",
      }),
    );
    const notRunning = await approveBuild({
      repository,
      caller: { tenantId, actorId },
      request: { buildAttemptId: "build_not_running" },
      diagnostics,
      services: servicesWithWorkflow(workflowManager),
    });
    expect(notRunning.status).toBe(409);
    expect(workflowManager.sent).toEqual([]);
  });

  it("allows stub preview without previewUrl when identity + window are present", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const { previewUrl: _url, ...withoutUrl } = previewReadyAttempt();
    await repository.saveBuildAttempt(withoutUrl);
    const workflowManager = createRecordingWorkflowManager();
    const diagnostics = { correlationId: "corr-stub-preview" };

    const result = await approveBuild({
      repository,
      caller: { tenantId, actorId },
      request: { buildAttemptId },
      diagnostics,
      services: servicesWithWorkflow(workflowManager),
    });

    expect(result.status).toBe(200);
    expect(workflowManager.sent).toEqual([
      {
        instanceId: workflowInstanceId,
        type: "build-approved",
        payload: { actorId, diagnostics },
      },
    ]);
  });

  it("sendEvent targets BuildAttempt.workflowInstanceId via workflowManager", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const instanceId = "native-instance-from-attempt";
    await repository.saveBuildAttempt(previewReadyAttempt({ workflowInstanceId: instanceId }));
    const workflowManager = createRecordingWorkflowManager();
    const diagnostics = { correlationId: "corr-send-event" };

    const result = await approveBuild({
      repository,
      caller: { tenantId, actorId },
      request: { buildAttemptId },
      diagnostics,
      services: servicesWithWorkflow(workflowManager),
    });

    expect(result).toMatchObject({
      status: 200,
      body: { status: "approved", buildAttemptId },
    });
    expect(workflowManager.sent).toEqual([
      {
        instanceId,
        type: "build-approved",
        payload: { actorId, diagnostics },
      },
    ]);
  });
});

describe("static approve → promote path", () => {
  it("creates one AppVersion + Deployment from artifact identity; retry is idempotent", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const app: App = {
      id: appId,
      tenantId,
      slug: "approve-static",
      name: "Approve Static",
      projectName: "approve-static-aaaa",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
      platformHostname: "approve-static.apps.example.com",
      status: "active",
      capabilityGrants: [],
      createdAt: now,
      updatedAt: now,
    };
    const buildAttempt = previewReadyAttempt();
    const buildSession: BuildSession = {
      id: buildSessionId,
      buildAttemptId,
      status: "open",
      expiresAt: "2026-08-05T15:30:00.000Z",
    };
    await repository.saveApp(app);
    await repository.saveBuildAttempt(buildAttempt);
    await repository.saveBuildSession(buildSession);

    const reviewSandboxManager = createRecordingReviewSandboxManager();
    const deployCalls: ArtifactIdentity[] = [];
    const requestedTargets: ArtifactDeployTarget[] = [];
    const deployer: Deployer = {
      async deploy(input) {
        deployCalls.push(input.artifactIdentity);
        return {
          status: "succeeded",
          url: "https://approve-static.apps.example.com/",
          scriptName: "approve-static-aaaa",
          durationMs: 9,
        };
      },
    };

    const payload = {
      appId,
      tenantId,
      actorId,
      sourceIdentity: buildAttempt.sourceIdentity,
      buildAttemptId,
      buildSessionId,
      sessionExpiresAt: buildSession.expiresAt,
      now,
      workflowInstanceId,
    };
    const buildResult = {
      status: "preview-ready" as const,
      artifactIdentity,
      previewUrl: undefined,
      previewExpiresAt: buildSession.expiresAt,
    };
    const input = {
      repository,
      buildSession: createSessionObject(),
      deployerForTarget: async (target: ArtifactDeployTarget) => {
        requestedTargets.push(target);
        return deployer;
      },
      appCapabilities: createStubAppCapabilities(),
      reviewSandboxManager,
      payload,
      buildResult,
    };

    await expect(executePromotion(input)).resolves.toEqual({
      buildAttemptId,
      status: "succeeded",
    });
    await expect(executePromotion(input)).resolves.toEqual({
      buildAttemptId,
      status: "succeeded",
    });

    expect(requestedTargets).toEqual(["wfp-assets"]);
    expect(deployCalls).toEqual([artifactIdentity]);
    await expect(repository.countAppVersionsForApp(appId)).resolves.toBe(1);
    await expect(repository.countDeploymentsForApp(appId)).resolves.toBe(1);

    const versions = await repository.listAppVersionsForApp(appId, 10);
    expect(versions[0]).toMatchObject({
      artifactIdentity,
      buildAttemptId,
      tenantId,
    });
    const deployment = await repository.getLatestDeploymentForApp(appId);
    expect(deployment).toMatchObject({
      status: "active",
      appVersionId: versions[0]?.id,
      tenantId,
      url: "https://approve-static.apps.example.com/",
    });

    const completed = await repository.getBuildAttempt(buildAttemptId);
    expect(completed).toMatchObject({
      status: "succeeded",
      promotion: { lastCompletedStage: "terminal-completed" },
      appVersionId: versions[0]?.id,
    });

    // Success cleanup goes through reviewSandboxManager (idempotent on retry).
    expect(reviewSandboxManager.destroyed).toEqual([
      {
        buildAttemptId,
        sandboxName: "approve-static-aaaaaaa",
      },
    ]);
  });
});
