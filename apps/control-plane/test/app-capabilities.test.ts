import { describe, expect, it } from "vitest";

import {
  createAppCapabilities,
  createCapabilityBindings,
} from "../src/platforms/app-capabilities.js";

const app = {
  id: "app-1",
  tenantId: "tenant-1",
  slug: "catalog",
};
const artifactIdentity = {
  artifactsNamespace: "gda",
  repositoryName: "catalog",
  ref: "refs/heads/main",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  manifestHash: "manifest-1",
  templateId: "worker-app-starter",
  templateVersionId: "worker-app-starter@0.1.0",
};

describe("App capability seam", () => {
  it.each([
    {
      capability: "d1" as const,
      resourceRef: "database-1",
      expectedBinding: { type: "d1", name: "DB", id: "database-1" },
      expectedEvents: ["provision:d1", "follow-up:d1"],
    },
    {
      capability: "ai" as const,
      resourceRef: "app-1",
      expectedBinding: {
        type: "service",
        name: "AI",
        service: "gda-ai-gatekeeper",
        entrypoint: "AiGatekeeperEntrypoint",
        props: { appId: "app-1" },
      },
      expectedEvents: ["provision:ai"],
    },
  ])("drives grants, bindings, and follow-up for $capability", async (testCase) => {
    const events: string[] = [];
    const capabilities = createAppCapabilities({
      databaseProvisioner: {
        async provision() {
          events.push("provision:d1");
          return { databaseId: "database-1" };
        },
      },
      aiCapabilityProvisioner: {
        async provision() {
          events.push("provision:ai");
          return { resourceRef: "app-1" };
        },
      },
      migrationApplier: {
        async apply(input) {
          events.push("follow-up:d1");
          expect(input.databaseId).toBe("database-1");
        },
      },
    });
    const capability = capabilities[testCase.capability];
    const grant = await capability.provision({
      app,
      grantedAt: "2026-07-28T00:00:00.000Z",
    });

    await capability.followUp?.({ appId: app.id, grant, artifactIdentity });

    expect(grant).toEqual({
      capability: testCase.capability,
      resourceRef: testCase.resourceRef,
      status: "enabled",
      grantedAt: "2026-07-28T00:00:00.000Z",
    });
    expect(createCapabilityBindings({ appId: app.id, capabilityGrants: [grant] })).toEqual([
      testCase.expectedBinding,
    ]);
    expect(events).toEqual(testCase.expectedEvents);
  });
});
