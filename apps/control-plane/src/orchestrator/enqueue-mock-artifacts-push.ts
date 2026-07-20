import {
  type EnqueueMockArtifactsPushRequest,
  type MockArtifactsPushEvent,
  enqueueMockArtifactsPushResponseSchema,
} from "@gda/contracts";
import { getArtifactsPushQueue } from "../bindings.js";
import { conflict, type JsonResult, forbidden, notFound, serviceUnavailable } from "../http/json.js";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";
import type { OperationDiagnostics } from "../util/diagnostics.js";
import { isRecord } from "../util/records.js";

/**
 * Mock Artifacts push handler.
 *
 * SHIM(artifacts-local-smoke): local and deterministic smoke runs can publish a
 * mock of the push event a real Artifacts commit emits. It enqueues onto the
 * same queue the orchestrator consumes, so the rest of the build flow is
 * exercised end to end without requiring a live Git push.
 */
export async function enqueueMockArtifactsPush(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: EnqueueMockArtifactsPushRequest;
  diagnostics: OperationDiagnostics;
  env: unknown;
}): Promise<JsonResult> {
  const { repository, caller, request, diagnostics, env } = input;

  if (!isMockArtifactsPushEnabled(env)) {
    return forbidden("mock Artifacts push is disabled");
  }

  const appRecord = await repository.getApp(request.appId);

  // Tenant-ownership check: never reveal or enqueue against another tenant's app.
  if (appRecord === undefined || appRecord.tenantId !== caller.tenantId) {
    return notFound("app was not found");
  }

  if (appRecord.sourceRepository === undefined) {
    return conflict("app source repository was not found");
  }

  const queue = getArtifactsPushQueue(env);

  if (queue === undefined) {
    return serviceUnavailable("artifacts push queue binding was not available");
  }

  const event: MockArtifactsPushEvent = {
    artifactsNamespace: appRecord.sourceRepository.artifactsNamespace,
    repositoryName: appRecord.sourceRepository.repositoryName,
    pushedRef: request.pushedRef ?? `refs/heads/${appRecord.sourceRepository.deployBranch}`,
    commitSha: request.commitSha,
    changedPaths: request.changedPaths,
    sourceRepositorySizeBytes: request.sourceRepositorySizeBytes,
    diagnostics,
  };

  await queue.send(event);

  return {
    status: 202,
    body: enqueueMockArtifactsPushResponseSchema.parse({ queued: true, event }),
  };
}

// Dev flag for the mock push shim. Real Artifacts events do not use this route.
function isMockArtifactsPushEnabled(env: unknown): boolean {
  return isRecord(env) && env["ENABLE_MOCK_ARTIFACTS_PUSH"] === "true";
}
