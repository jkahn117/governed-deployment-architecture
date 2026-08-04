import type { BuildAttempt, BuildProgressEvent, BuildSession } from "@gda/contracts";
import type { BuildSessionObjectStub } from "../compose.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

export type BuildAttemptTransitionName =
  | "queueing"
  | "running"
  | "preview-ready"
  | "failed"
  | "promoted";

/** Gives each named attempt transition one identity that survives Workflow retries. */
export function createBuildAttemptTransitionEventId(
  buildAttemptId: string,
  transition: BuildAttemptTransitionName,
): string {
  return `build_event_${buildAttemptId}_${transition}`;
}

/**
 * Persists one complete attempt transition before refreshing its transient live
 * session. Reusing the durable event makes retries idempotent across adapter failures.
 */
export async function persistBuildAttemptTransition(input: {
  repository: ControlPlaneRepository;
  sessionObject: BuildSessionObjectStub;
  transition: BuildAttemptTransitionName;
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  createEvent: (identity: { id: string; sequence: number }) => BuildProgressEvent;
}): Promise<BuildProgressEvent> {
  const existingEvents = await input.repository.listBuildProgressEvents(input.buildAttempt.id);
  const eventId = createBuildAttemptTransitionEventId(
    input.buildAttempt.id,
    input.transition,
  );
  const existingEvent = existingEvents.find((event) => event.id === eventId);
  const nextSequence = existingEvents.reduce(
    (highestSequence, event) => Math.max(highestSequence, event.sequence + 1),
    0,
  );
  const event = existingEvent ?? input.createEvent({ id: eventId, sequence: nextSequence });
  let durableBuildAttempt = input.buildAttempt;
  let durableBuildSession = input.buildSession;

  if (existingEvent === undefined) {
    // The repository is canonical: no live state advances until every durable write succeeds.
    await input.repository.saveBuildAttempt(durableBuildAttempt);
    await input.repository.saveBuildSession(durableBuildSession);
    await input.repository.saveBuildProgressEvents([event]);
  } else {
    const [persistedBuildAttempt, persistedBuildSession] = await Promise.all([
      input.repository.getBuildAttempt(input.buildAttempt.id),
      input.repository.getBuildSession(input.buildSession.id),
    ]);

    if (persistedBuildAttempt === undefined || persistedBuildSession === undefined) {
      throw new Error(`durable build transition state was incomplete: ${eventId}`);
    }

    durableBuildAttempt = persistedBuildAttempt;
    durableBuildSession = persistedBuildSession;
  }

  await input.sessionObject.setBuildAttempt(durableBuildAttempt);
  await input.sessionObject.setSession(durableBuildSession);
  await input.sessionObject.appendEvents([event]);

  return event;
}
