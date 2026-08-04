import { ArrowLeft, ExternalLink } from "lucide-react";
import { redirect } from "next/navigation";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AppDetailLive } from "@/components/app-detail-live";
import { ArchiveAppControl } from "@/components/archive-app-control";
import { AppLogsPanel } from "@/components/app-logs-panel";
import { AppDetailTabs } from "@/components/app-detail-tabs";
import { BuildSessionView } from "@/components/build-session-view";
import { CapabilityBadges } from "@/components/capability-badges";
import { ConfigTab } from "@/components/config-tab";
import { DiffTab } from "@/components/diff-tab";
import { MetricsOverviewWithHorizon } from "@/components/metrics-overview-with-horizon";
import { PolicyTab } from "@/components/policy-tab";
import { SqlConsole } from "@/components/sql-console";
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
import { shouldRedirectArchivedApp } from "@/lib/app-lifecycle";
import { templates, templateVersions } from "@gda/template-registry";

// App detail page (server component). Governance view for one app: deployment
// status + source repository (real control-plane reads) and a live build/preview
// view with the single Approve write. Build discovery is app-scoped: the initial
// render reads the current build by app id, and the client view refreshes it
// while the page is open so a newly started build takes over the view.
export default async function AppDetailPage({
  params,
}: {
  // Next.js 16 / vinext: route params are async.
  params: Promise<{ appId: string }>;
}) {
  const { appId } = await params;

  // Real, single-read deployment + repo status (only needs the app id).
  const instructions = await getAppDeploymentInstructions(appId);
  // Archived apps have no detail view. Redirect before metrics, build, policy,
  // logs, versions, or config requests can expose stale secondary information.
  if (instructions.ok && shouldRedirectArchivedApp(instructions.data.app.status)) {
    redirect("/");
  }
  // Per-app metrics are scoped to this one slug. The instructions read above is
  // tenant-checked by the control plane (404 on mismatch), so reaching this branch
  // already proves the caller's tenant owns the app.
  const metrics = instructions.ok
    ? await getMetricsOverview([instructions.data.app.slug])
    : undefined;
  // App-scoped build discovery: the current build for this app, found by app id
  // alone (no commit SHA). The client view re-queries this to switch to a newer
  // build if one starts while the page is open.
  const currentBuild = await getCurrentBuildForApp(appId);
  const snapshotData = currentBuild.ok ? currentBuild.data : undefined;

  // Source commit (branch@sha) shown as the deployed version label. The
  // Deployment record only stores an app version id, so we resolve a readable
  // source from the current build — but only when that build produced the very
  // app version the deployment serves, so an in-flight newer build never
  // mislabels the active deployment. Otherwise the card falls back to the id.
  const latestDeployment = instructions.ok
    ? instructions.data.latestDeployment
    : undefined;
  const deployedSource =
    snapshotData?.buildAttempt?.appVersionId !== undefined &&
    snapshotData.buildAttempt.appVersionId === latestDeployment?.appVersionId
      ? snapshotData.buildAttempt.sourceIdentity
      : undefined;

  const headerTitle = instructions.ok ? instructions.data.app.name : appId;
  // worker-app templates own a D1 database, so they get the governed SQL console
  // (ADR-0003). static-app templates have no database, so it is hidden for them.
  const isWorkerApp =
    instructions.ok &&
    templates.find(
      (template) => template.id === instructions.data.app.templateId,
    )?.kind === "worker-app";
  // Capability declarations come from the immutable template version selected for
  // the app; grant state comes from the app record returned by the existing read.
  const declaredCapabilities = instructions.ok
    ? (templateVersions.find(
        (templateVersion) =>
          templateVersion.id === instructions.data.app.templateVersionId,
      )?.capabilities ?? [])
    : [];
  // Customer-facing slug: the stable public identifier, shown alongside the
  // internal app name so both are visible from the detail header.
  const appSlug = instructions.ok ? instructions.data.app.slug : undefined;
  // Fixed public app URL derived from the app record's slug. Always available
  // once the app exists, so it renders even before the first deployment.
  const fixedAppUrl =
    appSlug !== undefined ? buildFixedAppUrl(appSlug) : undefined;

  // Governance audit data for the Policy tab — server-fetched to avoid a client
  // waterfall; the tab component can re-fetch on demand.
  const policyResult = await listAppPolicyDecisions(appId);
  const initialPolicyDecisions = policyResult.ok
    ? policyResult.data.policyDecisions
    : [];

  // Log entries for the Logs tab — empty array is the safe default when the Tail
  // Worker has not written entries yet or WAE is unconfigured.
  const logsResult = await getAppLogs(appId);
  const initialLogs = logsResult.ok ? logsResult.data.logs : [];

  // Retained AppVersions for the Diff tab (source commit history + path summaries).
  const versionsResult = await listAppVersions(appId);
  const initialVersions = versionsResult.ok ? versionsResult.data.versions : [];
  const initialActiveAppVersionId = versionsResult.ok
    ? versionsResult.data.activeAppVersionId
    : undefined;
  const versionsLoadError = versionsResult.ok
    ? undefined
    : versionsResult.status === 0
      ? "The control plane is unreachable."
      : `${versionsResult.error} (status ${versionsResult.status})`;

  // Platform-synthesized wrangler config for the Config tab — what the platform
  // actually deployed on the tenant's behalf. Server-fetched to avoid a client
  // waterfall; the tab component can re-fetch on demand.
  const configResult = await getAppConfig(appId);
  const initialConfig = configResult.ok ? configResult.data.config : undefined;
  const configLoadError = configResult.ok
    ? undefined
    : configResult.status === 0
      ? "The control plane is unreachable."
      : `${configResult.error} (status ${configResult.status})`;

  // Build tab content: always rendered; contains the live coordination DO.
  const buildTabContent = instructions.ok ? (
    <AppDetailLive
      appId={appId}
      websocketUrl={snapshotData?.buildSession?.websocketUrl}
      initialBuildAttempt={snapshotData?.buildAttempt}
      initialBuildSession={snapshotData?.buildSession}
      initialBuildEvents={snapshotData?.buildEvents ?? []}
      initialDeployment={instructions.data.latestDeployment}
      deployedSource={deployedSource}
      sourceRepository={instructions.data.sourceRepository}
      needsSourceRepositoryPreparation={
        instructions.data.needsSourceRepositoryPreparation
      }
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
            <h1 className="text-2xl font-semibold tracking-tight">
              {headerTitle}
            </h1>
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
          <ArchiveAppControl
            appId={appId}
            appName={instructions.data.app.name}
            mode="confirm"
          />
        ) : null}
      </header>

      {/* Surface a read failure as data (e.g. a mock id absent from the store). */}
      {instructions.ok ? null : (
        <Card className="border-destructive/40 mb-6">
          <CardHeader>
            <CardTitle className="text-base">
              Control plane could not load this app
            </CardTitle>
          </CardHeader>
          <CardContent className="text-muted-foreground text-sm">
            {instructions.status === 0
              ? "The control plane is unreachable (is gda-control-plane running?)."
              : `${instructions.error} (status ${instructions.status}). Mock app ids will 404 until you seed real ids from the control-plane store.`}
          </CardContent>
        </Card>
      )}

      {/* Per-app metrics: always above the tabs, gives context before diving in. */}
      {instructions.ok && metrics !== undefined ? (
        <MetricsOverviewWithHorizon
          scope="app"
          appSlugs={[instructions.data.app.slug]}
          initialMetrics={metrics}
        />
      ) : null}

      {/* Tabbed interface: Build (default), Diff, Logs, Policy, Database (worker-app only). */}
      <AppDetailTabs
        appId={appId}
        isWorkerApp={isWorkerApp}
        buildTabContent={buildTabContent}
        diffTabContent={
          <DiffTab
            appId={appId}
            initialVersions={initialVersions}
            initialActiveAppVersionId={initialActiveAppVersionId}
            loadError={versionsLoadError}
          />
        }
        logsTabContent={
          <AppLogsPanel appId={appId} initialLogs={initialLogs} />
        }
        policyTabContent={
          <PolicyTab appId={appId} initialDecisions={initialPolicyDecisions} />
        }
        configTabContent={
          <ConfigTab
            appId={appId}
            initialConfig={initialConfig}
            loadError={configLoadError}
          />
        }
        databaseTabContent={isWorkerApp ? <SqlConsole appId={appId} /> : null}
      />
    </main>
  );
}
