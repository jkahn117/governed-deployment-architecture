import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepEvent } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type {
  CanonicalBuildWorkflowPayload,
  CanonicalBuildWorkflowResult,
} from "@gda/build-lifecycle";
import { logger } from "../util/logger.js";
import { executeBuild } from "./build-phase.js";
import { executePromotion } from "./promotion-phase.js";
import {
  resolveBuildStepRuntime,
  resolveFailureStepRuntime,
  resolvePromotionStepRuntime,
} from "./runtime.js";
import { finishFailedBuild } from "./terminal-failure.js";

/**
 * Canonical build Workflow: build → wait for human approval → promote.
 *
 * Step 1 runs the build and starts the preview file server in the sandbox,
 * streaming stage events to clients. The Workflow then pauses with
 * waitForEvent until the human approves the preview in the dashboard (or the
 * 24-hour window expires). On approval, Step 2 runs build-promotion policy
 * and writes the immutable AppVersion + production Deployment, then destroys
 * the sandbox. On timeout, the build is marked failed and the sandbox freed.
 *
 * The single Workflow per build keeps the full audit trail in one place:
 * build events, the approval event, and promotion outcome all belong to the
 * same durable execution record.
 */

// Human approval event type; payload carries the approving actor for audit.
type BuildApprovalEvent = {
  actorId: string;
  diagnostics?: { correlationId: string };
};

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

    // Funnel ANY escaped error (a thrown lookup/persistence error, retry
    // exhaustion, or a NonRetryableError binding guard) into a single terminal
    // failure step. Without this, such failures fail the Workflow at the
    // platform level but leave the BuildAttempt stuck in a non-terminal state
    // with no failureMessage and a leaked preview sandbox — invisible to clients
    // polling build status. Durable execution guarantees this catch runs even
    // after retry exhaustion, so every build reaches a reported terminal state.
    try {
      return await this.runOrchestration(event, step);
    } catch (error) {
      const failureMessage = error instanceof Error ? error.message : String(error);

      return step.do(
        "record terminal build failure",
        { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
        async () => {
          const env = this.env;
          const runtime = await resolveFailureStepRuntime(env, payload);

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
  ): Promise<CanonicalBuildWorkflowResult> {
    const payload = event.payload;

    // --- Step 1: Build and serve preview ---
    // Retries are capped: container builds are expensive and not idempotent.
    const buildResult = await step.do(
      "build and serve preview",
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "15 minutes" },
      async () => {
        const env = this.env;
        const runtime = await resolveBuildStepRuntime(env, payload);

        if (runtime === undefined) {
          throw new NonRetryableError(
            "build session binding was not available in the canonical build workflow",
          );
        }

        return executeBuild({
          ...runtime,
          env,
          payload: { ...payload, workflowInstanceId: event.instanceId },
        });
      },
    );

    // A build failure terminates the Workflow — no approval needed.
    if (buildResult.status === "failed") {
      return { buildAttemptId: payload.buildAttemptId, status: "failed" };
    }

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
          const env = this.env;
          const runtime = await resolveFailureStepRuntime(env, payload);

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

    // --- Step 2: Promote to production ---
    // Runs build-promotion policy, writes the AppVersion, deploys via the
    // Deployer port, writes the Deployment, then destroys the sandbox.
    return step.do(
      "promote to production",
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
      async () => {
        const env = this.env;
        const runtime = await resolvePromotionStepRuntime(env, payload);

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
