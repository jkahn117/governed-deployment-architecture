import {
  type CanonicalBuildWorkflowPayload,
  createQueuedBuildLifecycle,
} from "@gda/build-lifecycle";
import type {
  App,
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
  SourceIdentity,
} from "@gda/contracts";

import type { Services } from "../compose.js";
import type { OperationDiagnostics } from "../diagnostics.js";
import { createId } from "../lib.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import {
  createBuildAttemptTransitionEventId,
  persistBuildAttemptTransition,
} from "./build-attempt-transition.js";
import { createBuildSessionWebSocketUrl } from "./identities.js";

/** Error with HTTP status for build handoff prerequisites missing from env. */
export class CanonicalBuildEnqueueError extends Error {
  readonly status = 503;

  constructor(message: string) {
    super(message);
  }
}

/** Result of persisting queued build state before Workflow handoff. */
export type EnqueuedCanonicalBuild = {
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  buildEvents: BuildProgressEvent[];
  workflowPayload: CanonicalBuildWorkflowPayload;
  workflowInstanceId: string;
  /** True when this call created the canonical attempt (not a recovered duplicate). */
  created: boolean;
  /** Winner owns orchestration; duplicate must exit before checkout. */
  role: "winner" | "duplicate";
};

/**
 * Atomically claims the source-keyed BuildAttempt, opens the live build session
 * for the winner, and starts the canonical-build Workflow only when this call
 * created the claim. Losing instances recover the canonical records and exit.
 */
export async function enqueueCanonicalBuild(input: {
  services: Services;
  repository: ControlPlaneRepository;
  appRecord: App;
  actorId: string;
  actorUsername?: string;
  sourceIdentity: SourceIdentity;
  beforeCommitSha?: string;
  diagnostics?: OperationDiagnostics;
  now: string;
  /** Native Workflow instance that owns orchestration for this direct event. */
  workflowInstanceId: string;
}): Promise<EnqueuedCanonicalBuild> {
  const { services } = input;
  const buildAttemptId = createId("build");
  const buildSessionId = createId("build_session");

  // The direct event already owns a Workflow instance; only its session binding
  // must be resolved before durable build state can be opened.
  if (services.buildSessionNamespace === undefined) {
    throw new CanonicalBuildEnqueueError("build session binding was not available");
  }

  const workflowInstanceId = input.workflowInstanceId;
  const websocketUrl = createBuildSessionWebSocketUrl({
    buildAttemptId,
    publicOrigin: services.controlPlanePublicOrigin?.publicOrigin,
  });
  const proposedPayload: CanonicalBuildWorkflowPayload = {
    appId: input.appRecord.id,
    tenantId: input.appRecord.tenantId,
    actorId: input.actorId,
    ...(input.actorUsername !== undefined ? { actorUsername: input.actorUsername } : {}),
    sourceIdentity: input.sourceIdentity,
    buildAttemptId,
    buildSessionId,
    now: input.now,
    sessionExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    ...(input.beforeCommitSha !== undefined ? { beforeCommitSha: input.beforeCommitSha } : {}),
    ...(input.diagnostics !== undefined ? { diagnostics: input.diagnostics } : {}),
    ...(websocketUrl !== undefined ? { websocketUrl } : {}),
  };

  const queued = createQueuedBuildLifecycle({
    ...proposedPayload,
    eventId: createBuildAttemptTransitionEventId(buildAttemptId, "queueing"),
    workflowInstanceId,
  });

  // Durable uniqueness on (app, deploy branch, commit) selects one winner.
  const claim = await input.repository.claimCanonicalBuildSource({
    buildAttempt: queued.buildAttempt,
    buildSession: queued.buildSession,
    buildEvents: queued.buildEvents,
  });

  if (claim.role === "duplicate" || !claim.created) {
    // Recovered lifecycle: do not create another Workflow or overwrite sessions.
    // A winner retry (same workflowInstanceId) also lands here with role=winner,
    // created=false — Workflow create is skipped so retries stay idempotent.
    const recoveredWorkflowInstanceId = claim.buildAttempt.workflowInstanceId ?? workflowInstanceId;
    const recoveredPayload: CanonicalBuildWorkflowPayload = {
      appId: claim.buildAttempt.appId,
      tenantId: claim.buildAttempt.tenantId,
      actorId: input.actorId,
      ...(input.actorUsername !== undefined ? { actorUsername: input.actorUsername } : {}),
      sourceIdentity: claim.buildAttempt.sourceIdentity,
      buildAttemptId: claim.buildAttempt.id,
      buildSessionId: claim.buildSession.id,
      now: claim.buildAttempt.createdAt,
      sessionExpiresAt: claim.buildSession.expiresAt,
      ...(input.beforeCommitSha !== undefined ? { beforeCommitSha: input.beforeCommitSha } : {}),
      ...(input.diagnostics !== undefined ? { diagnostics: input.diagnostics } : {}),
      ...(claim.buildSession.websocketUrl !== undefined
        ? { websocketUrl: claim.buildSession.websocketUrl }
        : {}),
    };

    return {
      buildAttempt: claim.buildAttempt,
      buildSession: claim.buildSession,
      buildEvents: claim.buildEvents,
      workflowPayload: recoveredPayload,
      workflowInstanceId: recoveredWorkflowInstanceId,
      created: false,
      role: claim.role,
    };
  }

  const buildSessionObject = services.buildSessionNamespace.getByName(claim.buildAttempt.id);

  const claimedQueueEvent = claim.buildEvents[0];
  if (claimedQueueEvent === undefined) {
    throw new Error("canonical source claim winner is missing its queue-build event");
  }

  const queuedEvent = await persistBuildAttemptTransition({
    repository: input.repository,
    sessionObject: buildSessionObject,
    transition: "queueing",
    buildAttempt: claim.buildAttempt,
    buildSession: claim.buildSession,
    createEvent: () => claimedQueueEvent,
  });

  const workflowPayload: CanonicalBuildWorkflowPayload = {
    ...proposedPayload,
    buildAttemptId: claim.buildAttempt.id,
    buildSessionId: claim.buildSession.id,
  };

  return {
    buildAttempt: claim.buildAttempt,
    buildSession: claim.buildSession,
    buildEvents: [queuedEvent],
    workflowPayload,
    workflowInstanceId,
    created: true,
    role: "winner",
  };
}
