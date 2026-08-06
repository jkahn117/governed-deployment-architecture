import type { BuildProgressEvent } from "@gda/contracts";

import type { BuildSessionObjectStub } from "../compose.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

/**
 * Keeps durable build progress writes in one place: repository history plus the
 * live BuildSessionObject stream must advance together for clients to agree.
 */
export type BuildEventWriter = {
  nextSequence(): number;
  append(event: BuildProgressEvent): Promise<void>;
};

/** Creates an event writer seeded from existing durable progress events. */
export async function createBuildEventWriter(input: {
  repository: ControlPlaneRepository;
  sessionObject: BuildSessionObjectStub;
  buildAttemptId: string;
}): Promise<BuildEventWriter> {
  const buildEvents = await input.repository.listBuildProgressEvents(input.buildAttemptId);
  let sequence = buildEvents.length;

  return {
    nextSequence() {
      const current = sequence;
      sequence += 1;
      return current;
    },
    async append(event) {
      buildEvents.push(event);
      await input.repository.saveBuildProgressEvents([event]);
      await input.sessionObject.appendEvents([event]);
    },
  };
}
