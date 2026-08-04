import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepEvent } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type {
  CanonicalBuildWorkflowPayload,
  CanonicalBuildWorkflowResult,
} from "@gda/build-lifecycle";
import { logger } from "../lib.js";
import { compose } from "../compose.js";
import {
  runBuildStep,
  runCheckoutAndInstallStep,
  runPublishArtifactStep,
  runServePreviewStep,
  runStoreArtifactStep,
  runValidateArtifactContractStep,
} from "./build-phase.js";
import { executePromotion } from "./promotion-phase.js";
import {
  resolveBuildStepRuntime,
  resolveFailureStepRuntime,
  resolvePromotionStepRuntime,
} from "./runtime.js";
import { finishFailedBuild } from "./terminal-failure.js";
import type {
  BuildCheckoutHandoff,
  BuildPreviewHandoff,
  BuildPublishHandoff,
  ExecuteBuildInput,
  ExecuteBuildResult,
} from "./types.js";

/**
 * Canonical build Workflow: per-stage build steps → wait for human approval → promote.
 *
 * Build-phase stages are discrete `step.do` calls with typed handoffs and
 * per-stage retries so the Workflow UI matches build-session stage granularity.
 * Promotion stays one step with internal checkpointing. Tenant progress still
 * streams via build-session events; operators use Workflow steps.
 */

// Human approval event type; payload carries the approving actor for audit.
type BuildApprovalEvent = {
  actorId: string;
  diagnostics?: { correlationId: string };
};

function isExecuteBuildResult(
  value: BuildCheckoutHandoff | BuildPublishHandoff | BuildPreviewHandoff | ExecuteBuildResult,
): value is ExecuteBuildResult {
  return "status" in value && (value.status === "failed" || value.status === "preview-ready");
}

function isPreviewReady(
  value: BuildCheckoutHandoff | Extract<ExecuteBuildResult, { status: "preview-ready" }>,
): value is Extract<ExecuteBuildResult, { status: "preview-ready" }> {
  return "status" in value && value.status === "preview-ready";
}

export class CanonicalBuildWorkflow extends WorkflowEntrypoint<
  Env,
  CanonicalBuildWorkflowPayload
> {
  override async run(
    event: Readonly<WorkflowEvent<CanonicalBuildWorkflowPayload>>,
    step: WorkflowStep,
  ): Promise<CanonicalBuildWorkflowResult> {
    const payload = event.payload;

    // Scoped child logger for this build invocation — isolated so concurrent
    // workflow instances don't bleed context. Background surface: no HTTP
    // request, so no wide event; produces traditional structured log entries.
    const log = logger.child({
      component: "build-workflow",
      buildId: payload.buildAttemptId,
      appId: payload.appId,
      ...(payload.diagnostics !== undefined
        ? { correlationId: payload.diagnostics.correlationId }
        : {}),
    });
    log.info("build workflow started");

    // Compose all resolved ports once from env. Each step resolver receives
    // Services instead of env, so no workflow code imports bindings.ts.
    const services = await compose(this.env);

    // Funnel ANY escaped error (a thrown lookup/persistence error, retry
    // exhaustion, or a NonRetryableError binding guard) into a single terminal
    // failure step. Without this, such failures fail the Workflow at the
    // platform level but leave the BuildAttempt stuck in a non-terminal state
    // with no failureMessage and a leaked preview sandbox — invisible to clients
    // polling build status. Durable execution guarantees this catch runs even
    // after retry exhaustion, so every build reaches a reported terminal state.
    try {
      return await this.runOrchestration(event, step, services);
    } catch (error) {
      const failureMessage = error instanceof Error ? error.message : String(error);

      return step.do(
        "record terminal build failure",
        { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
        async () => {
          const runtime = await resolveFailureStepRuntime(services, payload);

          // Without the session binding we cannot write terminal state; report
          // failed so the Workflow result still reflects the outcome.
          if (runtime === undefined) {
            return { buildAttemptId: payload.buildAttemptId, status: "failed" as const };
          }

          return finishFailedBuild({
            ...runtime,
            buildAttemptId: payload.buildAttemptId,
            buildSessionId: payload.buildSessionId,
            failureMessage: `canonical build workflow failed: ${failureMessage}`,
            now: new Date().toISOString(),
          });
        },
      );
    }
  }

  // The build → approval → promotion orchestration. Kept as a separate method so
  // run() can wrap it in a single terminal-failure funnel (see run() above).
  private async runOrchestration(
    event: Readonly<WorkflowEvent<CanonicalBuildWorkflowPayload>>,
    step: WorkflowStep,
    services: Awaited<ReturnType<typeof compose>>,
  ): Promise<CanonicalBuildWorkflowResult> {
    const payload = event.payload;

    const buildInput = async (): Promise<ExecuteBuildInput> => {
      const runtime = await resolveBuildStepRuntime(services, payload);

      if (runtime === undefined) {
        throw new NonRetryableError(
          "build session binding was not available in the canonical build workflow",
        );
      }

      return {
        ...runtime,
        ...(services?.artifactsManager !== undefined
          ? { artifactsManager: services.artifactsManager }
          : {}),
        payload: { ...payload, workflowInstanceId: event.instanceId },
      };
    };

    // --- Build phase: per-stage steps with typed handoffs ---

    // Each step throws on failure so Workflow retries apply. Successful handoffs
    // (and preview-ready short-circuit) are returned as serializable step output.
    const checkoutResult = await step.do(
      "checkout and install",
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "10 minutes" },
      async (): Promise<BuildCheckoutHandoff | Extract<ExecuteBuildResult, { status: "preview-ready" }>> => {
        const result = await runCheckoutAndInstallStep(await buildInput());
        if (isExecuteBuildResult(result)) {
          if (result.status === "preview-ready") {
            return result;
          }
          // Policy denies already terminal-failed durable state — non-retryable.
          if (result.failureKind === "policy-denied") {
            throw new NonRetryableError(result.failureMessage);
          }
          throw new Error(result.failureMessage);
        }
        return result;
      },
    );

    if (isPreviewReady(checkoutResult)) {
      // Already preview-ready short-circuit — skip remaining build steps.
      return this.waitAndPromote(event, step, services, checkoutResult);
    }

    const buildHandoff = await step.do(
      "run build",
      { retries: { limit: 1, delay: "10 seconds", backoff: "exponential" }, timeout: "15 minutes" },
      async (): Promise<BuildCheckoutHandoff> => {
        const result = await runBuildStep(await buildInput(), checkoutResult);
        if (isExecuteBuildResult(result)) {
          throw new Error(result.status === "failed" ? result.failureMessage : "unexpected preview-ready");
        }
        return result;
      },
    );

    const publishHandoff = await step.do(
      "publish artifact",
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
      async (): Promise<BuildPublishHandoff> => {
        const result = await runPublishArtifactStep(await buildInput(), buildHandoff);
        if (isExecuteBuildResult(result)) {
          throw new Error(result.status === "failed" ? result.failureMessage : "unexpected preview-ready");
        }
        return result;
      },
    );

    // Contract violations are terminal: failBuild inside helper + NonRetryableError.
    const contractHandoff = await step.do(
      "validate artifact contract",
      { retries: { limit: 0, delay: "1 second" }, timeout: "1 minute" },
      async (): Promise<BuildPublishHandoff> => {
        const result = await runValidateArtifactContractStep(await buildInput(), publishHandoff);
        if (isExecuteBuildResult(result)) {
          throw new NonRetryableError(
            result.status === "failed" ? result.failureMessage : "unexpected preview-ready",
          );
        }
        return result;
      },
    );

    const previewHandoff = await step.do(
      "serve preview",
      { retries: { limit: 1, delay: "10 seconds", backoff: "exponential" }, timeout: "10 minutes" },
      async (): Promise<BuildPreviewHandoff> => {
        const result = await runServePreviewStep(await buildInput(), contractHandoff);
        if (isExecuteBuildResult(result)) {
          throw new Error(result.status === "failed" ? result.failureMessage : "unexpected preview-ready");
        }
        return result;
      },
    );

    const buildResult = await step.do(
      "store artifact",
      { retries: { limit: 1, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
      async (): Promise<Extract<ExecuteBuildResult, { status: "preview-ready" }>> => {
        const result = await runStoreArtifactStep(await buildInput(), previewHandoff);
        if (result.status === "failed") {
          throw new Error(result.failureMessage);
        }
        return result;
      },
    );

    return this.waitAndPromote(event, step, services, buildResult);
  }

  private async waitAndPromote(
    event: Readonly<WorkflowEvent<CanonicalBuildWorkflowPayload>>,
    step: WorkflowStep,
    services: Awaited<ReturnType<typeof compose>>,
    buildResult: Extract<ExecuteBuildResult, { status: "preview-ready" }>,
  ): Promise<CanonicalBuildWorkflowResult> {
    const payload = event.payload;

    // --- Wait for human approval ---
    // The dashboard calls POST /operations/approveBuild which sends this event.
    // If the window expires, we clean up and mark the build failed.
    let approvalEventWrapper: WorkflowStepEvent<BuildApprovalEvent> | undefined;

    try {
      approvalEventWrapper = await step.waitForEvent<BuildApprovalEvent>(
        "wait for human approval in dashboard",
        { type: "build-approved", timeout: "24 hours" },
      );
    } catch {
      // Timeout or unexpected error: free the sandbox and mark the build failed.
      return step.do(
        "expire build on approval timeout",
        { retries: { limit: 1, delay: "5 seconds" } },
        async () => {
          const runtime = await resolveFailureStepRuntime(services, payload);

          if (runtime === undefined) {
            return { buildAttemptId: payload.buildAttemptId, status: "failed" as const };
          }

          return finishFailedBuild({
            ...runtime,
            buildAttemptId: payload.buildAttemptId,
            buildSessionId: payload.buildSessionId,
            failureMessage: "build preview approval window expired",
            now: new Date().toISOString(),
          });
        },
      );
    }

    // --- Promote to production (one step; internal checkpointing) ---
    return step.do(
      "promote to production",
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
      async () => {
        const runtime = await resolvePromotionStepRuntime(services, payload);

        if (runtime === undefined) {
          throw new NonRetryableError(
            "build session binding was not available during promotion",
          );
        }

        // approvalEventWrapper is guaranteed defined here (set before the try/catch exited normally).
        const approvalActorId = approvalEventWrapper?.payload.actorId ?? payload.actorId;
        const diagnostics = approvalEventWrapper?.payload.diagnostics ?? payload.diagnostics;

        return executePromotion({
          ...runtime,
          payload: {
            ...payload,
            // Use the approving actor for the deployment record audit trail.
            actorId: approvalActorId,
            ...(diagnostics !== undefined ? { diagnostics } : {}),
            workflowInstanceId: event.instanceId,
            // Use the promotion timestamp for all writes in this step.
            now: new Date().toISOString(),
          },
          buildResult,
        });
      },
    );
  }
}
