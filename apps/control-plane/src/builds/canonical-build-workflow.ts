/** Governed canonical build orchestration on @cloudflare/ci CIWorkflow runners. */
import {
  CIWorkflow,
  type CiContext,
  type CiParams,
  type CiRunnerResult,
  type CloudflareArtifacts,
} from "@cloudflare/ci";
import type { CiBindings, DirectoryBackup } from "@cloudflare/ci/worker";
import type {
  CanonicalBuildWorkflowPayload,
  CanonicalBuildWorkflowResult,
} from "@gda/build-lifecycle";
import type { WorkflowEvent, WorkflowStep, WorkflowStepEvent } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";

import { compose, type Services } from "../compose.js";
import {
  evaluateCiSourcePolicyStep,
  prepareCiBuildStep,
  runStoreArtifactBytesStep,
  runValidateArtifactContractStep,
} from "./build-phase.js";
import {
  parseOutputFacts,
  parseSourceInspectionFacts,
  type OutputFacts,
  type SourceInspectionFacts,
} from "./ci-facts.js";
import { runGovernedCiSequence } from "./ci-pipeline-sequence.js";
import { acceptDirectArtifactsPush } from "./direct-artifacts-push.js";
import { executePromotion } from "./promotion-phase.js";
import {
  resolveBuildStepRuntime,
  resolveFailureStepRuntime,
  resolvePromotionStepRuntime,
} from "./runtime.js";
import { finishFailedBuild } from "./terminal-failure.js";
import type {
  BuildCheckoutHandoff,
  BuildPublishHandoff,
  ExecuteBuildInput,
  ExecuteBuildResult,
} from "./types.js";

type CanonicalBuildClaim = {
  payload: CanonicalBuildWorkflowPayload;
  handoff: BuildCheckoutHandoff;
};

type BuildApprovalEvent = {
  actorId: string;
  diagnostics?: { correlationId: string };
};

// Stage snapshots only bridge CI runners and the immediate review restore. Keep
// enough retry headroom above the five-minute build quota without retaining
// execution state through the human approval window.
const ciSnapshotRetentionSeconds = 60 * 60;

/**
 * CIWorkflow validates and normalizes Artifacts input, while pipeline() keeps
 * claim and policy application steps ahead of all tenant-controlled commands.
 */
export class CanonicalBuildWorkflow extends CIWorkflow<CloudflareArtifacts, Env & CiBindings> {
  protected override async pipeline(
    event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    step: WorkflowStep,
    ci: CiContext,
  ): Promise<void> {
    const services = await compose(this.env);
    if (services === undefined) {
      throw new NonRetryableError("control-plane services were unavailable");
    }

    let activePayload: CanonicalBuildWorkflowPayload | undefined;
    let activeHandoff: BuildCheckoutHandoff | undefined;
    try {
      await runGovernedCiSequence<
        CanonicalBuildClaim,
        SourceInspectionFacts,
        CiRunnerResult,
        OutputFacts
      >({
        claim: async () => {
          const claimed = await step.do(
            "claim canonical build",
            { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
            async () => this.claimBuild(event, services),
          );
          if (claimed.kind === "exit") {
            return claimed;
          }

          activePayload = claimed.payload;
          const handoff = await step.do(
            "prepare source inspection",
            { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
            async () =>
              prepareCiBuildStep(
                await this.buildInput(event.instanceId, claimed.payload, services),
              ),
          );
          activeHandoff = handoff;
          return { kind: "claimed", value: { payload: claimed.payload, handoff } };
        },
        inspect: async (claim) => {
          const source = requireArtifactsSource(claim.handoff);
          const result = await ci.runner({
            name: "inspect governed source",
            command: services.ciRunnerManager.buildSourceInspectionCommand({
              beforeCommitSha: source.beforeCommitSha,
              afterCommitSha: source.afterCommitSha,
              templateId: claim.handoff.templateId,
              editablePaths: claim.handoff.allowedEditablePaths.map((entry) => entry.path),
            }),
            sourceControlCredentials: true,
            env: {
              BEFORE_SHA: source.beforeCommitSha,
              AFTER_SHA: source.afterCommitSha,
            },
            config: { snapshotRetentionSeconds: ciSnapshotRetentionSeconds },
          });
          assertRunnerSucceeded(result, "source inspection");
          return { facts: parseSourceInspectionFacts(result), runner: result };
        },
        evaluatePolicy: async (claim, facts) =>
          step.do(
            "evaluate and persist source policy",
            { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
            async () =>
              evaluateCiSourcePolicyStep(
                await this.buildInput(event.instanceId, claim.payload, services),
                claim.handoff,
                facts.changedPaths,
              ),
          ),
        deny: async () => {
          // evaluateCiSourcePolicyStep durably failed and cleaned the session.
        },
        install: async (runner) => {
          const handoff = requireActiveHandoff(activeHandoff);
          const result = await runner.runner({
            name: "install governed dependencies",
            command: [
              services.ciRunnerManager.buildPlatformOverlayCommand({
                templateId: handoff.templateId,
                workspaceDir: "/workspace",
                editablePaths: handoff.allowedEditablePaths.map((entry) => entry.path),
              }),
              services.ciRunnerManager.buildInstallDependenciesCommand(),
            ].join(" && "),
            config: { snapshotRetentionSeconds: ciSnapshotRetentionSeconds },
          });
          assertRunnerSucceeded(result, "dependency install");
          return result;
        },
        build: async (runner) => {
          const handoff = requireActiveHandoff(activeHandoff);
          const result = await runner.runner({
            name: "run governed build",
            command: [
              services.ciRunnerManager.buildPlatformOverlayCommand({
                templateId: handoff.templateId,
                workspaceDir: "/workspace",
                editablePaths: handoff.allowedEditablePaths.map((entry) => entry.path),
              }),
              handoff.buildCommand,
            ].join(" && "),
            cwd: ".",
            config: { snapshotRetentionSeconds: ciSnapshotRetentionSeconds },
          });
          assertRunnerSucceeded(result, "build");
          return result;
        },
        inspectOutput: async (runner) => {
          const handoff = requireActiveHandoff(activeHandoff);
          const result = await runner.runner({
            name: "inspect governed output",
            command: services.ciRunnerManager.buildOutputFactsCommand({
              outputDirectory: handoff.outputDirectory,
              templateId: handoff.templateId,
              editablePaths: handoff.allowedEditablePaths.map((entry) => entry.path),
            }),
            config: { snapshotRetentionSeconds: ciSnapshotRetentionSeconds },
          });
          assertRunnerSucceeded(result, "output inspection");
          return { facts: parseOutputFacts(result), runner: result };
        },
        review: async (claim, facts, runner) => {
          await this.reviewAndPromote(
            event.instanceId,
            claim,
            facts,
            runner.snapshot,
            step,
            services,
          );
        },
      });
    } catch (error) {
      const failurePayload = activePayload;
      if (failurePayload === undefined) {
        throw error;
      }
      const failureMessage = error instanceof Error ? error.message : String(error);
      await step.do(
        "record terminal build failure",
        { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
        async () => {
          const runtime = await resolveFailureStepRuntime(services, failurePayload);
          if (runtime === undefined) {
            return;
          }
          await finishFailedBuild({
            ...runtime,
            buildAttemptId: failurePayload.buildAttemptId,
            buildSessionId: failurePayload.buildSessionId,
            failureMessage: `canonical build workflow failed: ${failureMessage}`,
            now: new Date().toISOString(),
          });
        },
      );
    }
  }

  private async claimBuild(
    event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    services: Services,
  ): Promise<{ kind: "claimed"; payload: CanonicalBuildWorkflowPayload } | { kind: "exit" }> {
    const result = await acceptDirectArtifactsPush({
      repository: services.repository,
      services,
      event: toArtifactsPushEvent(event.payload),
      nativeWorkflowInstanceId: event.instanceId,
    });
    if (result.status === "rejected") {
      return { kind: "exit" };
    }
    if (
      result.enqueued.role === "duplicate" ||
      result.enqueued.workflowInstanceId !== event.instanceId
    ) {
      return { kind: "exit" };
    }
    return {
      kind: "claimed",
      payload: {
        ...result.enqueued.workflowPayload,
        workflowInstanceId: event.instanceId,
      },
    };
  }

  private async buildInput(
    instanceId: string,
    payload: CanonicalBuildWorkflowPayload,
    services: Services,
  ): Promise<ExecuteBuildInput> {
    const runtime = await resolveBuildStepRuntime(services, payload);
    if (runtime === undefined) {
      throw new NonRetryableError("build session binding was unavailable");
    }
    return {
      ...runtime,
      payload: { ...payload, workflowInstanceId: instanceId },
    };
  }

  private async reviewAndPromote(
    instanceId: string,
    claim: CanonicalBuildClaim,
    facts: OutputFacts,
    snapshot: DirectoryBackup,
    step: WorkflowStep,
    services: Services,
  ): Promise<CanonicalBuildWorkflowResult> {
    const input = await this.buildInput(instanceId, claim.payload, services);
    const published: BuildPublishHandoff = {
      ...claim.handoff,
      manifestHash: facts.manifestHash,
      outputFiles: facts.outputFiles,
      outputDirectory: facts.outputDirectory,
    };
    const contracted = await step.do("validate artifact contract", async () => {
      const result = await runValidateArtifactContractStep(input, published);
      if (isBuildResult(result)) {
        throw new NonRetryableError(
          result.status === "failed"
            ? result.failureMessage
            : "unexpected preview-ready checkpoint",
        );
      }
      return result;
    });

    await step.do("restore review snapshot", async () => {
      await services.reviewSandboxManager.restore({
        sandboxName: claim.handoff.sandboxName,
        snapshot,
      });
    });
    const previewed = await step.do("serve preview", async () => {
      const preview = await services.reviewSandboxManager.serve({
        sandboxName: contracted.sandboxName,
        workspaceDir: contracted.workspaceDir,
        outputDirectory: contracted.outputDirectory,
      });
      return { ...contracted, previewUrl: preview.previewUrl };
    });
    const buildResult = await step.do("store artifact", async () => {
      const archiveBytes = await services.reviewSandboxManager.readArchive({
        sandboxName: previewed.sandboxName,
        workspaceDir: previewed.workspaceDir,
        outputDirectory: previewed.outputDirectory,
      });
      const result = await runStoreArtifactBytesStep(input, previewed, archiveBytes);
      if (result.status === "failed") {
        throw new Error(result.failureMessage);
      }
      return result;
    });
    return this.waitAndPromote(instanceId, claim.payload, buildResult, step, services);
  }

  private async waitAndPromote(
    instanceId: string,
    payload: CanonicalBuildWorkflowPayload,
    buildResult: Extract<ExecuteBuildResult, { status: "preview-ready" }>,
    step: WorkflowStep,
    services: Services,
  ): Promise<CanonicalBuildWorkflowResult> {
    let approval: WorkflowStepEvent<BuildApprovalEvent>;
    try {
      approval = await step.waitForEvent<BuildApprovalEvent>(
        "wait for human approval in dashboard",
        { type: "build-approved", timeout: "90 minutes" },
      );
    } catch {
      return step.do("expire build on approval timeout", async () => {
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
      });
    }

    return step.do("promote to production", async () => {
      const runtime = await resolvePromotionStepRuntime(services, payload);
      if (runtime === undefined) {
        throw new NonRetryableError("build session binding was unavailable during promotion");
      }
      return executePromotion({
        ...runtime,
        payload: {
          ...payload,
          actorId: approval.payload.actorId,
          ...(approval.payload.diagnostics !== undefined
            ? { diagnostics: approval.payload.diagnostics }
            : {}),
          workflowInstanceId: instanceId,
          now: new Date().toISOString(),
        },
        buildResult,
      });
    });
  }
}

function toArtifactsPushEvent(params: CiParams<CloudflareArtifacts>): Record<string, unknown> {
  return {
    type: "cf.artifacts.repo.pushed",
    source: {
      type: "artifacts.repo",
      namespace: params.owner,
      repoName: params.repo,
    },
    payload: {
      ref: params.ref,
      before: params.beforeSha ?? "0000000000000000000000000000000000000000",
      after: params.sha,
      commits: [],
    },
  };
}

function requireArtifactsSource(
  handoff: BuildCheckoutHandoff,
): Extract<BuildCheckoutHandoff["sourceSelection"], { kind: "artifacts-checkout" }> {
  if (handoff.sourceSelection.kind !== "artifacts-checkout") {
    throw new Error("canonical CI workflow requires an Artifacts source checkout");
  }
  return handoff.sourceSelection;
}

function assertRunnerSucceeded(result: CiRunnerResult, stage: string): void {
  if (result.exitCode !== 0) {
    throw new Error(`${stage} runner exited with code ${result.exitCode}`);
  }
}

function requireActiveHandoff(handoff: BuildCheckoutHandoff | undefined): BuildCheckoutHandoff {
  if (handoff === undefined) {
    throw new Error("canonical build handoff was not available");
  }
  return handoff;
}

function isBuildResult(
  value: BuildPublishHandoff | ExecuteBuildResult,
): value is ExecuteBuildResult {
  return "status" in value;
}
