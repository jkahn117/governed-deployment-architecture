import {
  type ApproveBuildRequest,
  approveBuildResponseSchema,
} from "@gda/contracts";
import type { Services } from "../compose.js";
import type { CallerContext } from "../identity.js";
import { conflict, type JsonResult, notFound, serverError, serviceUnavailable } from "../api/json.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import type { OperationDiagnostics } from "../diagnostics.js";

/**
 * Approval service for the governed build preview gate.
 *
 * Validates that the build attempt exists and belongs to the caller's tenant,
 * then sends the "build-approved" event to the running Workflow instance so
 * waitForEvent resolves and the promotion step executes.
 *
 * The LLM must never call this — identity is resolved server-side from the
 * Cloudflare Access token (or dev headers), ensuring only a verified human
 * actor can advance a build to production.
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

  // Only builds awaiting approval (i.e., running with an open preview window) can
  // be approved. Local prototype runs may skip exposing an actual preview URL when
  // SANDBOX_PREVIEW_HOSTNAME is unset, so the window timestamp is the gate marker.
  if (buildAttempt.status !== "running" || buildAttempt.previewExpiresAt === undefined) {
    return conflict(`build attempt is not awaiting approval (status: ${buildAttempt.status})`);
  }

  const workflowInstanceId = buildAttempt.workflowInstanceId;

  if (workflowInstanceId === undefined) {
    return serverError("build attempt has no associated workflow instance");
  }

  const workflow = services.canonicalBuildWorkflow;

  if (workflow === undefined) {
    return serviceUnavailable("canonical build workflow binding was not available");
  }

  // Send the approval event to the waiting Workflow instance. The Workflow's
  // waitForEvent("build-approved") will resolve and the promotion step will run.
  const instance = await workflow.get(workflowInstanceId);
  await instance.sendEvent({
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
