import {
  type App,
  type ArchiveAppRequest,
  archiveAppResponseSchema,
} from "@gda/contracts";
import { evaluateArchiveAppPolicy } from "@gda/policy";
import type { Services } from "../../compose.js";
import { type JsonResult, notFound, serviceUnavailable } from "../../api/json.js";
import type { CallerContext } from "../../identity.js";
import { withPolicyGate } from "../../policy.js";
import type { ControlPlaneRepository } from "../../platforms/repository/repository.js";
import { createId } from "../../lib.js";

const cleanupWorkflowId = (appId: string): string => `archive-app-${appId}`;

/**
 * Archives a tenant-owned app after the policy decision is durable, then starts
 * or resumes its deterministic infrastructure cleanup Workflow.
 */
export async function archiveApp(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: ArchiveAppRequest;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request, services } = input;
  const appRecord = await repository.getApp(request.appId);
  const now = new Date().toISOString();
  const policyDecision = evaluateArchiveAppPolicy({
    context: {
      decisionId: createId("policy"),
      tenantId: caller.tenantId,
      actorId: caller.actorId,
      operation: "archive_app",
      appId: request.appId,
      createdAt: now,
    },
    app: appRecord,
  });
  const gate = await withPolicyGate({ repository, decision: policyDecision });

  // Keep missing and cross-tenant app behavior indistinguishable at the API.
  if (!gate.allowed || appRecord === undefined) {
    return notFound("app was not found");
  }

  const workflow = services.archiveAppWorkflow;
  if (workflow === undefined) {
    return serviceUnavailable("app cleanup workflow is unavailable");
  }

  const workflowInstanceId = cleanupWorkflowId(appRecord.id);
  let archivedApp = appRecord;

  if (appRecord.status !== "archived") {
    const archiveCandidate: App = {
      ...appRecord,
      status: "archived",
      archivedAt: now,
      archiveCleanup: {
        status: "pending",
        workflowInstanceId,
        updatedAt: now,
      },
      capabilityGrants: appRecord.capabilityGrants.map((grant) => ({
        ...grant,
        status: "paused" as const,
      })),
      updatedAt: now,
    };
    const archived = await repository.saveAppIfActive(archiveCandidate);

    if (!archived) {
      archivedApp = await requireArchivedApp(repository, appRecord.id);
    } else {
      archivedApp = archiveCandidate;

      // Purge immediately after durable archival; the Workflow repeats this stage.
      try {
        await services.appRouteCacheInvalidator?.purgeAppRoute(archivedApp.slug);
      } catch {
        // Cleanup owns bounded retry and durable failure reporting for purge errors.
      }

      try {
        await workflow.create({ id: workflowInstanceId, params: { appId: appRecord.id } });
      } catch (error) {
        archivedApp = await recordWorkflowStartFailure({
          repository,
          app: archivedApp,
          error,
          now: new Date().toISOString(),
        });
      }
    }
  } else if (appRecord.archiveCleanup?.status === "failed") {
    try {
      if (appRecord.archiveCleanup.failedStage === "start-cleanup") {
        await workflow.create({ id: workflowInstanceId, params: { appId: appRecord.id } });
      } else {
        const instance = await workflow.get(workflowInstanceId);
        const instanceStatus = await instance.status();
        if (instanceStatus.status === "errored" || instanceStatus.status === "terminated") {
          await instance.restart();
        } else {
          throw new Error(`cleanup workflow cannot restart from ${instanceStatus.status}`);
        }
      }

      archivedApp = {
        ...appRecord,
        archiveCleanup: {
          status: "pending",
          workflowInstanceId,
          updatedAt: now,
        },
        updatedAt: now,
      };
      await repository.saveApp(archivedApp);
    } catch (error) {
      archivedApp = await recordWorkflowStartFailure({
        repository,
        app: appRecord,
        error,
        now: new Date().toISOString(),
      });
    }
  } else if (
    appRecord.archiveCleanup?.status === "pending"
    || appRecord.archiveCleanup?.status === "running"
  ) {
    try {
      const instance = await workflow.get(workflowInstanceId);
      const instanceStatus = await instance.status();
      if (instanceStatus.status === "errored" || instanceStatus.status === "terminated") {
        await instance.restart();
        archivedApp = {
          ...appRecord,
          archiveCleanup: {
            status: "pending",
            workflowInstanceId,
            updatedAt: now,
          },
          updatedAt: now,
        };
        await repository.saveApp(archivedApp);
      }
    } catch {
      // A concurrent first request may not have created the deterministic instance yet.
    }
  }

  return {
    status: 202,
    body: archiveAppResponseSchema.parse({ app: archivedApp, policyDecision }),
  };
}

async function requireArchivedApp(
  repository: ControlPlaneRepository,
  appId: string,
): Promise<App> {
  const appRecord = await repository.getApp(appId);
  if (appRecord === undefined || appRecord.status !== "archived") {
    throw new Error(`archived app was not found after lifecycle transition: ${appId}`);
  }
  return appRecord;
}

async function recordWorkflowStartFailure(input: {
  repository: ControlPlaneRepository;
  app: App;
  error: unknown;
  now: string;
}): Promise<App> {
  const failedApp: App = {
    ...input.app,
    archiveCleanup: {
      status: "failed",
      workflowInstanceId: cleanupWorkflowId(input.app.id),
      failedStage: "start-cleanup",
      error: input.error instanceof Error ? input.error.message : String(input.error),
      updatedAt: input.now,
    },
    updatedAt: input.now,
  };
  await input.repository.saveApp(failedApp);
  return failedApp;
}
