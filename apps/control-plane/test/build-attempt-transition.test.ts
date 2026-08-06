import type { BuildAttempt, BuildProgressEvent, BuildSession } from "@gda/contracts";
import { describe, expect, it } from "vitest";

import {
  createBuildAttemptTransitionEventId,
  persistBuildAttemptTransition,
} from "../src/builds/build-attempt-transition.js";
import type { BuildSessionObjectStub } from "../src/compose.js";
import {
  createInMemoryControlPlaneRepository,
  type ControlPlaneRepository,
} from "../src/platforms/repository/repository.js";

const now = "2026-06-12T19:00:00.000Z";

const buildAttempt: BuildAttempt = {
  id: "build-transition-test",
  appId: "app-transition-test",
  tenantId: "tenant-transition-test",
  sourceIdentity: {
    artifactsNamespace: "namespace",
    repositoryName: "repository",
    ref: "refs/heads/main",
    commitSha: "1111111111111111111111111111111111111111",
    deployBranch: "main",
  },
  status: "running",
  buildSessionId: "session-transition-test",
  createdAt: now,
  startedAt: now,
};

const buildSession: BuildSession = {
  id: "session-transition-test",
  buildAttemptId: buildAttempt.id,
  status: "open",
  expiresAt: "2026-06-12T20:00:00.000Z",
};

describe("build attempt transition persistence", () => {
  it("does not refresh transient state until every durable write succeeds", async () => {
    const trace: string[] = [];
    const eventIds: string[] = [];
    const durableRepository = createInMemoryControlPlaneRepository();
    let failEventWrite = true;
    const repository: ControlPlaneRepository = {
      ...durableRepository,
      async saveBuildAttempt(record) {
        trace.push("durable:attempt");
        await durableRepository.saveBuildAttempt(record);
      },
      async saveBuildSession(record) {
        trace.push("durable:session");
        await durableRepository.saveBuildSession(record);
      },
      async saveBuildProgressEvents(events) {
        trace.push("durable:event");
        if (failEventWrite) {
          failEventWrite = false;
          throw new Error("durable event write failed");
        }
        await durableRepository.saveBuildProgressEvents(events);
      },
    };
    const sessionObject = createSessionObject(trace);
    const transition = () =>
      persistBuildAttemptTransition({
        repository,
        sessionObject,
        transition: "running",
        buildAttempt,
        buildSession,
        createEvent: ({ id, sequence }) => {
          eventIds.push(id);
          return createRunningEvent(id, sequence);
        },
      });

    await expect(transition()).rejects.toThrow("durable event write failed");
    expect(trace).toEqual(["durable:attempt", "durable:session", "durable:event"]);

    await expect(transition()).resolves.toMatchObject({
      id: createBuildAttemptTransitionEventId(buildAttempt.id, "running"),
    });
    expect(eventIds).toEqual([
      createBuildAttemptTransitionEventId(buildAttempt.id, "running"),
      createBuildAttemptTransitionEventId(buildAttempt.id, "running"),
    ]);
    await expect(repository.listBuildProgressEvents(buildAttempt.id)).resolves.toHaveLength(1);
    expect(trace.slice(3)).toEqual([
      "durable:attempt",
      "durable:session",
      "durable:event",
      "transient:attempt",
      "transient:session",
      "transient:event",
    ]);
  });

  it("reuses the durable event when transient refresh fails and is retried", async () => {
    const trace: string[] = [];
    const repository = createInMemoryControlPlaneRepository();
    let createEventCalls = 0;
    let failTransientEvent = true;
    const failingSessionObject = createSessionObject(trace, () => {
      if (failTransientEvent) {
        failTransientEvent = false;
        throw new Error("transient event refresh failed");
      }
    });
    const transition = (attempt: BuildAttempt = buildAttempt) =>
      persistBuildAttemptTransition({
        repository,
        sessionObject: failingSessionObject,
        transition: "running",
        buildAttempt: attempt,
        buildSession,
        createEvent: ({ id, sequence }) => {
          createEventCalls += 1;
          return createRunningEvent(id, sequence);
        },
      });

    await expect(transition()).rejects.toThrow("transient event refresh failed");
    const [durableEvent] = await repository.listBuildProgressEvents(buildAttempt.id);
    expect(durableEvent?.id).toBe(createBuildAttemptTransitionEventId(buildAttempt.id, "running"));

    await expect(transition({ ...buildAttempt, status: "queued" })).resolves.toEqual(durableEvent);
    expect(createEventCalls).toBe(1);
    await expect(repository.getBuildAttempt(buildAttempt.id)).resolves.toMatchObject({
      status: "running",
    });
    await expect(repository.listBuildProgressEvents(buildAttempt.id)).resolves.toEqual([
      durableEvent,
    ]);
    expect(trace).toEqual([
      "transient:attempt",
      "transient:session",
      "transient:event",
      "transient:attempt",
      "transient:session",
      "transient:event",
    ]);
  });
});

// Minimal generated-stub-shaped adapter used to expose refresh ordering in tests.
function createSessionObject(trace: string[], beforeAppend?: () => void): BuildSessionObjectStub {
  return {
    async setBuildAttempt() {
      trace.push("transient:attempt");
    },
    async setSession() {
      trace.push("transient:session");
    },
    async appendEvents() {
      trace.push("transient:event");
      beforeAppend?.();
    },
    async getSnapshot() {
      return { buildAttempt: undefined, buildSession: undefined, buildEvents: [] };
    },
  };
}

function createRunningEvent(id: string, sequence: number): BuildProgressEvent {
  return {
    id,
    buildAttemptId: buildAttempt.id,
    sequence,
    stage: "start-build",
    status: "running",
    message: "Canonical build execution started.",
    createdAt: now,
  };
}
