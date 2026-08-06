import { type ApproveBuildRequest, approveBuildResponseSchema } from "@gda/contracts";

import {
  conflict,
  type JsonResult,
  notFound,
  serverError,
  serviceUnavailable,
} from "../api/json.js";
import type { Services } from "../compose.js";
import type { OperationDiagnostics } from "../diagnostics.js";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

/**
 * Human approval for the governed build preview gate (ADR-0009).
 *
 * Authenticated caller (Access / dev headers) only — approveBuild is human-only
 * and structurally absent from MCP. Validates tenant ownership and durable
 * preview-ready facts on the BuildAttempt, then delivers `build-approved` to the
 * native Workflow instance handle persisted on that attempt. The instance ID is
 * an operational handle for event delivery; BuildAttempt remains canonical.
 *
 * Models/MCP cannot call this: catalog `human: true` + no MCP surface, and
 * identity is never taken from the request body.
 *
 * One gate for every template kind (static and worker-app): running status,
 * previewExpiresAt, and artifactIdentity. Worker apps do not bypass identity
 * custody or use a second approval surface.
 */
export async function approveBuild(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: ApproveBuildRequest;
  diagnostics: OperationDiagnostics;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request, diagnostics, services } = input;

  const buildAttempt = await repository.getBuildAttempt(request.buildAttemptId);

  if (buildAttempt === undefined || buildAttempt.tenantId !== caller.tenantId) {
    return notFound("build attempt was not found");
  }

  // Durable preview-ready signals (ADR-0009 / ADR-0002): open approval window plus
  // stored artifact identity. previewUrl stays optional so local/stub runs that
  // omit SANDBOX_PREVIEW_HOSTNAME can still approve after archive custody.
  if (
    buildAttempt.status !== "running" ||
    buildAttempt.previewExpiresAt === undefined ||
    buildAttempt.artifactIdentity === undefined
  ) {
    return conflict(`build attempt is not awaiting approval (status: ${buildAttempt.status})`);
  }

  const workflowInstanceId = buildAttempt.workflowInstanceId;

  if (workflowInstanceId === undefined) {
    return serverError("build attempt has no associated workflow instance");
  }

  const workflowManager = services.workflowManager;
  if (workflowManager === undefined) {
    return serviceUnavailable("canonical build workflow binding was not available");
  }
  await workflowManager.sendEvent({
    instanceId: workflowInstanceId,
    type: "build-approved",
    payload: { actorId: caller.actorId, diagnostics },
  });

  return {
    status: 200,
    body: approveBuildResponseSchema.parse({
      status: "approved",
      buildAttemptId: buildAttempt.id,
    }),
  };
}
