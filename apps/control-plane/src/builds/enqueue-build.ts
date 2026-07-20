import {
  type CanonicalBuildWorkflowPayload,
  createQueuedBuildLifecycle,
} from "@gda/build-lifecycle";
import type { App, BuildAttempt, BuildProgressEvent, BuildSession, SourceIdentity } from "@gda/contracts";
import {
  getBuildSessionNamespace,
  getCanonicalBuildWorkflow,
  getControlPlanePublicOriginConfig,
} from "../bindings.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";
import type { OperationDiagnostics } from "../util/diagnostics.js";
import { createId } from "../util/ids.js";
import {
  createBuildSessionWebSocketUrl,
  createCanonicalBuildWorkflowInstanceId,
} from "../orchestrator/identities.js";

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
  repository: ControlPlaneRepository;
  env: unknown;
  appRecord: App;
  actorId: string;
  actorUsername?: string;
  sourceIdentity: SourceIdentity;
  beforeCommitSha?: string;
  diagnostics?: OperationDiagnostics;
  now: string;
}): Promise<EnqueuedCanonicalBuild> {
  const buildAttemptId = createId("build");
  const buildSessionId = createId("build_session");
  const workflow = getCanonicalBuildWorkflow(input.env);
  const buildSessionNamespace = getBuildSessionNamespace(input.env);
  const controlPlanePublicOriginConfig = getControlPlanePublicOriginConfig(input.env);

  if (workflow === undefined) {
    throw new CanonicalBuildEnqueueError("canonical build workflow binding was not available");
  }

  if (buildSessionNamespace === undefined) {
    throw new CanonicalBuildEnqueueError("build session binding was not available");
  }

  const workflowInstanceId = createCanonicalBuildWorkflowInstanceId({
    appId: input.appRecord.id,
    commitSha: input.sourceIdentity.commitSha,
  });
  const websocketUrl = createBuildSessionWebSocketUrl({
    buildAttemptId,
    publicOrigin: controlPlanePublicOriginConfig?.publicOrigin,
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
    eventId: createId("build_event"),
    workflowInstanceId,
  });
  const buildSessionObject = buildSessionNamespace.getByName(buildAttemptId);

  await input.repository.saveBuildAttempt(queued.buildAttempt);
  await input.repository.saveBuildSession(queued.buildSession);
  await input.repository.saveBuildProgressEvents(queued.buildEvents);
  await buildSessionObject.setBuildAttempt(queued.buildAttempt);
  await buildSessionObject.setSession(queued.buildSession);
  await buildSessionObject.appendEvents(queued.buildEvents);

  await workflow.create({ id: workflowInstanceId, params: workflowPayload });

  return {
    buildAttempt: queued.buildAttempt,
    buildSession: queued.buildSession,
    buildEvents: queued.buildEvents,
    workflowPayload,
    workflowInstanceId,
  };
}
