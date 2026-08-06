import type { App, BuildAttempt, BuildProgressEvent, BuildSession } from "@gda/contracts";
import {
  staticAppStarterTemplateId,
  staticAppStarterTemplateVersionId,
} from "@gda/template-registry";
import { describe, expect, it } from "vitest";

import {
  evaluateCiSourcePolicyStep,
  prepareCiBuildStep,
  runStoreArtifactBytesStep,
  runValidateArtifactContractStep,
} from "../src/builds/build-phase.js";
import type {
  BuildPublishHandoff,
  BuildPreviewHandoff,
  ExecuteBuildInput,
} from "../src/builds/types.js";
import type { BuildSessionObjectStub } from "../src/compose.js";
import type { ArtifactStore } from "../src/platforms/artifact-store.js";
import { createInMemoryArtifactStore } from "../src/platforms/artifact-store.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";
import { createRecordingReviewSandboxManager } from "./support/review-sandbox-manager.js";

/** Pins the durable control-plane boundaries around the official CI runner chain. */
describe("governed CI build steps", () => {
  it("prepares immutable source coordinates and persists the review sandbox handle", async () => {
    const fixture = await createFixture();

    const handoff = await prepareCiBuildStep(fixture.input);

    expect(handoff).toMatchObject({
      sandboxName: "steps-app-abcdef0",
      workspaceDir: "/workspace",
      buildCommand: "pnpm run build",
      sourceSelection: {
        kind: "artifacts-checkout",
        beforeCommitSha: "1111111111111111111111111111111111111111",
        afterCommitSha: "abcdef0123456789abcdef0123456789abcdef01",
      },
    });
    await expect(fixture.repository.getBuildAttempt(buildAttemptId)).resolves.toMatchObject({
      status: "running",
      previewSandboxName: handoff.sandboxName,
    });
  });

  it("persists source-policy denial before destroying review execution state", async () => {
    const fixture = await createFixture();
    const handoff = await prepareCiBuildStep(fixture.input);
    let decisionsAtDestroy = 0;
    const originalDestroy = fixture.reviewSandboxManager.destroy;
    fixture.reviewSandboxManager.destroy = async (input) => {
      decisionsAtDestroy = (await fixture.repository.listPolicyDecisionsForApp(appId, 10)).length;
      await originalDestroy(input);
    };

    const result = await evaluateCiSourcePolicyStep(fixture.input, handoff, ["wrangler.jsonc"]);

    expect(result.allowed).toBe(false);
    expect(decisionsAtDestroy).toBe(1);
    await expect(fixture.repository.listPolicyDecisionsForApp(appId, 10)).resolves.toEqual([
      expect.objectContaining({ decision: "deny", operation: "canonicalBuild.sourceChange" }),
    ]);
    expect(fixture.reviewSandboxManager.destroyed).toEqual([
      { buildAttemptId, sandboxName: handoff.sandboxName },
    ]);
  });

  it("stores archive bytes before recording preview-ready state", async () => {
    const fixture = await createFixture();
    const handoff = await prepareCiBuildStep(fixture.input);
    await expect(
      evaluateCiSourcePolicyStep(fixture.input, handoff, ["app/page.tsx"]),
    ).resolves.toEqual({ allowed: true });

    const published: BuildPublishHandoff = {
      ...handoff,
      manifestHash: "manifest-static",
      outputFiles: ["index.html"],
      outputDirectory: "dist",
    };
    const contracted = await runValidateArtifactContractStep(fixture.input, published);
    expect(contracted).not.toHaveProperty("status");
    if ("status" in contracted) throw new Error("expected valid artifact contract");

    const previewed: BuildPreviewHandoff = { ...contracted, previewUrl: "https://preview.example" };
    const observedAttempts: Array<BuildAttempt | undefined> = [];
    const artifactStore: ArtifactStore = {
      async put() {
        observedAttempts.push(await fixture.repository.getBuildAttempt(buildAttemptId));
      },
      async get() {
        return undefined;
      },
    };

    const result = await runStoreArtifactBytesStep(
      { ...fixture.input, artifactStore },
      previewed,
      new TextEncoder().encode("archive"),
    );

    expect(observedAttempts).toHaveLength(1);
    expect(observedAttempts[0]?.status).toBe("running");
    expect(observedAttempts[0]?.artifactIdentity).toBeUndefined();
    expect(observedAttempts[0]?.previewExpiresAt).toBeUndefined();
    expect(result.status).toBe("preview-ready");
    await expect(fixture.repository.getBuildAttempt(buildAttemptId)).resolves.toMatchObject({
      artifactIdentity: expect.objectContaining({ manifestHash: "manifest-static" }),
      previewUrl: "https://preview.example",
    });
  });

  it("terminal-fails an invalid artifact before durable storage", async () => {
    const fixture = await createFixture();
    const handoff = await prepareCiBuildStep(fixture.input);
    const result = await runValidateArtifactContractStep(fixture.input, {
      ...handoff,
      manifestHash: "invalid",
      outputFiles: ["unexpected.js"],
      outputDirectory: "dist",
    });

    expect(result).toMatchObject({ status: "failed", failureKind: "contract" });
    expect(fixture.reviewSandboxManager.destroyed).toEqual([
      { buildAttemptId, sandboxName: handoff.sandboxName },
    ]);
    await expect(fixture.repository.getBuildAttempt(buildAttemptId)).resolves.toMatchObject({
      status: "failed",
    });
  });

  it("does not record preview-ready state when artifact storage fails", async () => {
    const fixture = await createFixture();
    const handoff = await prepareCiBuildStep(fixture.input);
    const result = await runStoreArtifactBytesStep(
      {
        ...fixture.input,
        artifactStore: {
          async put() {
            throw new Error("R2 unavailable");
          },
          async get() {
            return undefined;
          },
        },
      },
      {
        ...handoff,
        manifestHash: "manifest-static",
        outputFiles: ["index.html"],
        outputDirectory: "dist",
        previewUrl: "https://preview.example",
      },
      new TextEncoder().encode("archive"),
    );

    expect(result).toMatchObject({ status: "failed", failureMessage: "R2 unavailable" });
    const attempt = await fixture.repository.getBuildAttempt(buildAttemptId);
    expect(attempt?.artifactIdentity).toBeUndefined();
    expect(attempt?.previewExpiresAt).toBeUndefined();
  });
});

const now = "2026-08-03T12:00:00.000Z";
const appId = "app_build_phase_steps";
const buildAttemptId = "build_attempt_steps";
const buildSessionId = "build_session_steps";

async function createFixture() {
  const repository = createInMemoryControlPlaneRepository();
  const app: App = {
    id: appId,
    tenantId: "tenant-1",
    slug: "steps-app",
    name: "Steps App",
    templateId: staticAppStarterTemplateId,
    templateVersionId: staticAppStarterTemplateVersionId,
    sourceRepository: {
      artifactsNamespace: "gda",
      repositoryName: "steps-app",
      gitRemoteUrl: "https://artifacts.example/gda/steps-app.git",
      deployBranch: "main",
      preparationReadyAt: now,
      lineage: {
        templateRepositoryName: "template-static-app-starter",
        baselineCommitSha: "1111111111111111111111111111111111111111",
      },
    },
    status: "active",
    capabilityGrants: [],
    createdAt: now,
    updatedAt: now,
  };
  await repository.saveApp(app);
  const reviewSandboxManager = createRecordingReviewSandboxManager();
  const input: ExecuteBuildInput = {
    repository,
    buildSession: createBuildSession(),
    artifactStore: createInMemoryArtifactStore(),
    reviewSandboxManager,
    payload: {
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
      beforeCommitSha: "1111111111111111111111111111111111111111",
      buildAttemptId,
      buildSessionId,
      sessionExpiresAt: "2026-08-04T12:00:00.000Z",
      now,
      workflowInstanceId: "workflow-steps",
    },
  };
  return { repository, reviewSandboxManager, input };
}

function createBuildSession(): BuildSessionObjectStub {
  const events: BuildProgressEvent[] = [];
  return {
    async setBuildAttempt(_attempt: BuildAttempt) {},
    async setSession(_session: BuildSession) {},
    async appendEvents(nextEvents) {
      events.push(...nextEvents);
    },
    async getSnapshot() {
      return { buildAttempt: undefined, buildSession: undefined, buildEvents: [...events] };
    },
  };
}
