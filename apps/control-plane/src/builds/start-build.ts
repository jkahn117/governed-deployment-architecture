import { type SimulateSourcePushRequest, simulateSourcePushResponseSchema } from "@gda/contracts";
import { createSourceIdentity } from "@gda/build-lifecycle";
import { evaluateSourceChangePolicy } from "@gda/policy";
import { templateVersions, templates } from "@gda/template-registry";
import { prototypeQuotaLimits } from "../config.js";
import type { CallerContext } from "../identity.js";
import { conflict, type JsonResult, forbidden, notFound, serverError, serviceUnavailable } from "../api/json.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import type { OperationDiagnostics } from "../diagnostics.js";
import { createId } from "../lib.js";
import type { Services } from "../compose.js";
import { CanonicalBuildEnqueueError, enqueueCanonicalBuild } from "./enqueue-build.js";

/**
 * Governed source-push entrypoint: policy-gates the change synchronously, then
 * persists queued lifecycle state and hands off to the canonical-build Workflow.
 */
export async function simulateSourcePush(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: SimulateSourcePushRequest;
  diagnostics: OperationDiagnostics;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request, diagnostics, services } = input;
  const appRecord = await repository.getApp(request.appId);

  if (appRecord === undefined) {
    return notFound("app was not found");
  }

  const template = templates.find((candidate) => candidate.id === appRecord.templateId);
  const templateVersion = templateVersions.find(
    (candidate) => candidate.id === appRecord.templateVersionId,
  );

  if (template === undefined || templateVersion === undefined) {
    return serverError("app template metadata was not found");
  }

  const now = new Date().toISOString();
  const sourceChangePolicyDecision = evaluateSourceChangePolicy({
    context: {
      decisionId: createId("policy"),
      tenantId: caller.tenantId,
      actorId: caller.actorId,
      operation: "simulateSourcePush.sourceChange",
      appId: request.appId,
      createdAt: now,
    },
    app: appRecord,
    template,
    templateVersion,
    changedPaths: request.changedPaths,
    pushedRef: request.pushedRef,
    quotaLimits: prototypeQuotaLimits,
    quotaUsage: {
      sourceRepositorySizeBytes: request.sourceRepositorySizeBytes,
    },
  });

  await repository.savePolicyDecision(sourceChangePolicyDecision);

  if (sourceChangePolicyDecision.decision === "deny") {
    return forbidden("policy denied simulateSourcePush source change", {
      policyDecision: sourceChangePolicyDecision,
    });
  }

  if (appRecord.sourceRepository === undefined) {
    return conflict("app source repository was not found");
  }

  const sourceIdentity = createSourceIdentity({
    sourceRepository: appRecord.sourceRepository,
    pushedRef: request.pushedRef,
    commitSha: request.commitSha,
  });
  const existingBuildAttempt = await repository.getBuildAttemptBySource({
    appId: appRecord.id,
    deployBranch: sourceIdentity.deployBranch,
    commitSha: sourceIdentity.commitSha,
  });

  if (existingBuildAttempt?.buildSessionId !== undefined) {
    const existingBuildSession = await repository.getBuildSession(existingBuildAttempt.buildSessionId);

    if (existingBuildSession !== undefined) {
      const existingBuildEvents = await repository.listBuildProgressEvents(existingBuildAttempt.id);

      return {
        status: 202,
        body: simulateSourcePushResponseSchema.parse({
          status: "pending",
          buildAttempt: existingBuildAttempt,
          buildSession: existingBuildSession,
          buildEvents: existingBuildEvents,
          sourceChangePolicyDecision,
        }),
      };
    }
  }

  const actorUsername = deriveActorUsername(caller);

  try {
    const queued = await enqueueCanonicalBuild({
      services,
      repository,
      appRecord,
      actorId: caller.actorId,
      ...(actorUsername !== undefined ? { actorUsername } : {}),
      sourceIdentity,
      diagnostics,
      now,
    });

    return {
      status: 202,
      body: simulateSourcePushResponseSchema.parse({
        status: "pending",
        buildAttempt: queued.buildAttempt,
        buildSession: queued.buildSession,
        buildEvents: queued.buildEvents,
        sourceChangePolicyDecision,
      }),
    };
  } catch (error: unknown) {
    if (error instanceof CanonicalBuildEnqueueError) {
      // CanonicalBuildEnqueueError.status is fixed at 503 (missing build binding).
      return serviceUnavailable(error.message);
    }

    throw error;
  }
}

// Uses the verified/dev email local-part for readable runtime metadata while
// keeping actorId as the stable policy identity elsewhere.
function deriveActorUsername(caller: CallerContext): string | undefined {
  if (caller.email === undefined) {
    return undefined;
  }

  const localPart = caller.email.split("@")[0];

  return localPart === undefined || localPart.length === 0 ? undefined : localPart;
}
