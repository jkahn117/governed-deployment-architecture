"use client";

import { useCallback, useState } from "react";
import type {
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
  Deployment,
  SourceIdentity,
  SourceRepository,
} from "@gda/contracts";

import { BuildSessionView } from "@/components/build-session-view";
import { DeploySection } from "@/components/deploy-section";
import { RepoSection } from "@/components/repo-section";
import { appDeploymentInstructionsAction } from "@/lib/actions";

// Client coordinator for the app detail grid.
//
// It owns the deployment value and renders the deploy/repo/build cards together
// so the live build-session WebSocket (subscribed inside BuildSessionView) can
// drive the deployment card too: when a build settles, BuildSessionView calls
// `onBuildSettled` and we refresh the deployment ONCE. This deliberately avoids
// any polling — see apps/dashboard/AGENTS.md ("no polling").
export function AppDetailLive({
  appId,
  websocketUrl,
  initialBuildAttempt,
  initialBuildSession,
  initialBuildEvents,
  initialDeployment,
  deployedSource,
  sourceRepository,
  needsSourceRepositoryPreparation,
}: {
  appId: string;
  websocketUrl: string | undefined;
  initialBuildAttempt: BuildAttempt | undefined;
  initialBuildSession: BuildSession | undefined;
  initialBuildEvents: BuildProgressEvent[];
  initialDeployment: Deployment | undefined;
  // Source identity of the deployed app version (see DeploySection), resolved on
  // the server from the current build when it matches the deployment.
  deployedSource: SourceIdentity | undefined;
  sourceRepository: SourceRepository | undefined;
  needsSourceRepositoryPreparation: boolean;
}) {
  const [deployment, setDeployment] = useState(initialDeployment);

  // One-shot deployment refresh, triggered by the build-session WebSocket when a
  // build reaches a terminal status. Not a poll: it runs only on that event.
  const refreshDeployment = useCallback(async () => {
    const result = await appDeploymentInstructionsAction(appId);
    if (result.ok) {
      setDeployment(result.data.latestDeployment);
    }
  }, [appId]);

  return (
    <div className="space-y-6">
      {/* Deployment + source repository sit side by side (one row on large
          screens); the live build/preview spans the full width below them. */}
      <div className="grid gap-6 lg:grid-cols-2">
        <DeploySection deployment={deployment} deployedSource={deployedSource} />
        <RepoSection
          sourceRepository={sourceRepository}
          needsPreparation={needsSourceRepositoryPreparation}
        />
      </div>
      <BuildSessionView
        websocketUrl={websocketUrl}
        initialBuildAttempt={initialBuildAttempt}
        initialBuildSession={initialBuildSession}
        initialBuildEvents={initialBuildEvents}
        onBuildSettled={refreshDeployment}
      />
    </div>
  );
}
