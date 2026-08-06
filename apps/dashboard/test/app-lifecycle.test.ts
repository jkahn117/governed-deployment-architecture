import { describe, expect, it } from "vitest";

import {
  canRetryArchiveCleanup,
  partitionDashboardApps,
  shouldRedirectArchivedApp,
} from "../src/lib/app-lifecycle";
import type { DashboardAppSummary } from "../src/lib/mock-apps";

describe("dashboard app lifecycle", () => {
  it("partitions active and archived apps without changing their order", () => {
    const apps: DashboardAppSummary[] = [
      {
        id: "app-active-one",
        slug: "active-one",
        name: "Active One",
        publicUrl: "https://active-one.apps.gda.local/",
        status: "active",
      },
      {
        id: "app-archived",
        slug: "archived",
        name: "Archived",
        publicUrl: "https://archived.apps.gda.local/",
        status: "archived",
        archiveCleanup: {
          status: "failed",
          workflowInstanceId: "archive-app-archived",
          failedStage: "delete-worker",
          error: "deletion failed",
          updatedAt: "2026-07-29T00:00:00.000Z",
        },
      },
      {
        id: "app-active-two",
        slug: "active-two",
        name: "Active Two",
        publicUrl: "https://active-two.apps.gda.local/",
        status: "active",
      },
    ];

    expect(partitionDashboardApps(apps)).toEqual({
      activeApps: [apps[0], apps[2]],
      archivedApps: [apps[1]],
    });
    expect(apps.map((app) => app.id)).toEqual(["app-active-one", "app-archived", "app-active-two"]);
  });

  it("redirects archived detail reads and exposes retry only after cleanup failure", () => {
    const archivedApp: DashboardAppSummary = {
      id: "app-archived",
      slug: "archived",
      name: "Archived",
      publicUrl: "https://archived.apps.gda.local/",
      status: "archived",
      archiveCleanup: {
        status: "failed",
        workflowInstanceId: "archive-app-archived",
        failedStage: "delete-user-script",
        error: "deletion failed",
        updatedAt: "2026-07-29T00:00:00.000Z",
      },
    };

    expect(shouldRedirectArchivedApp(archivedApp.status)).toBe(true);
    expect(canRetryArchiveCleanup(archivedApp)).toBe(true);
    expect(
      canRetryArchiveCleanup({
        ...archivedApp,
        archiveCleanup: { ...archivedApp.archiveCleanup!, status: "running" },
      }),
    ).toBe(false);
  });
});
