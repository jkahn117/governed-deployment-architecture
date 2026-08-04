import { describe, expect, it, vi } from "vitest";
import type {
  App,
  ArtifactIdentity,
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
} from "@gda/contracts";
import {
  staticAppStarterTemplateId,
  staticAppStarterTemplateVersionId,
} from "@gda/template-registry";
import {
  executeBuild,
  runCheckoutAndInstallStep,
  runPublishArtifactStep,
  runServePreviewStep,
  runStoreArtifactStep,
  runValidateArtifactContractStep,
} from "../src/builds/build-phase.js";
import type { BuildSessionObjectStub } from "../src/compose.js";
import type { BuildRunner } from "../src/platforms/build-runner/build-runner.js";
import { createStubBuildRunner } from "../src/platforms/build-runner/stub-build-runner.js";
import { createInMemoryArtifactStore } from "../src/platforms/artifact-store.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

const now = "2026-08-03T12:00:00.000Z";
const appId = "app_build_phase_steps";
const buildAttemptId = "build_attempt_steps";
const buildSessionId = "build_session_steps";

class TestBuildSessionObject {
  private readonly buildEvents: BuildProgressEvent[] = [];

  async setBuildAttempt(_buildAttempt: BuildAttempt): Promise<void> {}
  async setSession(_buildSession: BuildSession): Promise<void> {}
  async appendEvents(buildEvents: BuildProgressEvent[]): Promise<void> {
    this.buildEvents.push(...buildEvents);
  }
  async getSnapshot() {
    return { buildAttempt: undefined, buildSession: undefined, buildEvents: [...this.buildEvents] };
  }
}

function createApp(): App {
  return {
    id: appId,
    tenantId: "tenant-1",
    slug: "steps-app",
    name: "Steps App",
    templateId: staticAppStarterTemplateId,
    templateVersionId: staticAppStarterTemplateVersionId,
    status: "active",
    capabilityGrants: [],
    createdAt: now,
    updatedAt: now,
  };
}

function createPayload(attemptId = buildAttemptId) {
  return {
    appId,
    tenantId: "tenant-1",
    actorId: "actor-1",
    sourceIdentity: {
      artifactsNamespace: "gda",
      repositoryName: "steps-app",
      ref: "refs/heads/main",
      commitSha: "abcdef0123456789abcdef0123456789abcdef01",
      deployBranch: "main",
    },
    beforeCommitSha: "0000000000000000000000000000000000000000",
    buildAttemptId: attemptId,
    buildSessionId,
    sessionExpiresAt: "2026-08-04T12:00:00.000Z",
    now,
    workflowInstanceId: "workflow-steps",
  };
}

describe("build-phase step orchestration", () => {
  it("happy path reaches preview-ready via hybrid runner methods", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createApp());
    const artifactStore = createInMemoryArtifactStore();
    const runner = createStubBuildRunner();
    const checkoutCalls = vi.spyOn(runner, "checkoutAndInstall");
    const buildCalls = vi.spyOn(runner, "build");
    const publishCalls = vi.spyOn(runner, "publishArtifact");
    const serveCalls = vi.spyOn(runner, "servePreview");

    const result = await executeBuild({
      repository,
      buildSession: new TestBuildSessionObject() as unknown as BuildSessionObjectStub,
      runner,
      artifactStore,
      payload: createPayload(),
    });

    expect(result.status).toBe("preview-ready");
    expect(checkoutCalls).toHaveBeenCalledOnce();
    expect(buildCalls).toHaveBeenCalledOnce();
    expect(publishCalls).toHaveBeenCalledOnce();
    expect(serveCalls).toHaveBeenCalledOnce();

    if (result.status === "preview-ready") {
      expect(result.artifactIdentity.manifestHash).toContain("stub-manifest");
      expect(result.previewExpiresAt).toBeTruthy();
    }

    const attempt = await repository.getBuildAttempt(buildAttemptId);
    expect(attempt).toMatchObject({
      artifactIdentity: expect.objectContaining({
        manifestHash: expect.stringContaining("stub-manifest"),
      }),
      previewSandboxName: expect.stringContaining("steps-app-"),
    });

    const events = await repository.listBuildProgressEvents(buildAttemptId);
    const stages = events.map((event) => `${event.stage}:${event.status}`);
    expect(stages).toContain("checkout-source:completed");
    expect(stages).toContain("run-build:completed");
    expect(stages).toContain("publish-artifact:completed");
    expect(stages).toContain("serve-preview:completed");
    expect(stages).toContain("preview-ready:completed");
  });

  it("run-build failure does not destroy the sandbox (retryable stage)", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createApp());
    let cleanupCalls = 0;
    const runner: BuildRunner = {
      async cleanup() {
        cleanupCalls += 1;
      },
      async checkoutAndInstall(input) {
        return {
          status: "succeeded",
          sandboxName: input.sandboxName,
          workspaceDir: "/templates/static-app-starter",
          durationMs: 1,
        };
      },
      async build() {
        return {
          status: "failed",
          failedStage: "run-build",
          exitCode: 1,
          message: "build blew up",
          logs: { stdout: "", stderr: "boom" },
          durationMs: 1,
        };
      },
      async publishArtifact() {
        throw new Error("must not publish after build failure");
      },
      async servePreview() {
        throw new Error("must not serve");
      },
      async readArtifactArchive() {
        throw new Error("must not archive");
      },
      async run() {
        throw new Error("unused");
      },
    };

    // Step helper alone must not cleanup (Workflow may retry).
    const { runBuildStep, runCheckoutAndInstallStep } = await import("../src/builds/build-phase.js");
    const input = {
      repository,
      buildSession: new TestBuildSessionObject() as unknown as BuildSessionObjectStub,
      runner,
      artifactStore: createInMemoryArtifactStore(),
      payload: createPayload("build_stage_fail"),
    };
    const checkout = await runCheckoutAndInstallStep(input);
    if ("status" in checkout) {
      throw new Error("expected checkout handoff");
    }
    const built = await runBuildStep(input, checkout);
    expect(built).toMatchObject({
      status: "failed",
      failureMessage: "build blew up",
      failureKind: "stage",
    });
    expect(cleanupCalls).toBe(0);
    const attempt = await repository.getBuildAttempt("build_stage_fail");
    expect(attempt?.previewSandboxName).toMatch(/^steps-app-/);
  });

  it("contract violation fails before serve-preview and does not archive", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createApp());
    const artifactStore = createInMemoryArtifactStore();
    let servePreviewCalled = false;
    const runner: BuildRunner = {
      async cleanup() {},
      async checkoutAndInstall(input) {
        return {
          status: "succeeded",
          sandboxName: input.sandboxName,
          workspaceDir: "/templates/static-app-starter",
          durationMs: 1,
        };
      },
      async build() {
        return { status: "succeeded", logs: { stdout: "", stderr: "" }, durationMs: 1 };
      },
      async publishArtifact(input) {
        return {
          status: "succeeded",
          manifestHash: "bad-manifest",
          outputDirectory: input.outputDirectory,
          outputFiles: ["server/index.js"],
          logs: { stdout: "", stderr: "" },
          durationMs: 1,
        };
      },
      async servePreview() {
        servePreviewCalled = true;
        throw new Error("must not serve");
      },
      async readArtifactArchive() {
        throw new Error("must not archive");
      },
      async run() {
        throw new Error("unused");
      },
    };

    const result = await executeBuild({
      repository,
      buildSession: new TestBuildSessionObject() as unknown as BuildSessionObjectStub,
      runner,
      artifactStore,
      payload: createPayload("build_contract_fail"),
    });

    expect(result).toMatchObject({
      status: "failed",
      failureMessage: expect.stringContaining("template artifact contract violation"),
    });
    expect(servePreviewCalled).toBe(false);

    const events = await repository.listBuildProgressEvents("build_contract_fail");
    expect(events).toContainEqual(expect.objectContaining({
      stage: "validate-artifact-contract",
      status: "failed",
    }));
  });

  it("short-circuits when attempt is already preview-ready", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createApp());
    const artifactIdentity: ArtifactIdentity = {
      artifactsNamespace: "gda",
      repositoryName: "steps-app",
      ref: "refs/heads/main",
      commitSha: "abcdef0123456789abcdef0123456789abcdef01",
      manifestHash: "already-built",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
    };
    await repository.saveBuildAttempt({
      id: "build_already_ready",
      appId,
      tenantId: "tenant-1",
      sourceIdentity: {
        artifactsNamespace: "gda",
        repositoryName: "steps-app",
        ref: "refs/heads/main",
        commitSha: "abcdef0123456789abcdef0123456789abcdef01",
        deployBranch: "main",
      },
      status: "running",
      artifactIdentity,
      previewUrl: "https://preview.example",
      previewExpiresAt: "2026-08-04T12:00:00.000Z",
      previewSandboxName: "steps-app-abcdef0",
      createdAt: now,
      startedAt: now,
    });
    await repository.saveBuildSession({
      id: buildSessionId,
      buildAttemptId: "build_already_ready",
      status: "open",
      expiresAt: "2026-08-04T12:00:00.000Z",
    });

    const runner = createStubBuildRunner();
    const checkoutSpy = vi.spyOn(runner, "checkoutAndInstall");

    const result = await runCheckoutAndInstallStep({
      repository,
      buildSession: new TestBuildSessionObject() as unknown as BuildSessionObjectStub,
      runner,
      artifactStore: createInMemoryArtifactStore(),
      payload: createPayload("build_already_ready"),
    });

    expect(result).toMatchObject({
      status: "preview-ready",
      artifactIdentity,
      previewUrl: "https://preview.example",
    });
    expect(checkoutSpy).not.toHaveBeenCalled();
  });

  it("step helpers thread typed handoffs without calling run()", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createApp());
    const artifactStore = createInMemoryArtifactStore();
    const runner = createStubBuildRunner();
    const runSpy = vi.spyOn(runner, "run");
    const input = {
      repository,
      buildSession: new TestBuildSessionObject() as unknown as BuildSessionObjectStub,
      runner,
      artifactStore,
      payload: createPayload("build_handoff"),
    };

    const checkout = await runCheckoutAndInstallStep(input);
    expect(checkout).toMatchObject({
      sandboxName: expect.any(String),
      workspaceDir: expect.any(String),
      runnerInput: expect.objectContaining({ buildId: "build_handoff" }),
    });
    if ("status" in checkout) {
      throw new Error("expected handoff");
    }

    const published = await runPublishArtifactStep(input, checkout);
    expect(published).toMatchObject({
      manifestHash: expect.stringContaining("stub-manifest"),
      outputFiles: expect.arrayContaining(["index.html"]),
    });
    if ("status" in published) {
      throw new Error("expected publish handoff");
    }

    const contracted = await runValidateArtifactContractStep(input, published);
    if ("status" in contracted) {
      throw new Error("expected contract handoff");
    }

    const previewed = await runServePreviewStep(input, contracted);
    expect(previewed).toMatchObject({ previewUrl: "https://preview.stub.example" });
    if ("status" in previewed) {
      throw new Error("expected preview handoff");
    }

    const stored = await runStoreArtifactStep(input, previewed);
    expect(stored.status).toBe("preview-ready");
    expect(runSpy).not.toHaveBeenCalled();
  });
});
