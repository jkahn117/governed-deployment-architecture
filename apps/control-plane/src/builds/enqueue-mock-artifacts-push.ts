import {
  type EnqueueMockArtifactsPushRequest,
  type MockArtifactsPushEvent,
  enqueueMockArtifactsPushResponseSchema,
} from "@gda/contracts";
import type { Services } from "../compose.js";
import { conflict, type JsonResult, forbidden, notFound, serviceUnavailable } from "../api/json.js";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import type { OperationDiagnostics } from "../diagnostics.js";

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
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request, diagnostics, services } = input;

  if (!services.mockArtifactsPushEnabled) {
    return forbidden("mock Artifacts push is disabled");
  }

  const appRecord = await repository.getApp(request.appId);

  // Tenant-ownership check: never reveal or enqueue against another tenant's app.
  if (appRecord === undefined || appRecord.tenantId !== caller.tenantId) {
    return notFound("app was not found");
  }

  if (appRecord.status !== "active") {
    return conflict("app is archived");
  }

  if (appRecord.sourceRepository === undefined) {
    return conflict("app source repository was not found");
  }

  const queue = services.artifactsPushQueue;

  if (queue === undefined) {
    return serviceUnavailable("artifacts push queue binding was not available");
  }

  const event: MockArtifactsPushEvent = {
    artifactsNamespace: appRecord.sourceRepository.artifactsNamespace,
    repositoryName: appRecord.sourceRepository.repositoryName ?? appRecord.slug,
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
