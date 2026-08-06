import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import { compose } from "../../compose.js";
import { createArchiveCleanupStages } from "./archive-cleanup-runtime.js";
import { runArchiveCleanupStages } from "./archive-cleanup.js";

/** Minimal durable payload; the Workflow reloads all mutable app state. */
export type ArchiveAppWorkflowPayload = { appId: string };

/** Durable, retry-bounded orchestration for irreversible app resource cleanup. */
export class ArchiveAppWorkflow extends WorkflowEntrypoint<Env, ArchiveAppWorkflowPayload> {
  override async run(
    event: Readonly<WorkflowEvent<ArchiveAppWorkflowPayload>>,
    step: WorkflowStep,
  ): Promise<void> {
    const services = await compose(this.env);
    if (services === undefined) {
      throw new Error("control plane services could not be resolved for archive cleanup");
    }
    const stages = await createArchiveCleanupStages({
      services,
      appId: event.payload.appId,
    });

    await runArchiveCleanupStages({
      repository: services.repository,
      appId: event.payload.appId,
      workflowInstanceId: event.instanceId,
      stages,
      runStep: (name, action) =>
        step.do(
          `archive app: ${name}`,
          { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
          action,
        ),
    });
  }
}
