import {
  type CanonicalBuildWorkflowResult,
  createFailedBuildUpdate,
  createTerminalFailureEvent,
} from "@gda/build-lifecycle";
import type { BuildAttempt, BuildSession } from "@gda/contracts";

import type { BuildSessionObjectStub } from "../compose.js";
import type { ReviewSandboxManager } from "../platforms/ci/review-sandbox-manager.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import { persistBuildAttemptTransition } from "./build-attempt-transition.js";
import { destroyBuildExecutionState } from "./destroy-build-execution-state.js";

/**
 * Failure funnel used by approval timeout, promotion denial, deploy failure, and
 * unexpected Workflow errors so every build reaches visible terminal state.
 * Ephemeral cleanup goes through destroyBuildExecutionState (review sandbox /
 * manager); durable BuildAttempt rows are retained, never deleted.
 */
export async function finishFailedBuild(input: {
  repository: ControlPlaneRepository;
  buildSession: BuildSessionObjectStub;
  reviewSandboxManager: Pick<ReviewSandboxManager, "destroy">;
  buildAttemptId: string;
  buildSessionId: string;
  failureMessage: string;
  now: string;
}): Promise<CanonicalBuildWorkflowResult> {
  const { repository, buildSession: sessionObject, reviewSandboxManager } = input;

  const buildAttempt = await repository.getBuildAttempt(input.buildAttemptId);
  const buildSession = await repository.getBuildSession(input.buildSessionId);

  // Already-terminal attempts (e.g. contract step called failBuild then threw
  // NonRetryableError) skip a second failed transition/event; still cleanup.
  if (
    buildAttempt !== undefined &&
    buildSession !== undefined &&
    buildAttempt.status !== "failed"
  ) {
    await recordFailedBuildState({
      repository,
      sessionObject,
      buildAttempt,
      buildSession,
      now: input.now,
      failureMessage: input.failureMessage,
    });
  }

  // Do not terminate the native Workflow here — this runs inside the same
  // instance (timeout / top-level catch). External cancel uses archive cleanup.
  await destroyBuildExecutionState({
    buildId: input.buildAttemptId,
    sandboxName: buildAttempt?.previewSandboxName,
    reviewSandboxManager,
  });

  return {
    buildAttemptId: input.buildAttemptId,
    status: "failed",
  };
}

/** Writes terminal failed state through the shared durable-first transition seam. */
export async function recordFailedBuildState(input: {
  repository: ControlPlaneRepository;
  sessionObject: BuildSessionObjectStub;
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  now: string;
  failureMessage: string;
}): Promise<CanonicalBuildWorkflowResult> {
  const failed = createFailedBuildUpdate({
    buildAttempt: input.buildAttempt,
    buildSession: input.buildSession,
    now: input.now,
    failureMessage: input.failureMessage,
  });
  await persistBuildAttemptTransition({
    repository: input.repository,
    sessionObject: input.sessionObject,
    transition: "failed",
    buildAttempt: failed.buildAttempt,
    buildSession: failed.buildSession,
    createEvent: ({ id, sequence }) =>
      createTerminalFailureEvent({
        id,
        buildAttemptId: input.buildAttempt.id,
        sequence,
        message: input.failureMessage,
        now: input.now,
      }),
  });

  return { buildAttemptId: failed.buildAttempt.id, status: failed.buildAttempt.status };
}
