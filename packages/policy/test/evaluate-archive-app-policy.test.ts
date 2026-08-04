import type { App } from "@gda/contracts";
import { describe, expect, it } from "vitest";

import { evaluateArchiveAppPolicy } from "../src/index.js";

const activeApp: App = {
  id: "app-1",
  tenantId: "tenant-1",
  slug: "catalog",
  name: "Catalog",
  templateId: "template-1",
  templateVersionId: "template-1@1",
  platformHostname: "catalog.apps.example.com",
  status: "active",
  capabilityGrants: [],
  createdAt: "2026-07-29T00:00:00.000Z",
  updatedAt: "2026-07-29T00:00:00.000Z",
};

function evaluate(app: App | undefined, tenantId = "tenant-1") {
  return evaluateArchiveAppPolicy({
    context: {
      decisionId: "decision-1",
      tenantId,
      actorId: "actor-1",
      operation: "archive_app",
      appId: app?.id ?? "app-1",
      createdAt: "2026-07-29T00:00:00.000Z",
    },
    app,
  });
}

describe("evaluateArchiveAppPolicy", () => {
  it("allows a tenant to archive its active app", () => {
    expect(evaluate(activeApp)).toMatchObject({
      decision: "allow",
      reasons: ["policy checks passed"],
    });
  });

  it("allows an archived app so cleanup can be retried", () => {
    const archivedApp: App = {
      ...activeApp,
      status: "archived",
      archivedAt: "2026-07-29T01:00:00.000Z",
      archiveCleanup: {
        status: "failed",
        workflowInstanceId: "archive-app-app-1",
        failedStage: "delete-wfp-script",
        error: "request failed",
        updatedAt: "2026-07-29T01:05:00.000Z",
      },
    };

    expect(evaluate(archivedApp)).toMatchObject({
      decision: "allow",
      reasons: ["policy checks passed"],
    });
  });

  it("denies missing and cross-tenant apps", () => {
    expect(evaluate(undefined)).toMatchObject({
      decision: "deny",
      reasons: ["app was not found"],
    });
    expect(evaluate(activeApp, "tenant-2")).toMatchObject({
      decision: "deny",
      reasons: ["app does not belong to tenant"],
    });
  });
});
