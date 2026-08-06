import { describe, expect, it, vi } from "vitest";

import {
  createRecordingWorkflowManager,
  createWorkflowManager,
  type WorkflowBindingHandle,
} from "../src/builds/workflow-manager.js";

/**
 * Seam: WorkflowManager
 *
 * Approval, status, and termination address the native instance ID without
 * domain code holding the Workflow binding.
 */
describe("workflow manager", () => {
  it("sends approval events to the persisted native instance", async () => {
    const sendEvent = vi.fn(async () => {});
    const binding = createBinding({ sendEvent });
    const manager = createWorkflowManager(binding);

    await manager.sendEvent({
      instanceId: "native-1",
      type: "build-approved",
      payload: { actorId: "actor-human" },
    });

    expect(binding.get).toHaveBeenCalledWith("native-1");
    expect(sendEvent).toHaveBeenCalledWith({
      type: "build-approved",
      payload: { actorId: "actor-human" },
    });
  });

  it("terminates a native instance by operational handle", async () => {
    const terminate = vi.fn(async () => {});
    const status = vi.fn(async () => ({ status: "waiting" }));
    const binding = createBinding({ terminate, status });
    const manager = createWorkflowManager(binding);

    const current = await manager.getStatus("native-2");
    await manager.terminate("native-2");

    expect(current.status).toBe("waiting");
    expect(terminate).toHaveBeenCalledOnce();
  });

  it("records control calls on the test double", async () => {
    const manager = createRecordingWorkflowManager({
      statusById: { "native-3": "running" },
    });

    await manager.sendEvent({ instanceId: "native-3", type: "build-approved" });
    await manager.terminate("native-3");

    expect(manager.sent).toEqual([{ instanceId: "native-3", type: "build-approved" }]);
    expect(manager.terminated).toEqual(["native-3"]);
    await expect(manager.getStatus("native-3")).resolves.toEqual({ status: "running" });
  });
});

function createBinding(handlers: {
  sendEvent?: () => Promise<void>;
  status?: () => Promise<{ status: string }>;
  terminate?: () => Promise<void>;
}): WorkflowBindingHandle & { get: ReturnType<typeof vi.fn> } {
  const get = vi.fn(async () => ({
    sendEvent: handlers.sendEvent ?? (async () => {}),
    status: handlers.status ?? (async () => ({ status: "running" })),
    terminate: handlers.terminate ?? (async () => {}),
  }));

  return {
    get,
  };
}
