import { ArrowLeft, Boxes } from "lucide-react";
import type { PlatformOverviewHorizon } from "@gda/contracts";

import { PlatformOverviewLive } from "@/components/platform-overview-live";
import { Button } from "@/components/ui/button";
import { getPlatformOverview } from "@/lib/control-plane-client";
import { getMetricsOverview } from "@/lib/metrics-client";
import {
  DEFAULT_METRICS_HORIZON,
  type MetricsHorizon,
} from "@/lib/metrics-types";

const HORIZON_OPTIONS: PlatformOverviewHorizon[] = ["1h", "24h", "7d", "30d"];

// Platform overview page for the prototype. It intentionally aggregates across
// tenants; the control-plane read endpoint is marked SHIM(admin-auth) until a
// durable platform-admin role model replaces the current dashboard-access gate.
export default async function PlatformOverviewPage({
  searchParams,
}: {
  searchParams: Promise<{ horizon?: string | string[] }>;
}) {
  const resolvedSearchParams = await searchParams;
  const horizon = readHorizon(resolvedSearchParams.horizon);
  const [metrics, overview] = await Promise.all([
    getMetricsOverview([], horizon, { platformWide: true }),
    getPlatformOverview(horizon),
  ]);

  return (
    <main className="mx-auto w-full max-w-6xl px-6 py-12">
      <div className="mb-6">
        <Button asChild variant="ghost" size="sm">
          <a href="/">
            <ArrowLeft />
            All apps
          </a>
        </Button>
      </div>

      <header className="mb-10 flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <Boxes className="size-5" />
          </span>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              Platform Overview
            </h1>
            <p className="text-muted-foreground text-sm">
              Cross-tenant prototype view of app traffic, build health, and
              users.
            </p>
          </div>
        </div>
      </header>

      <PlatformOverviewLive
        initialHorizon={horizon}
        initialMetrics={metrics}
        initialOverview={overview}
      />
    </main>
  );
}

function readHorizon(
  value: string | string[] | undefined,
): PlatformOverviewHorizon {
  const candidate = Array.isArray(value) ? value[0] : value;

  if (
    candidate !== undefined &&
    HORIZON_OPTIONS.includes(candidate as MetricsHorizon)
  ) {
    return candidate as PlatformOverviewHorizon;
  }

  return DEFAULT_METRICS_HORIZON;
}
