import { describe, expect, it } from "vitest";

import {
  type AiGatekeeperBinding,
  createGatekeeperAiCapabilityProvisioner,
  createStubAiCapabilityProvisioner,
} from "../src/orchestrator/provisioners/ai-gateway.js";

describe("AiCapabilityProvisioner", () => {
  it("initializes app quota through the gatekeeper and returns the app id resource ref", async () => {
    const calls: Array<{ appId: string; tenantId: string; limit: number }> = [];
    const gatekeeper = {
      async initQuota(appId: string, tenantId: string, limit: number) {
        calls.push({ appId, tenantId, limit });
        return { appId, tenantId, used: 0, limit };
      },
      async getUsage() {
        return undefined;
      },
    } as unknown as AiGatekeeperBinding;
    const provisioner = createGatekeeperAiCapabilityProvisioner(gatekeeper, 25);

    const result = await provisioner.provision({ appId: "app-1", tenantId: "tenant-1" });

    expect(result).toEqual({ resourceRef: "app-1" });
    expect(calls).toEqual([{ appId: "app-1", tenantId: "tenant-1", limit: 25 }]);
  });

  it("uses a deterministic local stub when no gatekeeper binding is available", async () => {
    const provisioner = createStubAiCapabilityProvisioner();

    await expect(provisioner.provision({ appId: "app-1", tenantId: "tenant-1" }))
      .resolves.toEqual({ resourceRef: "app-1" });
  });
});
