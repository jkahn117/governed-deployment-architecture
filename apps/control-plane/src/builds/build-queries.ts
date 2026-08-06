import {
  type AppVersionListItem,
  type FindBuildAttemptBySourceRequest,
  type GetBuildSessionSnapshotRequest,
  type GetCurrentBuildForAppRequest,
  type ListAppPolicyDecisionsRequest,
  type ListAppVersionsRequest,
  findBuildAttemptBySourceResponseSchema,
  getBuildSessionSnapshotResponseSchema,
  getCurrentBuildForAppResponseSchema,
  listAppPolicyDecisionsResponseSchema,
  listAppVersionsResponseSchema,
} from "@gda/contracts";

import { type JsonResult, notFound, serviceUnavailable } from "../api/json.js";
import { type Services, resolveBuildSession } from "../compose.js";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

/**
 * Read-side build queries for the Build Orchestrator.
 *
 * These expose build status to clients: durable build records from the
 * repository, and transient replayable progress from the Durable Object build
 * session. They never mutate state.
 */

// Lets clients discover the event-created build attempt after pushing source.
export async function findBuildAttemptBySource(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: FindBuildAttemptBySourceRequest;
}): Promise<JsonResult> {
  const { repository, caller, request } = input;
  const appRecord = await repository.getApp(request.appId);

  if (appRecord === undefined || appRecord.tenantId !== caller.tenantId) {
    return notFound("app was not found");
  }

  const buildAttempt = await repository.getBuildAttemptBySource({
    appId: request.appId,
    deployBranch: request.deployBranch,
    commitSha: request.commitSha,
  });
  const buildSession =
    buildAttempt?.buildSessionId === undefined
      ? undefined
      : await repository.getBuildSession(buildAttempt.buildSessionId);
  const buildEvents =
    buildAttempt === undefined ? [] : await repository.listBuildProgressEvents(buildAttempt.id);

  return {
    status: 200,
    body: findBuildAttemptBySourceResponseSchema.parse({
      buildAttempt,
      buildSession,
      buildEvents,
    }),
  };
}

// Discovers the current build for an app by app id alone, so the dashboard can
// bootstrap and refresh build status without knowing the pushed commit SHA. It
// validates tenant ownership, then returns the newest build attempt by
// `createdAt` with its durable session record and progress events, in the same
// shape as findBuildAttemptBySource / getBuildSessionSnapshot.
export async function getCurrentBuildForApp(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: GetCurrentBuildForAppRequest;
}): Promise<JsonResult> {
  const { repository, caller, request } = input;
  const appRecord = await repository.getApp(request.appId);

  if (appRecord === undefined || appRecord.tenantId !== caller.tenantId) {
    return notFound("app was not found");
  }

  const buildAttempt = await repository.getCurrentBuildForApp(request.appId);
  const buildSession =
    buildAttempt?.buildSessionId === undefined
      ? undefined
      : await repository.getBuildSession(buildAttempt.buildSessionId);
  const buildEvents =
    buildAttempt === undefined ? [] : await repository.listBuildProgressEvents(buildAttempt.id);

  return {
    status: 200,
    body: getCurrentBuildForAppResponseSchema.parse({
      buildAttempt,
      buildSession,
      buildEvents,
    }),
  };
}

// Returns the last 20 policy decisions for an app, newest-first. Dashboard-only
// governance audit read: validates tenant ownership then queries the repository.
export async function listAppPolicyDecisions(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: ListAppPolicyDecisionsRequest;
}): Promise<JsonResult> {
  const { repository, caller, request } = input;
  const appRecord = await repository.getApp(request.appId);

  if (appRecord === undefined || appRecord.tenantId !== caller.tenantId) {
    return notFound("app was not found");
  }

  const policyDecisions = await repository.listPolicyDecisionsForApp(request.appId, 20);

  return {
    status: 200,
    body: listAppPolicyDecisionsResponseSchema.parse({ policyDecisions }),
  };
}

// Lists retained AppVersions for the Diff tab (newest-first). Joins each version
// to the path-level source-change summary from its producing build when present.
// Read-only; tenant ownership is enforced before any repository reads.
export async function listAppVersions(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: ListAppVersionsRequest;
}): Promise<JsonResult> {
  const { repository, caller, request } = input;
  const appRecord = await repository.getApp(request.appId);

  if (appRecord === undefined || appRecord.tenantId !== caller.tenantId) {
    return notFound("app was not found");
  }

  // Default matches maxRetainedAppVersionsPerApp so the Diff tab sees full quota.
  const limit = request.limit ?? 20;
  const appVersions = await repository.listAppVersionsForApp(request.appId, limit);
  const latestDeployment = await repository.getLatestDeploymentForApp(request.appId);

  const versions: AppVersionListItem[] = [];
  for (const appVersion of appVersions) {
    const buildEvents = await repository.listBuildProgressEvents(appVersion.buildAttemptId);
    const sourceSummary = buildEvents.find(
      (event) => event.stage === "source-change-summary",
    )?.sourceSummary;

    versions.push({
      appVersion,
      ...(sourceSummary !== undefined ? { sourceSummary } : {}),
    });
  }

  return {
    status: 200,
    body: listAppVersionsResponseSchema.parse({
      versions,
      ...(latestDeployment !== undefined
        ? { activeAppVersionId: latestDeployment.appVersionId }
        : {}),
    }),
  };
}

// Replays transient build-session progress from the Durable Object by build attempt id.
// Also returns the BuildAttempt so callers get previewUrl and status in one round-trip.
export async function getBuildSessionSnapshot(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: GetBuildSessionSnapshotRequest;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request, services } = input;
  const buildAttempt = await repository.getBuildAttempt(request.buildAttemptId);

  if (buildAttempt === undefined || buildAttempt.tenantId !== caller.tenantId) {
    return notFound("build attempt was not found");
  }

  const buildSession = resolveBuildSession(services, { buildAttemptId: request.buildAttemptId });

  if (buildSession === undefined) {
    return serviceUnavailable("build session binding was not available");
  }

  const snapshot = await buildSession.getSnapshot();

  return {
    status: 200,
    body: getBuildSessionSnapshotResponseSchema.parse({ ...snapshot, buildAttempt }),
  };
}
