/**
 * Manager facade for canonical Workflow control (ADR-0009).
 *
 * Domain and HTTP code send approval events and terminate instances through
 * this port so they never touch the Workflow binding directly. compose.ts is
 * the only place that resolves the binding into a manager.
 *
 * The binding handle type is local to this module so domain code never imports
 * compose.ts passes the env binding when constructing the manager.
 */

export type WorkflowInstanceStatus = {
  status: string;
};

/** Narrow port the manager needs from the Workflow binding. */
export type WorkflowBindingHandle = {
  get(instanceId: string): Promise<{
    sendEvent(event: { type: string; payload?: unknown }): Promise<void>;
    status(): Promise<{ status: string }>;
    terminate(): Promise<void>;
  }>;
};

export type WorkflowManager = {
  /** Deliver a typed event to a waiting native Workflow instance. */
  sendEvent(input: { instanceId: string; type: string; payload?: unknown }): Promise<void>;
  /** Read native instance status for operator diagnostics and cleanup. */
  getStatus(instanceId: string): Promise<WorkflowInstanceStatus>;
  /** Terminate a native instance (approval cancel, archive, active-build stop). */
  terminate(instanceId: string): Promise<void>;
};

export function createWorkflowManager(binding: WorkflowBindingHandle): WorkflowManager {
  return {
    async sendEvent(input) {
      const instance = await binding.get(input.instanceId);
      await instance.sendEvent({
        type: input.type,
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
      });
    },
    async getStatus(instanceId) {
      const instance = await binding.get(instanceId);
      return instance.status();
    },
    async terminate(instanceId) {
      const instance = await binding.get(instanceId);
      await instance.terminate();
    },
  };
}

/** Test double that records control calls without a live Workflow binding. */
export function createRecordingWorkflowManager(input?: {
  statusById?: Record<string, string>;
}): WorkflowManager & {
  sent: Array<{ instanceId: string; type: string; payload?: unknown }>;
  terminated: string[];
} {
  const sent: Array<{ instanceId: string; type: string; payload?: unknown }> = [];
  const terminated: string[] = [];
  const statusById = input?.statusById ?? {};

  return {
    sent,
    terminated,
    async sendEvent(event) {
      sent.push(event);
    },
    async getStatus(instanceId) {
      return { status: statusById[instanceId] ?? "unknown" };
    },
    async terminate(instanceId) {
      terminated.push(instanceId);
    },
  };
}
