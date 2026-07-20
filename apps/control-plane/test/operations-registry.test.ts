import { type OperationId, operationCatalog } from "@gda/operations";
import { describe, expect, it } from "vitest";
import { createControlPlaneApp } from "../src/http/app.js";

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
