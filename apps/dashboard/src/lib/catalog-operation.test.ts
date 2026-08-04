import { operationCatalog } from "@gda/operations";
import { describe, expect, it, vi } from "vitest";
import { invokeCatalogOperation } from "./catalog-operation";

describe("dashboard catalog operation", () => {
  it("rejects an invalid archive request before invoking HTTP", async () => {
    const transport = vi.fn(async () => Response.json({}));
    const result = await invokeCatalogOperation(
      "archiveApp",
      { appId: "" },
      transport,
    );

    expect(result).toEqual({
      ok: false,
      status: 400,
      error: "request body failed validation",
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it("applies a changed catalog request declaration before invoking HTTP", async () => {
    const originalRequestSchema = operationCatalog.listApps.requestSchema;
    Object.defineProperty(operationCatalog.listApps, "requestSchema", {
      configurable: true,
      value: operationCatalog.getAppDeploymentInstructions.requestSchema,
    });

    try {
      const transport = vi.fn(async () => Response.json({ apps: [] }));
      const result = await invokeCatalogOperation("listApps", {}, transport);

      expect(result).toEqual({
        ok: false,
        status: 400,
        error: "request body failed validation",
      });
      expect(transport).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(operationCatalog.listApps, "requestSchema", {
        configurable: true,
        value: originalRequestSchema,
      });
    }
  });

  it("rejects a successful control-plane response that violates the catalog", async () => {
    const result = await invokeCatalogOperation(
      "listApps",
      {},
      async () => Response.json({ apps: "not-an-array" }),
    );

    expect(result).toEqual({
      ok: false,
      status: 502,
      error: "control plane response failed validation",
    });
  });
});
