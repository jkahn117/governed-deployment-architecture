"use client";

import { useState, useTransition } from "react";

import { MetricsOverview } from "@/components/metrics-overview";
import { getMetricsOverviewAction } from "@/lib/actions";
import {
  DEFAULT_METRICS_HORIZON,
  type MetricsHorizon,
  type MetricsOverviewResult,
} from "@/lib/metrics-types";

// Ordered horizon options shown in the dashboard selector.
const HORIZON_OPTIONS: MetricsHorizon[] = ["1h", "24h", "7d", "30d"];

// Client wrapper around MetricsOverview that adds a time-horizon selector.
// The initial render uses the server-fetched default horizon; changing the
// selector invokes a server action to re-query WAE for the same app scope.
// Tenant isolation is preserved because the page passes the already-scoped
// app-slug allow-list and never changes it on the client.
type MetricsOverviewWithHorizonProps = {
  scope: "platform" | "app";
  appSlugs: string[];
  initialMetrics: MetricsOverviewResult;
  platformWide?: boolean;
};

export function MetricsOverviewWithHorizon({
  scope,
  appSlugs,
  initialMetrics,
  platformWide = false,
}: MetricsOverviewWithHorizonProps) {
  const [metrics, setMetrics] = useState<MetricsOverviewResult>(initialMetrics);
  const [horizon, setHorizon] = useState<MetricsHorizon>(DEFAULT_METRICS_HORIZON);
  const [isPending, startTransition] = useTransition();

  function handleHorizonChange(nextHorizon: MetricsHorizon) {
    if (nextHorizon === horizon) {
      return;
    }

    startTransition(async () => {
      const nextMetrics = await getMetricsOverviewAction(
        appSlugs,
        nextHorizon,
        platformWide,
      );
      setMetrics(nextMetrics);
      setHorizon(nextHorizon);
    });
  }

  const horizonControl = (
    <SegmentedHorizonControl
      activeHorizon={horizon}
      disabled={isPending}
      onChange={handleHorizonChange}
    />
  );

  return (
    <div className={isPending ? "opacity-70 transition-opacity" : undefined}>
      <MetricsOverview scope={scope} metrics={metrics} action={horizonControl} />
    </div>
  );
}

function SegmentedHorizonControl({
  activeHorizon,
  disabled,
  onChange,
}: {
  activeHorizon: MetricsHorizon;
  disabled: boolean;
  onChange: (horizon: MetricsHorizon) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-muted-foreground text-xs font-medium">Time range</span>
      <div className="flex rounded-md border p-0.5">
        {HORIZON_OPTIONS.map((horizon) => (
          <button
            key={horizon}
            type="button"
            disabled={disabled}
            onClick={() => onChange(horizon)}
            className={
              horizon === activeHorizon
                ? "rounded-sm bg-primary px-2 py-1 text-xs font-medium text-primary-foreground disabled:opacity-80"
                : "rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
            }
          >
            {horizon}
          </button>
        ))}
      </div>
    </div>
  );
}
