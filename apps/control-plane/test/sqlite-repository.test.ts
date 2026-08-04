import { describe, expect, it } from "vitest";
import { parseStoredAppRecord } from "../src/platforms/repository/sqlite-repository.js";

describe("sqlite repository persisted app compatibility", () => {
  it("normalizes legacy app records that predate capability grants", () => {
    const appRecord = parseStoredAppRecord(JSON.stringify({
      id: "app_legacy",
      tenantId: "tenant_legacy",
      slug: "legacy-app",
      name: "Legacy App",
      templateId: "template_worker",
      templateVersionId: "template_version_worker",
      platformHostname: "legacy-app.apps.example.com",
      d1DatabaseId: "database_legacy",
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-02T00:00:00.000Z",
    }));

    expect(appRecord).toEqual({
      id: "app_legacy",
      tenantId: "tenant_legacy",
      slug: "legacy-app",
      name: "Legacy App",
      templateId: "template_worker",
      templateVersionId: "template_version_worker",
      platformHostname: "legacy-app.apps.example.com",
      status: "active",
      capabilityGrants: [
        {
          capability: "d1",
          resourceRef: "database_legacy",
          status: "enabled",
          grantedAt: "2026-06-02T00:00:00.000Z",
        },
      ],
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-02T00:00:00.000Z",
    });
  });

  it("defaults missing legacy capability grants to an empty array", () => {
    const appRecord = parseStoredAppRecord(JSON.stringify({
      id: "app_static_legacy",
      tenantId: "tenant_legacy",
      slug: "static-legacy",
      name: "Static Legacy",
      templateId: "template_static",
      templateVersionId: "template_version_static",
      platformHostname: "static-legacy.apps.example.com",
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
    }));

    expect(appRecord.capabilityGrants).toEqual([]);
    expect(appRecord.status).toBe("active");
  });

  it("preserves archived lifecycle and cleanup state", () => {
    const appRecord = parseStoredAppRecord(JSON.stringify({
      id: "app_archived",
      tenantId: "tenant_legacy",
      slug: "archived-app",
      name: "Archived App",
      templateId: "template_static",
      templateVersionId: "template_version_static",
      platformHostname: "archived-app.apps.example.com",
      status: "archived",
      archivedAt: "2026-07-29T00:00:00.000Z",
      archiveCleanup: {
        status: "complete",
        workflowInstanceId: "archive-app-app_archived",
        lastCompletedStage: "mark-complete",
        updatedAt: "2026-07-29T00:10:00.000Z",
      },
      capabilityGrants: [],
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-07-29T00:10:00.000Z",
    }));

    expect(appRecord).toMatchObject({
      status: "archived",
      archivedAt: "2026-07-29T00:00:00.000Z",
      archiveCleanup: {
        status: "complete",
        lastCompletedStage: "mark-complete",
      },
    });
  });
});
