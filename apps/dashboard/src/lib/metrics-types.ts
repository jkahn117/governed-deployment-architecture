// Client-safe metrics types and horizon configuration shared by server reads and
// dashboard controls. This file intentionally avoids Worker-only imports so
// client components can use the horizon defaults without bundling WAE access.
export type MetricsHorizon = "1h" | "24h" | "7d" | "30d";

export type MetricsOverviewValues = {
  pageViews: number;
  requests: number;
  errors: number;
  avgLatencyMs: number | undefined;
};

export type MetricsOverviewResult =
  | { ok: true; values: MetricsOverviewValues; windowLabel: string }
  | { ok: false; reason: "unconfigured" | "query-failed"; message: string };

export const DEFAULT_METRICS_HORIZON: MetricsHorizon = "30d";

export function isMetricsHorizon(value: string | undefined): value is MetricsHorizon {
  return value === "1h" || value === "24h" || value === "7d" || value === "30d";
}
