import { createSourceIdentity } from "@gda/build-lifecycle";
import {
  type ArtifactsRepoPushedEvent,
  GIT_ZERO_COMMIT_SHA,
  artifactsRepoPushedEventSchema,
} from "@gda/contracts";

import type { Services } from "../compose.js";
import {
  createBoundaryDiagnostics,
  readDiagnosticsFromArtifactsMetadata,
  type OperationDiagnostics,
} from "../diagnostics.js";
import { logger } from "../lib.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import { enqueueCanonicalBuild, type EnqueuedCanonicalBuild } from "./enqueue-build.js";

/**
 * Direct Artifacts push intake (ADR-0009).
 *
 * Validates the direct-event contract, resolves the managed app and deploy
 * branch, and atomically claims one canonical BuildAttempt before checkout.
 * Rejected inputs create no durable attempt and must not start tenant execution.
 *
 * Git author/committer metadata is untrusted and never becomes actor identity.
 * Push intake attributes audit records to a stable control-plane system actor.
 */

/** Stable system actor for Artifacts push intake audit records. */
export const ARTIFACTS_PUSH_INTAKE_ACTOR_ID = "actor-artifacts-push-intake";

const log = logger.withComponent("direct-artifacts-push");

export type DirectArtifactsPushRejectionReason =
  | "invalid-event"
  | "unmanaged-repository"
  | "archived-app"
  | "missing-source-repository"
  | "unsupported-ref"
  | "non-deploy-branch"
  | "deleted-ref";

export type AcceptDirectArtifactsPushResult =
  | {
      status: "accepted";
      enqueued: EnqueuedCanonicalBuild;
      diagnostics: OperationDiagnostics;
    }
  | {
      status: "duplicate";
      enqueued: EnqueuedCanonicalBuild;
      diagnostics: OperationDiagnostics;
    }
  | {
      status: "rejected";
      reason: DirectArtifactsPushRejectionReason;
      detail?: string;
    };

/**
 * Parses and validates a direct Artifacts push payload.
 * Returns the typed event or a rejection reason without creating state.
 */
export function parseDirectArtifactsPushEvent(
  value: unknown,
):
  | { ok: true; event: ArtifactsRepoPushedEvent }
  | { ok: false; reason: "invalid-event"; detail: string } {
  const parsed = artifactsRepoPushedEventSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid-event",
      detail: parsed.error.message,
    };
  }
  return { ok: true, event: parsed.data };
}

/**
 * True when the ref is a branch ref (`refs/heads/...`). Tags and other refs are rejected.
 */
export function isBranchRef(ref: string): boolean {
  return ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length;
}

/** Branch name from a full branch ref, or undefined when not a branch ref. */
export function branchNameFromRef(ref: string): string | undefined {
  if (!isBranchRef(ref)) {
    return undefined;
  }
  return ref.slice("refs/heads/".length);
}

/**
 * Accepts a direct Artifacts push into governed build intake.
 *
 * On success (or recoverable duplicate), returns the claimed BuildAttempt.
 * On rejection, creates no BuildAttempt and performs no checkout.
 *
 * `workflowInstanceId` from the native Workflow event is the operational handle;
 * the optional payload `id` is diagnostics only.
 */
export async function acceptDirectArtifactsPush(input: {
  repository: ControlPlaneRepository;
  services: Services;
  event: unknown;
  /**
   * Native Workflow instance ID from WorkflowEvent.instanceId when the direct
   * trigger starts the instance. Persisted as workflowInstanceId on the attempt.
   */
  nativeWorkflowInstanceId: string;
  now?: string;
}): Promise<AcceptDirectArtifactsPushResult> {
  const parsed = parseDirectArtifactsPushEvent(input.event);
  if (!parsed.ok) {
    return { status: "rejected", reason: parsed.reason, detail: parsed.detail };
  }

  const event = parsed.event;
  const diagnostics = createBoundaryDiagnostics({
    diagnostics: readDiagnosticsFromArtifactsMetadata(event.metadata),
  });
  const eventLog = log.child({ correlationId: diagnostics.correlationId });

  const after = event.payload.after;
  if (after === GIT_ZERO_COMMIT_SHA) {
    eventLog.info("rejecting Artifacts push with deleted or zero after commit");
    return { status: "rejected", reason: "deleted-ref" };
  }

  if (!isBranchRef(event.payload.ref)) {
    eventLog.info(`rejecting Artifacts push for unsupported ref ${event.payload.ref}`);
    return { status: "rejected", reason: "unsupported-ref" };
  }

  const branch = branchNameFromRef(event.payload.ref);
  if (branch === undefined) {
    return { status: "rejected", reason: "unsupported-ref" };
  }

  const appRecord = await input.repository.getAppBySourceRepository({
    artifactsNamespace: event.source.namespace,
    repositoryName: event.source.repoName,
  });

  if (appRecord === undefined) {
    eventLog.warn(
      `rejecting Artifacts push for unmanaged repo ${event.source.namespace}/${event.source.repoName}`,
    );
    return { status: "rejected", reason: "unmanaged-repository" };
  }

  if (appRecord.status !== "active") {
    eventLog.info(`rejecting Artifacts push for archived app ${appRecord.id}`);
    return { status: "rejected", reason: "archived-app" };
  }

  if (appRecord.sourceRepository === undefined) {
    eventLog.warn(`rejecting Artifacts push: app ${appRecord.id} has no source repository`);
    return { status: "rejected", reason: "missing-source-repository" };
  }

  if (branch !== appRecord.sourceRepository.deployBranch) {
    eventLog.info(
      `rejecting Artifacts push for non-deploy branch ${branch} (deploy=${appRecord.sourceRepository.deployBranch})`,
    );
    return { status: "rejected", reason: "non-deploy-branch" };
  }

  // before may be all-zero for a valid initial push; after is already validated.
  const sourceIdentity = createSourceIdentity({
    sourceRepository: appRecord.sourceRepository,
    pushedRef: event.payload.ref,
    commitSha: after,
  });

  const enqueued = await enqueueCanonicalBuild({
    services: input.services,
    repository: input.repository,
    appRecord,
    // System actor only — never Git author/committer metadata.
    actorId: ARTIFACTS_PUSH_INTAKE_ACTOR_ID,
    sourceIdentity,
    beforeCommitSha: event.payload.before,
    diagnostics,
    now: input.now ?? new Date().toISOString(),
    workflowInstanceId: input.nativeWorkflowInstanceId,
  });

  if (enqueued.role === "duplicate" || !enqueued.created) {
    eventLog.info(`duplicate Artifacts push recovered canonical build ${enqueued.buildAttempt.id}`);
    return { status: "duplicate", enqueued, diagnostics };
  }

  return { status: "accepted", enqueued, diagnostics };
}
