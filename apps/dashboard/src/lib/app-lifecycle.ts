import type { DashboardAppSummary } from "./mock-apps";

// Partitions the tenant app read model once so archived apps cannot leak into
// active-only dashboard cards or metrics queries.
export function partitionDashboardApps(apps: readonly DashboardAppSummary[]): {
  activeApps: DashboardAppSummary[];
  archivedApps: DashboardAppSummary[];
} {
  const activeApps: DashboardAppSummary[] = [];
  const archivedApps: DashboardAppSummary[] = [];

  for (const app of apps) {
    if (app.status === "archived") {
      archivedApps.push(app);
    } else {
      activeApps.push(app);
    }
  }

  return { activeApps, archivedApps };
}

// Keeps detail redirects and retry visibility tied to lifecycle state rather than UI text.
export function shouldRedirectArchivedApp(status: DashboardAppSummary["status"]): boolean {
  return status === "archived";
}

export function canRetryArchiveCleanup(app: DashboardAppSummary): boolean {
  return app.status === "archived" && app.archiveCleanup?.status === "failed";
}
