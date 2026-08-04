import { type OperationId, operationCatalog } from "@gda/operations";
import { describe, expect, it, vi } from "vitest";
import { createControlPlaneApp } from "../src/api/app.js";
import { invokeMcpOperation } from "../src/api/mcp.js";

/**
 * Registry invariants.
 *
 * These guard the catalog-driven wiring against drift: every catalog operation
 * must be reachable over HTTP, and a human-only operation (e.g. build approval)
 * must never be exposed to the LLM as an MCP tool. The per-operation behavior is
 * covered by control-plane-app.test.ts; this file only asserts the structural
 * guarantees the operation registry exists to provide.
 */
describe("operation registry", () => {
  it("mounts a POST /operations/<id> route for every catalog entry", () => {
    const app = createControlPlaneApp();
    const mountedPaths = new Set(
      app.routes
        .filter((route) => route.method === "POST")
        .map((route) => route.path),
    );

    for (const id of Object.keys(operationCatalog) as OperationId[]) {
      expect(mountedPaths.has(`/operations/${id}`)).toBe(true);
    }
  });

  it("applies one changed request declaration at the HTTP and MCP seams", async () => {
    const originalRequestSchema = operationCatalog.listApps.requestSchema;
    Object.defineProperty(operationCatalog.listApps, "requestSchema", {
      configurable: true,
      value: operationCatalog.getAppDeploymentInstructions.requestSchema,
    });

    try {
      const app = createControlPlaneApp();
      const response = await app.request(
        "/operations/listApps",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-gda-actor-id": "actor-1",
            "x-gda-tenant-id": "tenant-1",
          },
          body: JSON.stringify({}),
        },
        { ENABLE_DEV_IDENTITY: "true" },
      );
      expect(response.status).toBe(400);

      const transport = vi.fn(async () => Response.json({ apps: [] }));
      await expect(invokeMcpOperation("listApps", {}, transport)).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(operationCatalog.listApps, "requestSchema", {
        configurable: true,
        value: originalRequestSchema,
      });
    }
  });

  it("rejects malformed JSON before an empty request schema", async () => {
    const app = createControlPlaneApp();
    const response = await app.request(
      "/operations/listApps",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gda-actor-id": "actor-1",
          "x-gda-tenant-id": "tenant-1",
        },
        body: "{",
      },
      { ENABLE_DEV_IDENTITY: "true" },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "request body failed validation" },
    });
  });

  it("rejects successful responses that violate catalog declarations", async () => {
    const originalResponseSchema = operationCatalog.listTemplates.responseSchema;
    Object.defineProperty(operationCatalog.listTemplates, "responseSchema", {
      configurable: true,
      value: operationCatalog.getTenantQuotaUsage.responseSchema,
    });

    try {
      const app = createControlPlaneApp();
      const response = await app.request(
        "/operations/listTemplates",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-gda-actor-id": "actor-1",
            "x-gda-tenant-id": "tenant-1",
          },
          body: JSON.stringify({}),
        },
        { ENABLE_DEV_IDENTITY: "true" },
      );
      expect(response.status).toBe(500);

      await expect(
        invokeMcpOperation(
          "listApps",
          {},
          async () => Response.json({ apps: "not-an-array" }),
        ),
      ).rejects.toThrow();

      await expect(
        invokeMcpOperation(
          "listApps",
          {},
          async () => new Response("upstream unavailable", { status: 503 }),
        ),
      ).resolves.toEqual({
        ok: false,
        status: 503,
        body: "upstream unavailable",
      });
    } finally {
      Object.defineProperty(operationCatalog.listTemplates, "responseSchema", {
        configurable: true,
        value: originalResponseSchema,
      });
    }
  });

  it("never exposes a human-only operation as an MCP tool", () => {
    for (const entry of Object.values(operationCatalog)) {
      if (entry.human) {
        expect(entry.surfaces.mcp).toBeUndefined();
      }
    }
  });

  it("keeps build approval human-only and off the LLM surface", () => {
    expect(operationCatalog.approveBuild.human).toBe(true);
    expect(operationCatalog.approveBuild.surfaces.mcp).toBeUndefined();
  });
});
