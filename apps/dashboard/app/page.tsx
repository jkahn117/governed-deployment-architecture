import { ArrowRight, BookOpen, Boxes } from "lucide-react";
import { Suspense } from "react";

import { ArchiveAppControl } from "@/components/archive-app-control";
import { MetricsOverviewWithHorizon } from "@/components/metrics-overview-with-horizon";
import { MetricsSkeleton } from "@/components/section-skeletons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { canRetryArchiveCleanup, partitionDashboardApps } from "@/lib/app-lifecycle";
import { listApps } from "@/lib/control-plane-client";
import { getMetricsOverview } from "@/lib/metrics-client";
import {
  DEFAULT_METRICS_HORIZON,
  isMetricsHorizon,
  type MetricsHorizon,
} from "@/lib/metrics-types";

// App list page (server component). The dashboard entry point: tenant-scoped
// metrics followed by a listing of every governed app the tenant owns. App
// creation now happens outside the dashboard, so this view is read-only.
//
// The app list needs `listApps` before it can render (cards depend on it), so
// that read stays on the critical path. The metrics WAE query only needs the
// slug list, so it is moved behind a Suspense boundary (MetricsSection): the
// app cards paint as soon as `listApps` resolves and the metrics card streams
// in when the Analytics Engine query returns, instead of both waiting on the
// slower of the two.
export default async function AppListPage({
  searchParams,
}: {
  searchParams: Promise<{ mt?: string | string[] }>;
}) {
  const resolvedSearchParams = await searchParams;
  const horizon = readHorizon(resolvedSearchParams.mt);
  const apps = await listApps();
  const { activeApps, archivedApps } = partitionDashboardApps(apps);
  // Include the immutable app id as well as the public slug. Older app-router
  // deployments wrote the id into blob5, while current deployments write the
  // slug; both values are already tenant-scoped by listApps.
  const activeAppMetricKeys = activeApps.flatMap((app) => [app.slug, app.id]);

  return (
    <main className="mx-auto w-full max-w-5xl px-6 py-12">
      <header className="mb-10 flex items-start justify-between gap-6">
        <div className="flex items-center gap-3">
          <span className="bg-primary text-primary-foreground flex size-10 items-center justify-center rounded-lg">
            <Boxes className="size-5" />
          </span>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Apps</h1>
            <p className="text-muted-foreground text-sm">
              Governed apps and platform metrics for your tenant.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <a href="/getting-started">
              <BookOpen />
              Getting Started
            </a>
          </Button>
          <Button asChild variant="secondary" size="sm">
            <a href="/platform">Platform Overview</a>
          </Button>
        </div>
      </header>

      {/* Tenant-level metrics: aggregated across only this tenant's app slugs.
          Streamed behind Suspense so the app list below is not blocked on the
          (slow) WAE query; the metrics card fills in when it resolves. */}
      <Suspense fallback={<MetricsSkeleton />}>
        <MetricsSection appMetricKeys={activeAppMetricKeys} horizon={horizon} />
      </Suspense>

      {activeApps.length === 0 ? (
        <div className="bg-card flex flex-col items-center justify-center rounded-xl border p-12 text-center shadow-sm">
          <span className="bg-primary/10 text-primary mb-4 flex size-14 items-center justify-center rounded-full">
            <BookOpen className="size-7" />
          </span>
          <h2 className="mb-2 text-xl font-semibold">
            {apps.length === 0 ? "No apps yet" : "No active apps"}
          </h2>
          <p className="text-muted-foreground mb-6 max-w-sm text-sm">
            {apps.length === 0
              ? "Apps created through the governed deployment MCP server will appear here. Follow the getting started guide to connect your LLM client."
              : "Archived apps remain in your tenant history below."}
          </p>
          {apps.length === 0 ? (
            <Button asChild size="lg">
              <a href="/getting-started">
                <BookOpen />
                Getting Started
              </a>
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {activeApps.map((app) => (
            <Card key={app.id} className="hover:border-primary/40 transition-colors">
              <CardHeader>
                <CardTitle>{app.name}</CardTitle>
                <CardDescription>
                  <a
                    href={app.publicUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:text-foreground underline underline-offset-2 transition-colors"
                  >
                    {app.publicUrl}
                  </a>
                </CardDescription>
                <CardAction>
                  <Badge variant="secondary">{app.slug}</Badge>
                </CardAction>
              </CardHeader>
              <CardContent>
                <Button asChild variant="outline" size="sm">
                  <a href={`/apps/${app.id}`}>
                    View app
                    <ArrowRight />
                  </a>
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {archivedApps.length > 0 ? (
        <section className="mt-10 border-t pt-8" aria-labelledby="archived-apps">
          <div className="mb-4">
            <h2 id="archived-apps" className="text-lg font-semibold">
              Archived apps
            </h2>
            <p className="text-muted-foreground text-sm">
              Archived apps cannot be restored or opened.
            </p>
          </div>
          <div className="space-y-3">
            {archivedApps.map((app) => {
              const cleanup = app.archiveCleanup;
              const cleanupStatus = cleanup?.status ?? "pending";

              return (
                <div
                  key={app.id}
                  className="bg-card flex flex-wrap items-center justify-between gap-4 rounded-lg border px-4 py-3"
                >
                  <div>
                    <p className="font-medium">{app.name}</p>
                    {canRetryArchiveCleanup(app) ? (
                      <p className="text-destructive text-xs">
                        {cleanup?.failedStage ? `${cleanup.failedStage}: ` : ""}
                        {cleanup?.error ?? "Cleanup failed."}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-3">
                    <Badge variant={cleanupStatus === "failed" ? "destructive" : "secondary"}>
                      Cleanup {cleanupStatus}
                    </Badge>
                    {cleanupStatus === "failed" ? (
                      <ArchiveAppControl appId={app.id} appName={app.name} mode="retry" />
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </main>
  );
}

// Server component that fetches the platform-scoped metrics for the tenant's
// active app identifiers and renders the metrics card. Lives behind a Suspense
// boundary in the page so the app list paints first and this WAE query streams
// in independently. Tenant isolation is preserved: the slug allow-list is
// derived server-side from the tenant's own apps and never crosses to the client.
async function MetricsSection({
  appMetricKeys,
  horizon,
}: {
  appMetricKeys: string[];
  horizon: MetricsHorizon;
}) {
  const metricsData = await getMetricsOverview(appMetricKeys, horizon);
  return (
    <MetricsOverviewWithHorizon
      scope="platform"
      appMetricKeys={appMetricKeys}
      initialMetrics={metricsData}
      initialHorizon={horizon}
    />
  );
}

function readHorizon(value: string | string[] | undefined): MetricsHorizon {
  const candidate = Array.isArray(value) ? value[0] : value;
  return isMetricsHorizon(candidate) ? candidate : DEFAULT_METRICS_HORIZON;
}
