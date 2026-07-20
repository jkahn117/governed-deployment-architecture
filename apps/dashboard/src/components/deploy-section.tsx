import { Rocket } from "lucide-react";
import type { Deployment, SourceIdentity } from "@gda/contracts";

import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { LocalTime } from "@/components/local-time";
import { DeploymentStatusBadge } from "@/components/status-badge";
import { formatDuration, shortCommitSha } from "@/lib/utils";

// Deploy status section (read-only, presentational). Renders the latest
// production deployment's status / timestamps. The public app URL is shown once,
// under the app name in the page header, so it is not duplicated here.
//
// This component does not fetch on its own. The parent AppDetailLive owns the
// `deployment` value and refreshes it off the build-session WebSocket when a
// build settles, so the card updates live without any polling.
export function DeploySection({
  deployment,
  deployedSource,
}: {
  deployment: Deployment | undefined;
  // Source commit (branch@sha) of the app version this deployment serves, when
  // the control plane's current build resolves to the same app version. Lets the
  // card show a meaningful version label instead of the opaque app version id.
  deployedSource: SourceIdentity | undefined;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
            <Rocket className="size-4" />
          </span>
          Deployment
        </CardTitle>
        <CardDescription>Latest production deployment</CardDescription>
        {deployment ? (
          <CardAction>
            <DeploymentStatusBadge status={deployment.status} />
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {deployment === undefined ? (
          <p className="text-muted-foreground">
            No production deployment yet.
          </p>
        ) : (
          <>
            <Field label="Deployment id">
              <code>{deployment.id}</code>
            </Field>
            <Field label="App version">
              {deployedSource ? (
                // Prefer the human-readable source commit for the deployed version.
                <code>
                  {deployedSource.deployBranch}@
                  {shortCommitSha(deployedSource.commitSha)}
                </code>
              ) : (
                <code>{deployment.appVersionId}</code>
              )}
            </Field>
            <Field label="Started">
              <LocalTime value={deployment.createdAt} />
            </Field>
            {deployment.completedAt ? (
              <Field label="Completed">
                <LocalTime value={deployment.completedAt} />
              </Field>
            ) : null}
            {deployment.completedAt ? (
              <Field label="Duration">
                {formatDuration(deployment.createdAt, deployment.completedAt)}
              </Field>
            ) : null}
            {deployment.failureReason ? (
              <p className="text-destructive break-all">{deployment.failureReason}</p>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

// Small label/value row used across the read-only status sections.
function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right break-all">{children}</span>
    </div>
  );
}
