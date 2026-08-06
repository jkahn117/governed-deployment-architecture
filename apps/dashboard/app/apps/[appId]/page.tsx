import { templates, templateVersions } from "@gda/template-registry";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { redirect } from "next/navigation";
import { Suspense } from "react";

import { AppDetailLive } from "@/components/app-detail-live";
import { AppDetailTabs } from "@/components/app-detail-tabs";
import { AppLogsPanel } from "@/components/app-logs-panel";
import { ArchiveAppControl } from "@/components/archive-app-control";
import { BuildSessionView } from "@/components/build-session-view";
import { CapabilityBadges } from "@/components/capability-badges";
import { ConfigTab } from "@/components/config-tab";
import { DiffTab } from "@/components/diff-tab";
import { MetricsOverviewWithHorizon } from "@/components/metrics-overview-with-horizon";
import { PolicyTab } from "@/components/policy-tab";
import { MetricsSkeleton, TabSkeleton } from "@/components/section-skeletons";
import { SqlConsole } from "@/components/sql-console";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { shouldRedirectArchivedApp } from "@/lib/app-lifecycle";
import {
  buildFixedAppUrl,
  getAppConfig,
  getAppDeploymentInstructions,
  getAppLogs,
  getCurrentBuildForApp,
  listAppPolicyDecisions,
  listAppVersions,
} from "@/lib/control-plane-client";
import { getMetricsOverview } from "@/lib/metrics-client";
import {
  DEFAULT_METRICS_HORIZON,
  isMetricsHorizon,
  type MetricsHorizon,
} from "@/lib/metrics-types";

// App detail page (server component). Governance view for one app: deployment
// status + source repository (real control-plane reads) and a live build/preview
// view with the single Approve write.
//
// Latency model: only `getAppDeploymentInstructions` is on the critical path —
// it gates the archived-app redirect, the header, and the per-tab visibility
// flags (e.g. isWorkerApp). Every other read (metrics, current build, policy,
// logs, versions, config) is independent and moved behind its own Suspense
// boundary in a dedicated async server component. This collapses the previous
// 7-step serial waterfall into one gating read plus a fan-out of concurrent
// streamed sections, so the shell + header paint as soon as instructions
// resolves and each tab/metrics card fills in when its own fetch returns.
export default async function AppDetailPage({
  params,
  searchParams,
}: {
  // Next.js 16 / vinext: route params are async.
  params: Promise<{ appId: string }>;
  searchParams: Promise<{ mt?: string | string[] }>;
}) {
  const { appId } = await params;
  const resolvedSearchParams = await searchParams;
  const horizon = readHorizon(resolvedSearchParams.mt);

  // Real, single-read deployment + repo status (only needs the app id).
  const instructions = await getAppDeploymentInstructions(appId);
  // Archived apps have no detail view. Redirect before any secondary read can
  // expose stale information; the streamed sections below are never rendered.
  if (instructions.ok && shouldRedirectArchivedApp(instructions.data.app.status)) {
    redirect("/");
  }

  const headerTitle = instructions.ok ? instructions.data.app.name : appId;
  // worker-app templates own a D1 database, so they get the governed SQL console
  // (ADR-0003). static-app templates have no database, so it is hidden for them.
  const isWorkerApp =
    instructions.ok &&
    templates.find((template) => template.id === instructions.data.app.templateId)?.kind ===
      "worker-app";
  // Capability declarations come from the immutable template version selected for
  // the app; grant state comes from the app record returned by the existing read.
  const declaredCapabilities = instructions.ok
    ? (templateVersions.find(
        (templateVersion) => templateVersion.id === instructions.data.app.templateVersionId,
      )?.capabilities ?? [])
    : [];
  // Customer-facing slug: the stable public identifier, shown alongside the
  // internal app name so both are visible from the detail header.
  const appSlug = instructions.ok ? instructions.data.app.slug : undefined;
  // Fixed public app URL derived from the app record's slug. Always available
  // once the app exists, so it renders even before the first deployment.
  const fixedAppUrl = appSlug !== undefined ? buildFixedAppUrl(appSlug) : undefined;

  return (
    <main className="mx-auto w-full max-w-5xl px-6 py-12">
      <div className="mb-6">
        <Button asChild variant="ghost" size="sm">
          <a href="/">
            <ArrowLeft />
            All apps
          </a>
        </Button>
      </div>

      <header className="mb-8 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            {/* Internal app name. */}
            <h1 className="text-2xl font-semibold tracking-tight">{headerTitle}</h1>
            {/* Customer-facing slug. */}
            {appSlug ? <Badge variant="secondary">{appSlug}</Badge> : null}
            {instructions.ok ? (
              <CapabilityBadges
                declaredCapabilities={declaredCapabilities}
                capabilityGrants={instructions.data.app.capabilityGrants}
              />
            ) : null}
          </div>
          {fixedAppUrl ? (
            <a
              href={fixedAppUrl}
              target="_blank"
              rel="noreferrer"
              className="text-muted-foreground inline-flex items-center gap-1 text-sm underline underline-offset-4"
            >
              {fixedAppUrl}
              <ExternalLink className="size-3" />
            </a>
          ) : null}
        </div>
        {instructions.ok ? (
          <ArchiveAppControl appId={appId} appName={instructions.data.app.name} mode="confirm" />
        ) : null}
      </header>

      {/* Surface a read failure as data (e.g. a mock id 404). */}
      {instructions.ok ? null : (
        <Card className="border-destructive/40 mb-6">
          <CardHeader>
            <CardTitle className="text-base">Control plane could not load this app</CardTitle>
          </CardHeader>
          <CardContent className="text-muted-foreground text-sm">
            {instructions.status === 0
              ? "The control plane is unreachable (is gda-control-plane running?)."
              : `${instructions.error} (status ${instructions.status}). Mock app ids will 404 until you seed real ids from the control-plane store.`}
          </CardContent>
        </Card>
      )}

      {/* Per-app metrics: always above the tabs, gives context before diving in.
          Streamed behind Suspense so the header + tabs are not blocked on the
          WAE query. The slug comes from the tenant-checked instructions read, so
          the scoped allow-list never reaches the client. */}
      {instructions.ok && appSlug ? (
        <Suspense fallback={<MetricsSkeleton />}>
          <AppMetricsSection appId={appId} slug={appSlug} horizon={horizon} />
        </Suspense>
      ) : null}

      {/* Tabbed interface: Build (default), Diff, Logs, Policy, Config,
          Database (worker-app only). Each tab's initial data is fetched inside
          its own Suspense boundary so the shell streams immediately and tabs
          fill in concurrently. Panes stay mounted once resolved (Radix keeps
          them in the DOM), preserving the build-session Agent WebSocket across
          tab switches. The Build tab is server-rendered with the live
          coordination DO; the others are read-only governance views. */}
      <AppDetailTabs
        appId={appId}
        isWorkerApp={isWorkerApp}
        buildTabContent={
          <Suspense fallback={<TabSkeleton />}>
            <BuildTabSection appId={appId} instructions={instructions} />
          </Suspense>
        }
        diffTabContent={
          <Suspense fallback={<TabSkeleton />}>
            <DiffTabSection appId={appId} />
          </Suspense>
        }
        logsTabContent={
          <Suspense fallback={<TabSkeleton />}>
            <LogsTabSection appId={appId} />
          </Suspense>
        }
        policyTabContent={
          <Suspense fallback={<TabSkeleton />}>
            <PolicyTabSection appId={appId} />
          </Suspense>
        }
        configTabContent={
          <Suspense fallback={<TabSkeleton />}>
            <ConfigTabSection appId={appId} />
          </Suspense>
        }
        databaseTabContent={isWorkerApp ? <SqlConsole appId={appId} /> : null}
      />
    </main>
  );
}

// ─── Streamed tab sections ───────────────────────────────────────────────────
// Each section is an async server component that performs its own control-plane
// read and renders the corresponding tab with its initial data. They are
// siblings behind separate Suspense boundaries, so they execute concurrently
// (the runtime fans them out) rather than serially, and each streams into the
// document when its own fetch settles. The page no longer awaits any of them.

// Per-app metrics card. Scoped to the single slug resolved from the
// tenant-checked instructions read.
async function AppMetricsSection({
  appId,
  slug,
  horizon,
}: {
  appId: string;
  slug: string;
  horizon: MetricsHorizon;
}) {
  // Support both metric dimensions used by deployed app-router versions. Both
  // identifiers come from the tenant-checked control-plane read above.
  const metricKeys = [slug, appId];
  const metrics = await getMetricsOverview(metricKeys, horizon);
  return (
    <MetricsOverviewWithHorizon
      scope="app"
      appMetricKeys={metricKeys}
      initialMetrics={metrics}
      initialHorizon={horizon}
    />
  );
}

function readHorizon(value: string | string[] | undefined): MetricsHorizon {
  const candidate = Array.isArray(value) ? value[0] : value;
  return isMetricsHorizon(candidate) ? candidate : DEFAULT_METRICS_HORIZON;
}

// Build tab. Needs the instructions read (deployment + repo fields, already
// resolved in the page) plus the current build snapshot, which it fetches
// itself. Taking the full discriminated `instructions` result lets us narrow on
// `.ok` so the success-only fields stay type-safe without assertions. The
// deployed-source label is only shown when the current build's app version
// matches the deployment's, so an in-flight newer build never mislabels the
// active deployment.
async function BuildTabSection({
  appId,
  instructions,
}: {
  appId: string;
  instructions: Awaited<ReturnType<typeof getAppDeploymentInstructions>>;
}) {
  const currentBuild = await getCurrentBuildForApp(appId);
  const snapshotData = currentBuild.ok ? currentBuild.data : undefined;
  const latestDeployment = instructions.ok ? instructions.data.latestDeployment : undefined;
  const deployedSource =
    snapshotData?.buildAttempt?.appVersionId !== undefined &&
    snapshotData.buildAttempt.appVersionId === latestDeployment?.appVersionId
      ? snapshotData.buildAttempt.sourceIdentity
      : undefined;

  return instructions.ok ? (
    <AppDetailLive
      appId={appId}
      websocketUrl={snapshotData?.buildSession?.websocketUrl}
      initialBuildAttempt={snapshotData?.buildAttempt}
      initialBuildSession={snapshotData?.buildSession}
      initialBuildEvents={snapshotData?.buildEvents ?? []}
      initialDeployment={latestDeployment}
      deployedSource={deployedSource}
      sourceRepository={instructions.data.sourceRepository}
      needsSourceRepositoryPreparation={instructions.data.needsSourceRepositoryPreparation}
    />
  ) : (
    // Instructions failed (e.g. a mock id 404): still show the build view alone.
    <BuildSessionView
      websocketUrl={snapshotData?.buildSession?.websocketUrl}
      initialBuildAttempt={snapshotData?.buildAttempt}
      initialBuildSession={snapshotData?.buildSession}
      initialBuildEvents={snapshotData?.buildEvents ?? []}
    />
  );
}

// Diff tab: retained AppVersions (source commit history + path summaries).
async function DiffTabSection({ appId }: { appId: string }) {
  const versionsResult = await listAppVersions(appId);
  const initialVersions = versionsResult.ok ? versionsResult.data.versions : [];
  const initialActiveAppVersionId = versionsResult.ok
    ? versionsResult.data.activeAppVersionId
    : undefined;
  const loadError = versionsResult.ok
    ? undefined
    : versionsResult.status === 0
      ? "The control plane is unreachable."
      : `${versionsResult.error} (status ${versionsResult.status})`;

  return (
    <DiffTab
      appId={appId}
      initialVersions={initialVersions}
      initialActiveAppVersionId={initialActiveAppVersionId}
      loadError={loadError}
    />
  );
}

// Logs tab: recent Tail-Worker entries. Empty array is the safe default when the
// Tail Worker has not written entries yet or WAE is unconfigured.
async function LogsTabSection({ appId }: { appId: string }) {
  const logsResult = await getAppLogs(appId);
  const initialLogs = logsResult.ok ? logsResult.data.logs : [];

  return <AppLogsPanel appId={appId} initialLogs={initialLogs} />;
}

// Policy tab: governance audit history for reviewers.
async function PolicyTabSection({ appId }: { appId: string }) {
  const policyResult = await listAppPolicyDecisions(appId);
  const initialPolicyDecisions = policyResult.ok ? policyResult.data.policyDecisions : [];

  return <PolicyTab appId={appId} initialDecisions={initialPolicyDecisions} />;
}

// Config tab: platform-synthesized wrangler config for the latest deployment —
// what the platform actually deployed on the tenant's behalf.
async function ConfigTabSection({ appId }: { appId: string }) {
  const configResult = await getAppConfig(appId);
  const initialConfig = configResult.ok ? configResult.data.config : undefined;
  const configLoadError = configResult.ok
    ? undefined
    : configResult.status === 0
      ? "The control plane is unreachable."
      : `${configResult.error} (status ${configResult.status})`;

  return <ConfigTab appId={appId} initialConfig={initialConfig} loadError={configLoadError} />;
}
