import { Activity, BarChart3, Eye, Gauge, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import type { MetricsOverviewResult } from "@/lib/metrics-types";

// Observability metrics surface, shared by the app list (platform scope) and the
// app detail page (single-app scope). The caller supplies either WAE-backed values
// or a graceful unconfigured/error state so page rendering never depends on WAE.
type MetricScope = "platform" | "app";

// One metric tile definition. `accent` carries a low-opacity tint so the row gets
// a little color without competing with the status badges elsewhere on the page.
type MetricTile = {
  key: string;
  label: string;
  icon: LucideIcon;
  accent: string;
  value: (metrics: MetricsOverviewResult | undefined) => string;
};

const METRIC_TILES: MetricTile[] = [
  {
    key: "page-views",
    label: "Page views",
    icon: Eye,
    accent: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
    value: (metrics) => formatCount(metrics?.ok ? metrics.values.pageViews : undefined),
  },
  {
    key: "requests",
    label: "Requests",
    icon: Activity,
    accent: "bg-violet-500/10 text-violet-600 dark:text-violet-400",
    value: (metrics) => formatCount(metrics?.ok ? metrics.values.requests : undefined),
  },
  {
    key: "errors",
    label: "Errors",
    icon: TriangleAlert,
    accent: "bg-rose-500/10 text-rose-600 dark:text-rose-400",
    value: (metrics) => formatCount(metrics?.ok ? metrics.values.errors : undefined),
  },
  {
    key: "latency",
    label: "Avg latency",
    icon: Gauge,
    accent: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
    value: (metrics) => formatLatency(metrics?.ok ? metrics.values.avgLatencyMs : undefined),
  },
];

// Renders the metrics row. `scope` only adjusts the section subtitle so the same
// component reads correctly whether it is aggregating across all apps or scoped to
// one app's detail view.
export function MetricsOverview({
  scope,
  metrics,
  action,
}: {
  scope: MetricScope;
  metrics?: MetricsOverviewResult | undefined;
  action?: ReactNode;
}) {
  // Only the platform-wide view needs a scope subtitle; the app detail page
  // already establishes scope via the page header, so it renders no subtitle.
  const subtitle = scope === "platform" ? "Aggregate across all apps" : undefined;
  const badgeLabel = metrics?.ok
    ? metrics.windowLabel
    : metrics?.reason === "query-failed"
      ? "query error"
      : "not configured";
  // On success the source ("Workers Analytics Engine") added no signal, so the
  // helper line is only used to surface unconfigured/error states as data.
  const helperText = metrics?.ok
    ? undefined
    : (metrics?.message ?? "Metrics are not configured yet.");

  return (
    <section className="mb-8">
      <div className="mb-4 flex items-center gap-3">
        <span className="flex size-8 items-center justify-center rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
          <BarChart3 className="size-4" />
        </span>
        <div className="flex flex-col">
          <h2 className="text-base font-semibold tracking-tight">Metrics</h2>
          {/* Subtitle is platform-only; omitted entirely for app scope. */}
          {subtitle !== undefined ? (
            <span className="text-muted-foreground text-xs">{subtitle}</span>
          ) : null}
        </div>
        {action !== undefined ? (
          <div className="ml-auto flex items-center gap-2">{action}</div>
        ) : (
          <Badge variant="outline" className="ml-auto text-muted-foreground">
            {badgeLabel}
          </Badge>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {METRIC_TILES.map((tile) => (
          <Card key={tile.key} className="gap-0 px-4 py-4">
            <div className="flex items-start justify-between gap-2">
              <span className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
                {tile.label}
              </span>
              <span
                className={`flex size-9 items-center justify-center rounded-lg ${tile.accent}`}
              >
                <tile.icon className="size-4" />
              </span>
            </div>
            {/* Values come from WAE when configured; em dash avoids fake numbers. */}
            <p className="text-foreground mt-2 text-2xl font-semibold tabular-nums">
              {tile.value(metrics)}
            </p>
            {/* Only rendered for unconfigured/error states; omitted on success. */}
            {helperText !== undefined ? (
              <p className="text-muted-foreground mt-1 truncate text-xs" title={helperText}>
                {helperText}
              </p>
            ) : null}
          </Card>
        ))}
      </div>
    </section>
  );
}

function formatCount(value: number | undefined): string {
  return value === undefined ? "—" : Intl.NumberFormat("en-US").format(Math.round(value));
}

function formatLatency(value: number | undefined): string {
  if (value === undefined) {
    return "—";
  }

  if (value < 1000) {
    return `${Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value)} ms`;
  }

  return `${Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value / 1000)} s`;
}
