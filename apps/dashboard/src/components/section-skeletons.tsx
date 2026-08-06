import { BarChart3 } from "lucide-react";

import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

// Streamed-section skeletons. These render as the `fallback` for the Suspense
// boundaries around the metrics card and the app-detail tabs so the page paints
// its shell immediately and each section's placeholder is swapped for real
// content when its server fetch resolves. Purely presentational (no hooks), so
// they are safe to render from server components.

// Mirrors the MetricsOverview layout: an icon + title header row with a trailing
// badge, then a four-tile grid where each tile has a label, an icon chip, and a
// big value line. Keeping the shape stable avoids a layout shift when the real
// card streams in.
export function MetricsSkeleton() {
  return (
    <section className="mb-8">
      <div className="mb-4 flex items-center gap-3">
        <span className="flex size-8 items-center justify-center rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
          <BarChart3 className="size-4" />
        </span>
        <div className="flex flex-col gap-1">
          <Skeleton className="h-4 w-20" />
          <Skeleton className="h-3 w-32" />
        </div>
        <Skeleton className="ml-auto h-5 w-24 rounded-full" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Card key={i} className="gap-0 px-4 py-4">
            <div className="flex items-start justify-between gap-2">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="size-9 rounded-lg" />
            </div>
            <Skeleton className="mt-2 h-7 w-16" />
          </Card>
        ))}
      </div>
    </section>
  );
}

// Generic tab-content skeleton: a card-shaped block with a header and a few
// content lines. Used by the streamed app-detail tabs (diff, logs, policy,
// config, build) so each tab shows a consistent placeholder before its data
// resolves.
export function TabSkeleton() {
  return (
    <Card className="gap-0">
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <Skeleton className="size-4 rounded" />
        <Skeleton className="h-4 w-40" />
      </div>
      <div className="flex flex-col gap-3 px-4 py-4">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-5/6" />
      </div>
    </Card>
  );
}
