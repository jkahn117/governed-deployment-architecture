import { describe, expect, it } from "vitest";

import { destroyBuildExecutionState } from "../src/builds/destroy-build-execution-state.js";
import { finishFailedBuild } from "../src/builds/terminal-failure.js";
import { createRecordingWorkflowManager } from "../src/builds/workflow-manager.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";
import { createRecordingReviewSandboxManager } from "./support/review-sandbox-manager.js";

/**
 * Seam: destroyBuildExecutionState (ticket 06)
 *
 * Every terminal path must free ephemeral execution state (workflow + review
 * sandbox) while retaining durable BuildAttempt / session / policy records.
 * Live proof that native terminate alone releases runner snapshots is deferred
 * to hard-switch smoke (tickets 09/10); the manager path is deterministic cleanup.
 */
describe("destroyBuildExecutionState", () => {
  it("terminates a non-terminal workflow and destroys the review sandbox", async () => {
    const reviewSandboxManager = createRecordingReviewSandboxManager();
    const workflowManager = createRecordingWorkflowManager({
      statusById: { "wf-running": "waiting" },
    });

    await destroyBuildExecutionState({
      buildId: "build-1",
      sandboxName: "app-abc1234",
      reviewSandboxManager,
      workflowManager,
      workflowInstanceId: "wf-running",
    });

    expect(workflowManager.terminated).toEqual(["wf-running"]);
    expect(reviewSandboxManager.destroyed).toEqual([
      { buildAttemptId: "build-1", sandboxName: "app-abc1234" },
    ]);
  });

  it("skips terminate when the workflow is already terminal", async () => {
    const reviewSandboxManager = createRecordingReviewSandboxManager();
    const workflowManager = createRecordingWorkflowManager({
      statusById: { "wf-done": "terminated" },
    });

    await destroyBuildExecutionState({
      buildId: "build-2",
      sandboxName: "sandbox-2",
      reviewSandboxManager,
      workflowManager,
      workflowInstanceId: "wf-done",
    });

    expect(workflowManager.terminated).toEqual([]);
    expect(reviewSandboxManager.destroyed).toEqual([
      { buildAttemptId: "build-2", sandboxName: "sandbox-2" },
    ]);
  });

  it("does nothing when no review sandbox handle was persisted", async () => {
    const reviewSandboxManager = createRecordingReviewSandboxManager();
    await destroyBuildExecutionState({
      buildId: "build-3",
      reviewSandboxManager,
    });

    expect(reviewSandboxManager.destroyed).toEqual([]);
  });

  it("is idempotent across repeated destroy calls", async () => {
    const reviewSandboxManager = createRecordingReviewSandboxManager();
    const input = {
      buildId: "build-4",
      sandboxName: "sandbox-4",
      reviewSandboxManager,
    };

    await destroyBuildExecutionState(input);
    await destroyBuildExecutionState(input);

    expect(reviewSandboxManager.destroyed).toHaveLength(2);
  });

  it("swallows terminate errors so sandbox destroy still runs", async () => {
    const reviewSandboxManager = createRecordingReviewSandboxManager();
    const workflowManager = {
      async getStatus() {
        throw new Error("status unavailable");
      },
      async terminate() {
        throw new Error("should not reach");
      },
    };

    await destroyBuildExecutionState({
      buildId: "build-5",
      sandboxName: "sandbox-5",
      reviewSandboxManager,
      workflowManager,
      workflowInstanceId: "wf-broken",
    });

    expect(reviewSandboxManager.destroyed).toHaveLength(1);
  });
});

describe("finishFailedBuild ephemeral cleanup", () => {
  it("closes the session, retains BuildAttempt, and destroys the review sandbox", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const buildAttemptId = "build-attempt-timeout";
    const buildSessionId = "build-session-timeout";
    const sandboxName = "preview-deadbee";
    const now = "2026-08-05T12:00:00.000Z";

    await repository.saveBuildAttempt({
      id: buildAttemptId,
      appId: "app-1",
      tenantId: "tenant-1",
      sourceIdentity: {
        artifactsNamespace: "gda",
        repositoryName: "app-1-repo",
        ref: "refs/heads/main",
        commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        deployBranch: "main",
      },
      status: "running",
      previewSandboxName: sandboxName,
      buildSessionId,
      workflowInstanceId: "wf-timeout",
      createdAt: "2026-08-05T11:00:00.000Z",
    });
    await repository.saveBuildSession({
      id: buildSessionId,
      buildAttemptId,
      status: "open",
      expiresAt: "2026-08-05T13:30:00.000Z",
    });

    const reviewSandboxManager = createRecordingReviewSandboxManager();
    const sessionObject = {
      async setBuildAttempt() {},
      async setSession() {},
      async appendEvents() {},
      async getSnapshot() {
        return undefined;
      },
    };

    const result = await finishFailedBuild({
      repository,
      buildSession: sessionObject,
      reviewSandboxManager,
      buildAttemptId,
      buildSessionId,
      failureMessage: "build preview approval window expired",
      now,
    });

    expect(result).toEqual({ buildAttemptId, status: "failed" });
    expect(reviewSandboxManager.destroyed).toEqual([{ buildAttemptId, sandboxName }]);

    // Durable attempt retained (not deleted) with terminal failure.
    await expect(repository.getBuildAttempt(buildAttemptId)).resolves.toMatchObject({
      status: "failed",
      failureMessage: "build preview approval window expired",
      previewSandboxName: sandboxName,
    });
    await expect(repository.getBuildSession(buildSessionId)).resolves.toMatchObject({
      status: "closed",
    });
  });
});
