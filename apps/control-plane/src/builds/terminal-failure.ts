import {
  type CanonicalBuildWorkflowResult,
  createFailedBuildUpdate,
  createTerminalFailureEvent,
} from "@gda/build-lifecycle";
import type { BuildAttempt, BuildSession } from "@gda/contracts";
import type { BuildRunner } from "../build-runner/build-runner.js";
import type { BuildSessionObjectStub } from "../bindings.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";
import { createId } from "../util/ids.js";

/**
 * Failure funnel used by approval timeout, promotion denial, deploy failure, and
 * unexpected Workflow errors so every build reaches visible terminal state.
 */
export async function finishFailedBuild(input: {
  repository: ControlPlaneRepository;
  buildSession: BuildSessionObjectStub;
  runner: BuildRunner;
  buildAttemptId: string;
  buildSessionId: string;
  failureMessage: string;
  now: string;
}): Promise<CanonicalBuildWorkflowResult> {
  const { repository, buildSession: sessionObject, runner } = input;

  const buildAttempt = await repository.getBuildAttempt(input.buildAttemptId);
  const buildSession = await repository.getBuildSession(input.buildSessionId);

  if (buildAttempt !== undefined && buildSession !== undefined) {
    await recordFailedBuildState({
      repository,
      sessionObject,
      buildAttempt,
      buildSession,
      now: input.now,
      failureMessage: input.failureMessage,
    });
  }

  await runner.cleanup(
    buildAttempt?.previewSandboxName === undefined
      ? input.buildAttemptId
      : { buildId: input.buildAttemptId, sandboxName: buildAttempt.previewSandboxName },
  );

  return {
    buildAttemptId: input.buildAttemptId,
    status: "failed",
  };
}

/** Writes terminal failed state to durable records and the live build session. */
export async function recordFailedBuildState(input: {
  repository: ControlPlaneRepository;
  sessionObject: BuildSessionObjectStub;
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  now: string;
  failureMessage: string;
}): Promise<CanonicalBuildWorkflowResult> {
  const existingEvents = await input.repository.listBuildProgressEvents(input.buildAttempt.id);
  const failureEvent = createTerminalFailureEvent({
    id: createId("build_event"),
    buildAttemptId: input.buildAttempt.id,
    sequence: existingEvents.length,
    message: input.failureMessage,
    now: input.now,
  });
  await input.repository.saveBuildProgressEvents([failureEvent]);
  await input.sessionObject.appendEvents([failureEvent]);

  const failed = createFailedBuildUpdate({
    buildAttempt: input.buildAttempt,
    buildSession: input.buildSession,
    now: input.now,
    failureMessage: input.failureMessage,
  });
  await input.repository.saveBuildAttempt(failed.buildAttempt);
  await input.repository.saveBuildSession(failed.buildSession);
  await input.sessionObject.setBuildAttempt(failed.buildAttempt);
  await input.sessionObject.setSession(failed.buildSession);

  return { buildAttemptId: failed.buildAttempt.id, status: failed.buildAttempt.status };
}
