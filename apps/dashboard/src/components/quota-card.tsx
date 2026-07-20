import type { GetTenantQuotaUsageResponse } from "@gda/contracts";
import { Gauge } from "lucide-react";

import { Card, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * QuotaCard displays the tenant's current quota usage at a glance.
 *
 * The card is kept compact as a single row: the title on the left and the
 * numeric usage fractions on the right. Values at or above 80% of the limit
 * are shown in a warning color so a reviewer can spot constrained tenants.
 */

type QuotaCardProps = {
  // Undefined when the control-plane call failed; the card renders a graceful
  // fallback in that case so the rest of the page still shows.
  quotaUsage: GetTenantQuotaUsageResponse | undefined;
};

// Returns true when usage has reached or exceeded 80% of the limit.
function isNearLimit(used: number, limit: number): boolean {
  return limit > 0 && used / limit >= 0.8;
}

// Renders a single usage fraction with optional warning styling.
function QuotaMetric({ used, limit }: { used: number; limit: number }) {
  const warn = isNearLimit(used, limit);

  return (
    <span
      className={
        warn
          ? "text-md font-medium tabular-nums text-amber-600 dark:text-amber-400"
          : "text-md font-medium tabular-nums"
      }
    >
      {used} / {limit}
    </span>
  );
}

export function QuotaCard({ quotaUsage }: QuotaCardProps) {
  return (
    <Card className="mb-8">
      <CardHeader className="flex flex-row items-center justify-between py-0">
        <div className="flex items-center gap-3">
          <span className="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Gauge className="size-4" />
          </span>
          <CardTitle className="text-base font-semibold">Quotas</CardTitle>
        </div>
        {quotaUsage === undefined ? (
          // Graceful fallback when the control-plane call fails in local dev or
          // when the bound Worker does not yet have this operation deployed.
          <p className="text-muted-foreground text-sm">Data unavailable</p>
        ) : (
          <div className="flex items-center gap-10 text-sm">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">Apps</span>
              <QuotaMetric
                used={quotaUsage.appCount.used}
                limit={quotaUsage.appCount.limit}
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">Daily Deployments</span>
              <QuotaMetric
                used={quotaUsage.deploymentCount.used}
                limit={quotaUsage.deploymentCount.limit}
              />
            </div>
            {quotaUsage.aiRequestCount === undefined ? null : (
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground">Daily AI Requests</span>
                <QuotaMetric
                  used={quotaUsage.aiRequestCount.used}
                  limit={quotaUsage.aiRequestCount.limit}
                />
              </div>
            )}
          </div>
        )}
      </CardHeader>
    </Card>
  );
}
