import {
  type CanonicalBuildWorkflowPayload,
  createQueuedBuildLifecycle,
} from "@gda/build-lifecycle";
import type { App, BuildAttempt, BuildProgressEvent, BuildSession, SourceIdentity } from "@gda/contracts";
import type { Services } from "../compose.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import type { OperationDiagnostics } from "../diagnostics.js";
import { createId } from "../lib.js";
import {
  createBuildSessionWebSocketUrl,
  createCanonicalBuildWorkflowInstanceId,
} from "./identities.js";
import {
  createBuildAttemptTransitionEventId,
  persistBuildAttemptTransition,
} from "./build-attempt-transition.js";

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
};

/**
 * Creates the queued build records, opens the live build session, and starts the
 * canonical-build Workflow. This keeps both push entrypoints on one handoff path.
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
}): Promise<EnqueuedCanonicalBuild> {
  const { services } = input;
  const buildAttemptId = createId("build");
  const buildSessionId = createId("build_session");

  // Workflow and session namespace are optional on Services (absent in dev/test).
  if (services.canonicalBuildWorkflow === undefined) {
    throw new CanonicalBuildEnqueueError("canonical build workflow binding was not available");
  }

  if (services.buildSessionNamespace === undefined) {
    throw new CanonicalBuildEnqueueError("build session binding was not available");
  }

  const workflowInstanceId = createCanonicalBuildWorkflowInstanceId({
    appId: input.appRecord.id,
    commitSha: input.sourceIdentity.commitSha,
  });
  const websocketUrl = createBuildSessionWebSocketUrl({
    buildAttemptId,
    publicOrigin: services.controlPlanePublicOrigin?.publicOrigin,
  });
  const workflowPayload: CanonicalBuildWorkflowPayload = {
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
    ...workflowPayload,
    eventId: createBuildAttemptTransitionEventId(buildAttemptId, "queueing"),
    workflowInstanceId,
  });
  const buildSessionObject = services.buildSessionNamespace.getByName(buildAttemptId);

  const queuedEvent = await persistBuildAttemptTransition({
    repository: input.repository,
    sessionObject: buildSessionObject,
    transition: "queueing",
    buildAttempt: queued.buildAttempt,
    buildSession: queued.buildSession,
    createEvent: () => queued.buildEvents[0],
  });

  await services.canonicalBuildWorkflow.create({ id: workflowInstanceId, params: workflowPayload });

  return {
    buildAttempt: queued.buildAttempt,
    buildSession: queued.buildSession,
    buildEvents: [queuedEvent],
    workflowPayload,
    workflowInstanceId,
  };
}
