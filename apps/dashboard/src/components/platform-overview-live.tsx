"use client";

import type {
  BuildAttemptStatus,
  GetPlatformOverviewResponse,
  PlatformBuildRow,
  PlatformBuildSummary,
  PlatformOverviewHorizon,
  PlatformUserSummary,
} from "@gda/contracts";
import { GitBranch, Users } from "lucide-react";
import { useState, useTransition } from "react";

import { LocalTime } from "@/components/local-time";
import { MetricsOverview } from "@/components/metrics-overview";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getPlatformOverviewDataAction, type PlatformOverviewDataResult } from "@/lib/actions";
import type { ControlPlaneResult } from "@/lib/control-plane-client";
import type { MetricsOverviewResult } from "@/lib/metrics-types";

const HORIZON_OPTIONS: PlatformOverviewHorizon[] = ["1h", "24h", "7d", "30d"];

// Client coordinator for the platform overview. It keeps the segmented control's
// polished look while refreshing WAE metrics and control-plane rollups through a
// server action instead of navigating the whole page.
export function PlatformOverviewLive({
  initialHorizon,
  initialMetrics,
  initialOverview,
}: {
  initialHorizon: PlatformOverviewHorizon;
  initialMetrics: MetricsOverviewResult;
  initialOverview: ControlPlaneResult<GetPlatformOverviewResponse>;
}) {
  const [horizon, setHorizon] = useState<PlatformOverviewHorizon>(initialHorizon);
  const [data, setData] = useState<PlatformOverviewDataResult>({
    metrics: initialMetrics,
    overview: initialOverview,
  });
  const [isPending, startTransition] = useTransition();

  function handleHorizonChange(nextHorizon: PlatformOverviewHorizon) {
    if (nextHorizon === horizon) {
      return;
    }

    startTransition(async () => {
      const nextData = await getPlatformOverviewDataAction(nextHorizon);
      setData(nextData);
      setHorizon(nextHorizon);
      const url = new URL(window.location.href);
      url.searchParams.set("mt", nextHorizon);
      window.history.replaceState(null, "", url);
    });
  }

  return (
    <div className={isPending ? "opacity-70 transition-opacity" : undefined}>
      <MetricsOverview
        scope="platform"
        metrics={data.metrics}
        action={
          <HorizonButtons
            activeHorizon={horizon}
            disabled={isPending}
            onChange={handleHorizonChange}
          />
        }
      />

      {data.overview.ok ? (
        <>
          <BuildsSection
            summary={data.overview.data.buildSummary}
            builds={data.overview.data.builds}
          />
          <UsersSection users={data.overview.data.users} />
        </>
      ) : (
        <Card className="border-destructive/40">
          <CardHeader>
            <CardTitle className="text-base">
              Control plane could not load platform overview
            </CardTitle>
            <CardDescription>
              {data.overview.status === 0
                ? "The control plane is unreachable."
                : `${data.overview.error} (status ${data.overview.status}).`}
            </CardDescription>
          </CardHeader>
        </Card>
      )}
    </div>
  );
}

function HorizonButtons({
  activeHorizon,
  disabled,
  onChange,
}: {
  activeHorizon: PlatformOverviewHorizon;
  disabled: boolean;
  onChange: (horizon: PlatformOverviewHorizon) => void;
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
                ? "bg-primary text-primary-foreground rounded-sm px-2 py-1 text-xs font-medium disabled:opacity-80"
                : "text-muted-foreground hover:text-foreground rounded-sm px-2 py-1 text-xs font-medium disabled:opacity-50"
            }
          >
            {horizon}
          </button>
        ))}
      </div>
    </div>
  );
}

function BuildsSection({
  summary,
  builds,
}: {
  summary: PlatformBuildSummary;
  builds: PlatformBuildRow[];
}) {
  return (
    <section className="mb-8">
      <div className="mb-3 flex items-center gap-2">
        <GitBranch className="text-muted-foreground size-4" />
        <h2 className="text-sm font-medium tracking-tight">Builds</h2>
        <span className="text-muted-foreground text-xs">
          Attempts in the selected overview window
        </span>
      </div>

      <div className="mb-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-6">
        <BuildStatCard label="Total" value={summary.total} />
        <BuildStatCard label="Queued" value={summary.queued} />
        <BuildStatCard label="Running" value={summary.running} />
        <BuildStatCard label="Succeeded" value={summary.succeeded} />
        <BuildStatCard label="Failed" value={summary.failed} />
        <BuildStatCard label="Canceled" value={summary.canceled} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Recent build attempts</CardTitle>
          <CardDescription>
            Newest first across every tenant app. This is a snapshot, not a live feed.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {builds.length === 0 ? (
            <p className="text-muted-foreground text-sm">No builds in this window.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-muted-foreground border-b text-xs tracking-wide uppercase">
                  <tr>
                    <th className="py-2 pr-4 font-medium">App</th>
                    <th className="py-2 pr-4 font-medium">Source</th>
                    <th className="py-2 pr-4 font-medium">Status</th>
                    <th className="py-2 pr-4 font-medium">Created</th>
                    <th className="py-2 pr-4 font-medium">Duration</th>
                    <th className="py-2 font-medium">Failure</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {builds.map((row) => (
                    <tr key={row.buildAttempt.id}>
                      <td className="py-3 pr-4 align-top">
                        <div className="font-medium">{row.app?.name ?? row.buildAttempt.appId}</div>
                        <div className="text-muted-foreground text-xs">
                          {row.app?.slug ?? row.buildAttempt.tenantId}
                        </div>
                      </td>
                      <td className="py-3 pr-4 align-top font-mono text-xs">
                        <div>{row.buildAttempt.sourceIdentity.deployBranch}</div>
                        <div className="text-muted-foreground">
                          {shortSha(row.buildAttempt.sourceIdentity.commitSha)}
                        </div>
                      </td>
                      <td className="py-3 pr-4 align-top">
                        <BuildStatusBadge status={row.buildAttempt.status} />
                      </td>
                      <td className="text-muted-foreground py-3 pr-4 align-top">
                        <LocalTime value={row.buildAttempt.createdAt} />
                      </td>
                      <td className="py-3 pr-4 align-top tabular-nums">
                        {formatDuration(row.durationMs)}
                      </td>
                      <td className="text-muted-foreground py-3 align-top">
                        {row.buildAttempt.failureMessage ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

function UsersSection({ users }: { users: PlatformUserSummary[] }) {
  return (
    <section>
      <div className="mb-3 flex items-center gap-2">
        <Users className="text-muted-foreground size-4" />
        <h2 className="text-sm font-medium tracking-tight">Users</h2>
        <span className="text-muted-foreground text-xs">
          Derived from tenant app records for the prototype
        </span>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">User breakout</CardTitle>
          <CardDescription>
            Email is populated from app creator identity when available.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {users.length === 0 ? (
            <p className="text-muted-foreground text-sm">No users yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-muted-foreground border-b text-xs tracking-wide uppercase">
                  <tr>
                    <th className="py-2 pr-4 font-medium">Email</th>
                    <th className="py-2 pr-4 font-medium">Tenant</th>
                    <th className="py-2 pr-4 font-medium">Apps</th>
                    <th className="py-2 pr-4 font-medium">Builds</th>
                    <th className="py-2 font-medium">Last seen</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {users.map((user) => (
                    <tr key={user.tenantId}>
                      <td className="py-3 pr-4 font-medium">{user.email ?? "—"}</td>
                      <td className="text-muted-foreground py-3 pr-4 font-mono text-xs">
                        {user.tenantId}
                      </td>
                      <td className="py-3 pr-4 tabular-nums">{user.appCount}</td>
                      <td className="py-3 pr-4 tabular-nums">{user.buildCount}</td>
                      <td className="text-muted-foreground py-3">
                        <LocalTime value={user.lastSeenAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

function BuildStatCard({ label, value }: { label: string; value: number }) {
  return (
    <Card className="gap-0 px-4 py-4">
      <span className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
        {label}
      </span>
      <p className="mt-2 text-2xl font-semibold tabular-nums">
        {Intl.NumberFormat("en-US").format(value)}
      </p>
    </Card>
  );
}

function BuildStatusBadge({ status }: { status: BuildAttemptStatus }) {
  const variant = status === "failed" ? "destructive" : "secondary";
  return <Badge variant={variant}>{status}</Badge>;
}

function shortSha(commitSha: string): string {
  return commitSha.slice(0, 7);
}

function formatDuration(durationMs: number | undefined): string {
  if (durationMs === undefined) {
    return "—";
  }

  if (durationMs < 1000) {
    return `${durationMs} ms`;
  }

  return `${Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(durationMs / 1000)} s`;
}
