/**
 * Unified ephemeral cleanup for every build terminal path (ticket 06).
 *
 * Durable records (BuildAttempt, policy, archives, versions, deployment history)
 * are never deleted here. This frees only live execution state:
 * - native Workflow instance (when an external path must stop it — archive/cancel)
 * - retained review sandbox (approval window, failure, promotion, archive)
 *
 * SHIM / deferred proof: live Cloudflare validation that Workflow.terminate
 * releases runner/snapshot resources is out of scope for this prototype slice
 * (tickets 09/10 hard-switch smoke). The manager path is the deterministic
 * independent cleanup: destroy + optional terminate, regardless of whether
 * platform terminate alone would free the sandbox.
 */

import { logger } from "../lib.js";
import type { ReviewSandboxManager } from "../platforms/ci/review-sandbox-manager.js";
import type { WorkflowManager } from "./workflow-manager.js";

const TERMINAL_WORKFLOW_STATUSES = new Set(["complete", "errored", "terminated"]);

export type DestroyBuildExecutionStateInput = {
  buildId: string;
  /** Operational review-sandbox handle (`BuildAttempt.previewSandboxName`). */
  sandboxName?: string | undefined;
  reviewSandboxManager: Pick<ReviewSandboxManager, "destroy">;
  /**
   * When both manager and instance id are set, best-effort terminate the native
   * Workflow. Callers inside the same Workflow instance (timeout / finishFailedBuild)
   * omit these so they do not terminate themselves mid-step.
   */
  workflowManager?: Pick<WorkflowManager, "getStatus" | "terminate"> | undefined;
  workflowInstanceId?: string | undefined;
};

/**
 * Idempotent destroy of ephemeral build execution state.
 * Terminate errors are logged and swallowed (best-effort); sandbox destroy
 * failures propagate so Workflow/archive steps remain retryable.
 */
export async function destroyBuildExecutionState(
  input: DestroyBuildExecutionStateInput,
): Promise<void> {
  await terminateWorkflowBestEffort(input);
  await destroyReviewSandbox(input);
}

async function terminateWorkflowBestEffort(input: DestroyBuildExecutionStateInput): Promise<void> {
  const { workflowManager, workflowInstanceId, buildId } = input;
  if (workflowManager === undefined || workflowInstanceId === undefined) {
    return;
  }

  try {
    const { status } = await workflowManager.getStatus(workflowInstanceId);
    if (TERMINAL_WORKFLOW_STATUSES.has(status)) {
      return;
    }
    await workflowManager.terminate(workflowInstanceId);
  } catch (error) {
    // Best-effort: archive/cancel still proceeds to sandbox destroy and durable
    // terminal writes. Operators can retry archive cleanup if terminate failed.
    logger.error("failed to terminate build workflow instance", {
      buildId,
      workflowInstanceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function destroyReviewSandbox(input: DestroyBuildExecutionStateInput): Promise<void> {
  const { reviewSandboxManager, buildId, sandboxName } = input;
  if (sandboxName === undefined) {
    return;
  }

  await reviewSandboxManager.destroy({
    buildAttemptId: buildId,
    sandboxName,
  });
}
