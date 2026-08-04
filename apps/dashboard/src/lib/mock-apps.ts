import type { AppArchiveCleanup } from "@gda/contracts";

/**
 * Dashboard app summary model.
 *
 * The dashboard now reads apps from the real control-plane `listApps` endpoint,
 * but keeps this projected type so list/detail views depend on the small field
 * set they render rather than the full domain contract.
 */

// The fields the dashboard app list needs to render a row and link to detail.
// Build discovery is no longer carried here: the detail view finds builds by app
// id via the control-plane `getCurrentBuildForApp` endpoint, so no mock commit or
// build-attempt coordinates are needed.
export type DashboardAppSummary = {
  id: string;
  slug: string;
  name: string;
  publicUrl: string;
  status: "active" | "archived";
  archivedAt?: string;
  archiveCleanup?: AppArchiveCleanup;
};

// Optional local fallback data for isolated UI experiments. Runtime dashboard
// pages do not call this while the control-plane service binding is available.
const MOCK_APPS: DashboardAppSummary[] = [
  {
    id: "app-customer-demo",
    slug: "customer-demo",
    name: "Customer Demo",
    publicUrl: "https://apps.gda.local/apps/customer-demo/",
    status: "active",
  },
  {
    id: "app-marketing-site",
    slug: "marketing-site",
    name: "Marketing Site",
    publicUrl: "https://apps.gda.local/apps/marketing-site/",
    status: "active",
  },
];

// Returns seeded app summaries for isolated UI experiments.
export async function listMockApps(): Promise<DashboardAppSummary[]> {
  return MOCK_APPS;
}

// Looks up one seeded app by id for isolated UI experiments.
export async function findMockApp(
  appId: string,
): Promise<DashboardAppSummary | undefined> {
  return MOCK_APPS.find((app) => app.id === appId);
}
