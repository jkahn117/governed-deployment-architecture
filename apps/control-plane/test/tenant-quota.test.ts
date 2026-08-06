import type { App } from "@gda/contracts";
import { describe, expect, it } from "vitest";

import { getTenantQuotaUsage } from "../src/apps/tenant-quota.js";
import { compose } from "../src/compose.js";
import type { AiGatekeeperBinding } from "../src/platforms/ai-gateway.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

describe("tenant quota usage", () => {
  it("includes AI request usage when the tenant has an enabled AI grant", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(
      createAppRecord({
        id: "app-1",
        capabilityGrants: [
          { capability: "ai", resourceRef: "app-1", status: "enabled", grantedAt: timestamp },
        ],
      }),
    );
    const gatekeeper = {
      async initQuota() {
        return { appId: "app-1", tenantId: "tenant-1", used: 0, limit: 10 };
      },
      async getUsage(appId: string) {
        return { appId, tenantId: "tenant-1", used: 7, limit: 10 };
      },
    } as unknown as AiGatekeeperBinding;

    const result = await getTenantQuotaUsage({
      repository,
      caller: { tenantId: "tenant-1", actorId: "actor-1" },
      services: (await compose({ AI_GATEKEEPER: gatekeeper }))!,
    });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      appCount: { used: 1, limit: 10 },
      aiRequestCount: { used: 7, limit: 10 },
    });
  });

  it("omits AI request usage when no tenant app has an AI grant", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createAppRecord({ id: "app-1", capabilityGrants: [] }));

    const result = await getTenantQuotaUsage({
      repository,
      caller: { tenantId: "tenant-1", actorId: "actor-1" },
      services: (await compose({}))!,
    });

    expect(result.status).toBe(200);
    expect(result.body).not.toHaveProperty("aiRequestCount");
  });

  it("excludes archived apps from active-app usage", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createAppRecord({ id: "app-active", capabilityGrants: [] }));
    await repository.saveApp(
      createAppRecord({
        id: "app-archived",
        status: "archived",
        capabilityGrants: [],
      }),
    );

    const result = await getTenantQuotaUsage({
      repository,
      caller: { tenantId: "tenant-1", actorId: "actor-1" },
      services: (await compose({}))!,
    });

    expect(result.body).toMatchObject({ appCount: { used: 1, limit: 10 } });
  });
});

const timestamp = "2026-07-06T00:00:00.000Z";

function createAppRecord(
  input: Pick<App, "id" | "capabilityGrants"> & Partial<Pick<App, "status">>,
): App {
  return {
    id: input.id,
    tenantId: "tenant-1",
    slug: input.id,
    name: input.id,
    templateId: "template-1",
    templateVersionId: "template-version-1",
    platformHostname: `${input.id}.apps.gda.local`,
    status: input.status ?? "active",
    capabilityGrants: input.capabilityGrants,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}
