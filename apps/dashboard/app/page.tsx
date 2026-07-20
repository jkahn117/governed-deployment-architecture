import { ArrowRight, BookOpen, Boxes } from "lucide-react";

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
import { MetricsOverviewWithHorizon } from "@/components/metrics-overview-with-horizon";
import { listApps } from "@/lib/control-plane-client";
import { getMetricsOverview } from "@/lib/metrics-client";

// App list page (server component). The dashboard entry point: tenant-scoped
// metrics followed by a listing of every governed app the tenant owns. App
// creation now happens outside the dashboard, so this view is read-only.
export default async function AppListPage() {
  // getMetricsOverview needs the slug list, so fetch apps first then metrics.
  const apps = await listApps();
  const metricsData = await getMetricsOverview(apps.map((app) => app.slug));

  return (
    <main className="mx-auto w-full max-w-5xl px-6 py-12">
      <header className="mb-10 flex items-start justify-between gap-6">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground">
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

      {/* Tenant-level metrics: aggregated across only this tenant's app slugs. */}
      <MetricsOverviewWithHorizon
        scope="platform"
        appSlugs={apps.map((app) => app.slug)}
        initialMetrics={metricsData}
      />

      {apps.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border bg-card p-12 text-center shadow-sm">
          <span className="mb-4 flex size-14 items-center justify-center rounded-full bg-primary/10 text-primary">
            <BookOpen className="size-7" />
          </span>
          <h2 className="mb-2 text-xl font-semibold">No apps yet</h2>
          <p className="text-muted-foreground mb-6 max-w-sm text-sm">
            Apps created through the governed deployment MCP server will appear
            here. Follow the getting started guide to connect your LLM client.
          </p>
          <Button asChild size="lg">
            <a href="/getting-started">
              <BookOpen />
              Getting Started
            </a>
          </Button>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {apps.map((app) => (
            <Card
              key={app.id}
              className="transition-colors hover:border-primary/40"
            >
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
    </main>
  );
}
