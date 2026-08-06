import type { App } from "@gda/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getTenantAiUsageMetrics } from "../src/apps/tenant-ai-usage-metrics.js";
import { compose } from "../src/compose.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

describe("tenant AI usage metrics", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("queries WAE for only the caller tenant's app ids and aggregates rows", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createAppRecord({ id: "app-1", slug: "alpha", tenantId: "tenant-1" }));
    await repository.saveApp(createAppRecord({ id: "app-2", slug: "beta", tenantId: "tenant-1" }));
    await repository.saveApp(createAppRecord({ id: "app-3", slug: "gamma", tenantId: "tenant-2" }));
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(String(init?.body)).toContain("blob5 IN ('app-1', 'app-2')");
      expect(String(init?.body)).not.toContain("app-3");

      return Response.json({
        data: [
          waeRow({ appId: "app-1", metricName: "aiRequests", model: "@cf/test/model-a", value: 3 }),
          waeRow({
            appId: "app-1",
            metricName: "aiRequestsDenied",
            model: "@cf/test/model-a",
            value: 1,
          }),
          waeRow({
            appId: "app-1",
            metricName: "aiRequestLatency",
            model: "@cf/test/model-a",
            value: 150,
            samples: 3,
          }),
          waeRow({
            appId: "app-1",
            metricName: "aiInputTokens",
            model: "@cf/test/model-a",
            value: 30,
          }),
          waeRow({
            appId: "app-1",
            metricName: "aiOutputTokens",
            model: "@cf/test/model-a",
            value: 15,
          }),
          waeRow({
            appId: "app-1",
            metricName: "aiTotalTokens",
            model: "@cf/test/model-a",
            value: 45,
          }),
          waeRow({ appId: "app-2", metricName: "aiRequests", model: "@cf/test/model-b", value: 2 }),
          waeRow({ appId: "app-2", metricName: "aiErrors", model: "@cf/test/model-b", value: 1 }),
          waeRow({
            appId: "app-2",
            metricName: "aiInputTokens",
            model: "@cf/test/model-b",
            value: 18,
          }),
          waeRow({
            appId: "app-2",
            metricName: "aiOutputTokens",
            model: "@cf/test/model-b",
            value: 12,
          }),
          waeRow({
            appId: "app-2",
            metricName: "aiTotalTokens",
            model: "@cf/test/model-b",
            value: 30,
          }),
          waeRow({
            appId: "app-3",
            metricName: "aiRequests",
            model: "@cf/test/model-c",
            value: 99,
          }),
          waeRow({
            appId: "app-3",
            metricName: "aiTotalTokens",
            model: "@cf/test/model-c",
            value: 990,
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await getTenantAiUsageMetrics({
      repository,
      caller: { tenantId: "tenant-1", actorId: "actor-1" },
      request: { horizon: "24h" },
      services: (await compose({
        CONTROL_PLANE_ACCOUNT_ID: "account-1",
        CONTROL_PLANE_API_TOKEN: "token-1",
      }))!,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      windowLabel: "Last 24h",
      summary: {
        requests: 5,
        denied: 1,
        errors: 1,
        inputTokens: 48,
        outputTokens: 27,
        totalTokens: 75,
        avgLatencyMs: 50,
      },
      apps: [
        {
          appId: "app-1",
          slug: "alpha",
          requests: 3,
          denied: 1,
          errors: 0,
          inputTokens: 30,
          outputTokens: 15,
          totalTokens: 45,
          avgLatencyMs: 50,
        },
        {
          appId: "app-2",
          slug: "beta",
          requests: 2,
          denied: 0,
          errors: 1,
          inputTokens: 18,
          outputTokens: 12,
          totalTokens: 30,
        },
      ],
      models: [
        {
          model: "@cf/test/model-a",
          requests: 3,
          inputTokens: 30,
          outputTokens: 15,
          totalTokens: 45,
        },
        {
          model: "@cf/test/model-b",
          requests: 2,
          inputTokens: 18,
          outputTokens: 12,
          totalTokens: 30,
        },
      ],
    });
  });

  it("returns an empty reporting state when WAE credentials are not configured", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveApp(createAppRecord({ id: "app-1", slug: "alpha", tenantId: "tenant-1" }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await getTenantAiUsageMetrics({
      repository,
      caller: { tenantId: "tenant-1", actorId: "actor-1" },
      request: {},
      services: (await compose({}))!,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      windowLabel: "Last 24h",
      summary: {
        requests: 0,
        denied: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
      apps: [
        {
          appId: "app-1",
          slug: "alpha",
          requests: 0,
          denied: 0,
          errors: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
        },
      ],
      models: [],
    });
  });
});

const timestamp = "2026-07-07T00:00:00.000Z";

function createAppRecord(input: Pick<App, "id" | "slug" | "tenantId">): App {
  return {
    id: input.id,
    tenantId: input.tenantId,
    slug: input.slug,
    name: input.slug,
    templateId: "template-1",
    templateVersionId: "template-version-1",
    platformHostname: `${input.slug}.apps.gda.local`,
    status: "active",
    capabilityGrants: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function waeRow(input: {
  appId: string;
  metricName: string;
  model: string;
  value: number;
  samples?: number;
}): Record<string, unknown> {
  return {
    appId: input.appId,
    metricName: input.metricName,
    model: input.model,
    metricValue: input.value,
    samples: input.samples ?? 1,
  };
}
