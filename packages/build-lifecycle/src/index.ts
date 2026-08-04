import type {
  ArtifactIdentity,
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
  BuildSourceChangeSummary,
  DiagnosticMetadata,
  SourceIdentity,
  SourceRepository,
} from "@gda/contracts";

/**
 * Pure model of the canonical build lifecycle for the prototype.
 *
 * This package constructs build-domain records, progress events, and immutable
 * source/artifact identities from facts the control plane supplies. It has no
 * side effects and touches no Cloudflare bindings, so the Workflow entrypoint and
 * the Node test suite import the same factories. Orchestration (driving the build
 * runner, persisting, writing the Durable Object, evaluating promotion policy)
 * lives in the control-plane Worker under `apps/control-plane/src/orchestrator/`.
 *
 * The surface is a set of per-stage transition factories the orchestrator
 * composes as a build actually runs: the queued lifecycle, per-stage progress and
 * failure events, terminal success/failure updates, the promotion event, the
 * immutable identity builders, and the stage vocabulary.
 */

// ---- Public lifecycle types ----

export type QueuedBuildLifecycle = {
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  buildEvents: [BuildProgressEvent];
};

// Facts needed to start a canonical build. Event ids are NOT pre-baked: progress
// events are created as stages actually run, so the count is not known up front.
// `actorId` is the caller the build is attributed to; the Workflow needs it to
// run build-promotion policy and to stamp the production Deployment (Step 3).
export type CanonicalBuildWorkflowPayload = Omit<QueuedBuildLifecycleInput, "eventId"> & {
  actorId: string;
  // Human-readable actor name for deployment/runtime metadata. Optional because
  // system-triggered queue events may only have a stable actor id.
  actorUsername?: string;
  // Real Artifacts push events carry the previous commit. The build runner uses
  // it to diff before..after after checkout; simulateSourcePush leaves it absent.
  beforeCommitSha?: string;
  // Observability-only metadata; optional for durable Workflow payload compatibility.
  diagnostics?: DiagnosticMetadata;
};

// Terminal outcome of the canonical-build Workflow (Step 3: the Workflow is now
// the live staged driver — it runs the build and promotion in the control-plane
// orchestrator, then reports the build attempt id and final status).
export type CanonicalBuildWorkflowResult = {
  buildAttemptId: string;
  status: BuildAttempt["status"];
};

// ---- Record-builder input types ----

type BuildProgressEventInput = {
  id: string;
  buildAttemptId: string;
  sequence: number;
  stage: string;
  status: BuildProgressEvent["status"];
  message: string;
  now: string;
  // Optional structured payload attached to source-change-summary events.
  sourceSummary?: BuildSourceChangeSummary;
};

type QueuedBuildLifecycleInput = {
  appId: string;
  tenantId: string;
  sourceIdentity: SourceIdentity;
  buildAttemptId: string;
  buildSessionId: string;
  eventId: string;
  now: string;
  websocketUrl?: string;
  sessionExpiresAt: string;
  workflowInstanceId?: string;
};

type BuildStageProgressInput = {
  buildAttemptId: string;
  stage: PrototypeCanonicalBuildStage;
  status: Extract<BuildProgressEvent["status"], "running" | "completed">;
  eventId: string;
  sequence: number;
  now: string;
};

type BuildStageFailureInput = {
  buildAttemptId: string;
  stage: PrototypeCanonicalBuildStage;
  eventId: string;
  sequence: number;
  message: string;
  now: string;
};

type TerminalBuildUpdateInput = {
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  now: string;
  appVersionId?: string;
  failureMessage?: string;
};

// ---- Canonical build stage vocabulary ----

export const prototypeCanonicalBuildStages = [
  {
    stage: "checkout-source",
    runningMessage: "Resolving source commit from the app repository.",
    completedMessage: "Source commit resolved from the app repository.",
  },
  {
    stage: "source-change-policy",
    runningMessage: "Checking changed source paths against the app template policy.",
    completedMessage: "Changed source paths are allowed for this app template.",
  },
  {
    stage: "validate-template",
    runningMessage: "Validating source tree against the app template contract.",
    completedMessage: "Source tree matched the app template contract.",
  },
  {
    stage: "install-dependencies",
    runningMessage: "Installing template dependencies in the build sandbox.",
    completedMessage: "Template dependencies installed in the build sandbox.",
  },
  {
    stage: "run-build",
    runningMessage: "Running the canonical static app build.",
    completedMessage: "Canonical static app build completed.",
  },
  {
    stage: "publish-artifact",
    runningMessage: "Recording built output as a canonical artifact.",
    completedMessage: "Built output recorded as the canonical artifact identity.",
  },
  // Build-phase gate (not a runner stage): contract check before serve-preview.
  // Surfaces a progress event only on failure; pass is silent.
  {
    stage: "validate-artifact-contract",
    runningMessage: "Checking built output against the template artifact contract.",
    completedMessage: "Built output satisfies the template artifact contract.",
  },
  // Preview server in the sandbox for human review before promotion.
  {
    stage: "serve-preview",
    runningMessage: "Starting preview server in the build sandbox.",
    completedMessage: "Preview server is running. Preview URL is now available.",
  },
] as const;

export type PrototypeCanonicalBuildStage = typeof prototypeCanonicalBuildStages[number]["stage"];

// ---- Immutable identity builders ----

// Converts a simulated/real push into the immutable source identity for audit records.
// The source repository must have a repositoryName (always set after preparation);
// this throws if it's missing so the gap is visible rather than silently recording undefined.
export function createSourceIdentity(input: {
  sourceRepository: SourceRepository;
  pushedRef: string;
  commitSha: string;
}): SourceIdentity {
  const { repositoryName } = input.sourceRepository;
  if (repositoryName === undefined) {
    throw new Error("source repository name is required to create a source identity");
  }
  return {
    artifactsNamespace: input.sourceRepository.artifactsNamespace,
    repositoryName,
    ref: input.pushedRef,
    commitSha: input.commitSha,
    deployBranch: input.sourceRepository.deployBranch,
  };
}

// Records the built output as the immutable artifact identity. The manifest hash
// comes from the build runner (a hash of the produced output tree), so the
// identity reflects what was actually built rather than a placeholder.
export function createArtifactIdentity(input: {
  sourceIdentity: SourceIdentity;
  templateId: string;
  templateVersionId: string;
  manifestHash: string;
}): ArtifactIdentity {
  return {
    artifactsNamespace: input.sourceIdentity.artifactsNamespace,
    repositoryName: input.sourceIdentity.repositoryName,
    ref: input.sourceIdentity.ref,
    commitSha: input.sourceIdentity.commitSha,
    manifestHash: input.manifestHash,
    templateId: input.templateId,
    templateVersionId: input.templateVersionId,
  };
}

// ---- Per-stage lifecycle factories ----

// Creates the initial records the orchestrator persists when a build is accepted:
// a queued attempt, an open build session, and the queue-build progress event.
export function createQueuedBuildLifecycle(input: QueuedBuildLifecycleInput): QueuedBuildLifecycle {
  const buildAttempt: BuildAttempt = {
    id: input.buildAttemptId,
    appId: input.appId,
    tenantId: input.tenantId,
    sourceIdentity: input.sourceIdentity,
    status: "queued",
    buildSessionId: input.buildSessionId,
    createdAt: input.now,
  };

  if (input.workflowInstanceId !== undefined) {
    buildAttempt.workflowInstanceId = input.workflowInstanceId;
  }

  const buildSession: BuildSession = {
    id: input.buildSessionId,
    buildAttemptId: input.buildAttemptId,
    status: "open",
    expiresAt: input.sessionExpiresAt,
  };

  if (input.websocketUrl !== undefined) {
    buildSession.websocketUrl = input.websocketUrl;
  }
  const acceptedEvent = createBuildProgressEvent({
    id: input.eventId,
    buildAttemptId: input.buildAttemptId,
    sequence: 0,
    stage: "queue-build",
    status: "completed",
    message: "Build accepted for the pushed source commit.",
    now: input.now,
  });

  return {
    buildAttempt,
    buildSession,
    buildEvents: [acceptedEvent],
  };
}

// Records the named transition from accepted queue work to active execution.
export function createBuildRunningEvent(input: {
  id: string;
  buildAttemptId: string;
  sequence: number;
  now: string;
}): BuildProgressEvent {
  return createBuildProgressEvent({
    id: input.id,
    buildAttemptId: input.buildAttemptId,
    sequence: input.sequence,
    stage: "start-build",
    status: "running",
    message: "Canonical build execution started.",
    now: input.now,
  });
}

// Emits user-facing progress (running/completed) for one canonical build stage.
export function createBuildStageProgressEvent(input: BuildStageProgressInput): BuildProgressEvent {
  const stage = findStage(input.stage);

  return createBuildProgressEvent({
    id: input.eventId,
    buildAttemptId: input.buildAttemptId,
    sequence: input.sequence,
    stage: input.stage,
    status: input.status,
    message: input.status === "running" ? stage.runningMessage : stage.completedMessage,
    now: input.now,
  });
}

// Emits a failed progress event for the stage a build runner stopped on.
export function createBuildStageFailureEvent(input: BuildStageFailureInput): BuildProgressEvent {
  // Confirm the stage is part of the known vocabulary before recording failure.
  findStage(input.stage);

  return createBuildProgressEvent({
    id: input.eventId,
    buildAttemptId: input.buildAttemptId,
    sequence: input.sequence,
    stage: input.stage,
    status: "failed",
    message: input.message,
    now: input.now,
  });
}

// Marks the build and build session terminal after a successful canonical build.
export function createSuccessfulBuildUpdate(input: TerminalBuildUpdateInput): {
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
} {
  const buildAttempt: BuildAttempt = {
    ...input.buildAttempt,
    status: "succeeded",
    finishedAt: input.now,
  };

  if (input.appVersionId !== undefined) {
    buildAttempt.appVersionId = input.appVersionId;
  }

  return {
    buildAttempt,
    buildSession: {
      ...input.buildSession,
      status: "closed",
    },
  };
}

// Marks the build and build session terminal after a failed canonical build.
export function createFailedBuildUpdate(input: TerminalBuildUpdateInput): {
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
} {
  const buildAttempt: BuildAttempt = {
    ...input.buildAttempt,
    status: "failed",
    finishedAt: input.now,
  };

  if (input.failureMessage !== undefined) {
    buildAttempt.failureMessage = input.failureMessage;
  }

  return {
    buildAttempt,
    buildSession: {
      ...input.buildSession,
      status: "closed",
    },
  };
}

// Emits a terminal failure progress event so the live event stream always shows
// why a build ended — covering promotion, deploy, policy-deny, approval-timeout,
// and unexpected Workflow errors, not just executable build-stage failures. The
// stage label defaults to "build-failed" because these failures are not tied to
// a specific executable stage in the build runner's stage vocabulary.
export function createTerminalFailureEvent(input: {
  id: string;
  buildAttemptId: string;
  sequence: number;
  message: string;
  now: string;
  stage?: string;
}): BuildProgressEvent {
  return createBuildProgressEvent({
    id: input.id,
    buildAttemptId: input.buildAttemptId,
    sequence: input.sequence,
    stage: input.stage ?? "build-failed",
    status: "failed",
    message: input.message,
    now: input.now,
  });
}

// Appends the production promotion feedback after policy allows deployment writes.
export function createPromotionCompletedEvent(input: {
  id: string;
  buildAttemptId: string;
  sequence: number;
  now: string;
}): BuildProgressEvent {
  return createBuildProgressEvent({
    id: input.id,
    buildAttemptId: input.buildAttemptId,
    sequence: input.sequence,
    stage: "promote-production",
    status: "completed",
    message: "App version promoted to the prototype production target.",
    now: input.now,
  });
}

// Signals that the build sandbox is serving the built output and is awaiting
// human approval. The previewUrl is persisted on the BuildAttempt record by
// the orchestrator; this event is the in-stream notification for dashboard
// clients polling the build session. The message embeds the URL for display.
export function createPreviewReadyEvent(input: {
  id: string;
  buildAttemptId: string;
  sequence: number;
  previewUrl: string;
  now: string;
}): BuildProgressEvent {
  return createBuildProgressEvent({
    id: input.id,
    buildAttemptId: input.buildAttemptId,
    sequence: input.sequence,
    stage: "preview-ready",
    status: "completed",
    message: `Build preview is ready. Review it at: ${input.previewUrl}`,
    now: input.now,
  });
}

// Emits a structured summary of what changed in this build's source diff.
// Emitted after source-change policy passes so reviewers see the file list on the
// approval page. The stage name "source-change-summary" is outside the executable
// stage vocabulary (no running/completed variants) — it carries only the
// structured payload and a human message; it never fails.
export function createSourceChangeSummaryEvent(input: {
  id: string;
  buildAttemptId: string;
  sequence: number;
  now: string;
  sourceSummary: BuildSourceChangeSummary;
}): BuildProgressEvent {
  const { filesChanged, kind } = input.sourceSummary;
  const message =
    kind === "template-baseline"
      ? "Building from template baseline — no source diff available."
      : `Source diff: ${filesChanged} file${filesChanged !== 1 ? "s" : ""} changed.`;

  return createBuildProgressEvent({
    id: input.id,
    buildAttemptId: input.buildAttemptId,
    sequence: input.sequence,
    stage: "source-change-summary",
    status: "completed",
    message,
    now: input.now,
    sourceSummary: input.sourceSummary,
  });
}

// ---- Internal helpers ----

// Looks up the stage descriptor, throwing on an unknown stage to fail loudly.
function findStage(stage: PrototypeCanonicalBuildStage): typeof prototypeCanonicalBuildStages[number] {
  const descriptor = prototypeCanonicalBuildStages.find((candidate) => candidate.stage === stage);

  if (descriptor === undefined) {
    throw new Error(`unknown prototype build stage: ${stage}`);
  }

  return descriptor;
}

// Builds one persisted progress event without coupling callers to schema details.
function createBuildProgressEvent(input: BuildProgressEventInput): BuildProgressEvent {
  const event: BuildProgressEvent = {
    id: input.id,
    buildAttemptId: input.buildAttemptId,
    sequence: input.sequence,
    stage: input.stage,
    status: input.status,
    message: input.message,
    createdAt: input.now,
  };

  if (input.sourceSummary !== undefined) {
    event.sourceSummary = input.sourceSummary;
  }

  return event;
}
