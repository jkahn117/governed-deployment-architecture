"use client";

import { useEffect, useRef, useState } from "react";
import { useAgent } from "agents/react";
import { FileText, Hammer, Rocket } from "lucide-react";
import type {
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
  BuildSourceChangeSummary,
} from "@gda/contracts";

import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { BuildAttemptStatusBadge } from "@/components/status-badge";
import { LocalTime } from "@/components/local-time";
import { approveBuildAction } from "@/lib/actions";
import { formatDuration, shortCommitSha } from "@/lib/utils";

type BuildSessionAgentState = {
  buildAttempt: BuildAttempt | undefined;
  buildSession: BuildSession | undefined;
  buildEvents: BuildProgressEvent[];
};

// Live build + preview view (client component).
//
// Hydrates from the server-fetched snapshot, then connects to the build-session
// Agent WebSocket for live updates. Connection failure still degrades to the
// static snapshot because live build status is convenience UI, not audit truth.
//
// Hosts the dashboard's only write: Approve, shown once a preview is ready.

type SocketState = "idle" | "connecting" | "open" | "unavailable";

type ApproveState =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "done"; ok: boolean; message: string };

// Terminal build statuses: once reached, the deployment record may have changed
// (a new active deployment, or a recorded failed deployment), so the parent is
// notified to refresh the deploy card off this same live signal.
const terminalBuildStatuses: ReadonlySet<BuildAttempt["status"]> = new Set([
  "succeeded",
  "failed",
  "canceled",
]);

export function BuildSessionView({
  websocketUrl,
  initialBuildAttempt,
  initialBuildSession,
  initialBuildEvents,
  onBuildSettled,
}: {
  websocketUrl: string | undefined;
  initialBuildAttempt: BuildAttempt | undefined;
  initialBuildSession: BuildSession | undefined;
  initialBuildEvents: BuildProgressEvent[];
  // Called once when the live build attempt transitions into a terminal status,
  // so the parent can refresh dependent views (e.g. the deployment card) from the
  // WebSocket signal instead of polling.
  onBuildSettled?: () => void;
}) {
  const [buildAttempt, setBuildAttempt] = useState(initialBuildAttempt);
  const [buildSession, setBuildSession] = useState(initialBuildSession);
  const [events, setEvents] =
    useState<BuildProgressEvent[]>(initialBuildEvents);
  const [socketState, setSocketState] = useState<SocketState>(
    websocketUrl === undefined ? "idle" : "connecting",
  );
  const [approveState, setApproveState] = useState<ApproveState>({
    kind: "idle",
  });
  const agentConnection = createAgentConnection({
    websocketUrl,
    buildAttemptId: buildAttempt?.id,
    buildSessionStatus: buildSession?.status,
  });

  useEffect(() => {
    if (!agentConnection.available) {
      setSocketState("idle");
      return;
    }
    setSocketState("connecting");
  }, [agentConnection.available]);

  // Notify the parent when the live build attempt transitions into a terminal
  // status, so dependent views (the deployment card) refresh off the WebSocket
  // signal rather than polling. We track the previous status in a ref so the
  // callback fires only on the transition, not on every render — and not on mount
  // when the build is already terminal.
  const previousStatusRef = useRef<BuildAttempt["status"] | undefined>(
    initialBuildAttempt?.status,
  );

  useEffect(() => {
    const status = buildAttempt?.status;
    const previousStatus = previousStatusRef.current;
    previousStatusRef.current = status;

    if (
      status !== undefined &&
      status !== previousStatus &&
      terminalBuildStatuses.has(status)
    ) {
      onBuildSettled?.();
    }
  }, [buildAttempt?.status, onBuildSettled]);

  const handleAgentStateUpdate = (state: BuildSessionAgentState): void => {
    setSocketState("open");
    // Agent state is transient and may be empty after session expiry or when an
    // older build has no retained live state. Keep the durable server snapshot in
    // place instead of letting an empty WebSocket update erase useful build data.
    setBuildAttempt(
      (currentBuildAttempt) => state.buildAttempt ?? currentBuildAttempt,
    );
    setBuildSession(
      (currentBuildSession) => state.buildSession ?? currentBuildSession,
    );
    setEvents((currentEvents) =>
      state.buildEvents.length > 0 ? state.buildEvents : currentEvents,
    );
  };

  // The preview gate is open only while the Workflow is running and waiting for
  // human approval. Once promoted, the sandbox preview is cleaned up.
  const awaitingApproval =
    buildAttempt?.status === "running" &&
    buildAttempt.previewExpiresAt !== undefined;

  // Extract the structured source-change summary from the event stream. There is
  // at most one "source-change-summary" event per build; find the first match.
  const sourceSummary = extractSourceSummary(events);

  async function onApprove(): Promise<void> {
    if (buildAttempt === undefined) {
      return;
    }
    setApproveState({ kind: "pending" });
    const result = await approveBuildAction(buildAttempt.id);
    setApproveState({
      kind: "done",
      ok: result.ok,
      message: result.ok ? "Build approved for deployment." : result.error,
    });
  }

  if (buildAttempt === undefined) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-md bg-violet-500/10 text-violet-600 dark:text-violet-400">
              <Hammer className="size-4" />
            </span>
            Build &amp; preview
          </CardTitle>
        </CardHeader>
        <CardContent className="text-muted-foreground text-sm">
          No build attempt found for this app.
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      {agentConnection.available ? (
        <BuildSessionAgentSubscriber
          name={agentConnection.name}
          onOpen={() => setSocketState("open")}
          onUnavailable={() => setSocketState("unavailable")}
          onStateUpdate={handleAgentStateUpdate}
        />
      ) : null}
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-md bg-violet-500/10 text-violet-600 dark:text-violet-400">
            <Hammer className="size-4" />
          </span>
          Build &amp; preview
        </CardTitle>
        {/* Header carries the at-a-glance status: source mode, a live-connection
            pill (only while a session is streaming), and
            the authoritative build attempt status. The session open/closed state
            is internal plumbing and is no longer surfaced as its own badge. */}
        <CardAction className="flex items-center gap-2">
          {sourceSummary?.kind === "artifacts-checkout" ? (
            <Badge variant="secondary">Source repo</Badge>
          ) : null}
          {agentConnection.available ? (
            <SocketIndicator state={socketState} />
          ) : null}
          <BuildAttemptStatusBadge status={buildAttempt.status} />
        </CardAction>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {/* Slim inline note only when a live session exists but its channel
            dropped; the durable snapshot below stays accurate either way. */}
        {socketState === "unavailable" ? (
          <p className="text-destructive text-xs">
            Live updates unavailable — events are not streaming from the
            build-session Agent. The snapshot below is still accurate.
          </p>
        ) : null}

        <div className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
          <Field label="Build attempt">
            <code>{buildAttempt.id}</code>
          </Field>
          <Field label="Source">
            <code>
              {buildAttempt.sourceIdentity.deployBranch}@
              {shortCommitSha(buildAttempt.sourceIdentity.commitSha)}
            </code>
          </Field>
          <Field label="Created">
            <LocalTime value={buildAttempt.createdAt} />
          </Field>
          <Field label="Started">
            <LocalTime value={buildAttempt.startedAt} />
          </Field>
          <Field label="Finished">
            <LocalTime value={buildAttempt.finishedAt} />
          </Field>
          <Field label="Build duration">
            {formatDuration(buildAttempt.startedAt, buildAttempt.finishedAt)}
          </Field>
        </div>

        {buildAttempt.failureMessage ? (
          <p className="text-destructive">{buildAttempt.failureMessage}</p>
        ) : null}

        {/* Preview + the single write action. */}
        {awaitingApproval ? (
          <div className="bg-muted/50 space-y-3 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">Preview ready</span>
              {buildAttempt.previewExpiresAt ? (
                <span className="text-muted-foreground text-xs">
                  expires <LocalTime value={buildAttempt.previewExpiresAt} />
                </span>
              ) : null}
            </div>
            {buildAttempt.previewUrl ? (
              <a
                href={buildAttempt.previewUrl}
                target="_blank"
                rel="noreferrer"
                className="block break-all underline underline-offset-4"
              >
                {buildAttempt.previewUrl}
              </a>
            ) : null}
            <div className="flex items-center gap-3">
              <Button
                size="sm"
                onClick={onApprove}
                disabled={approveState.kind === "pending"}
              >
                <Rocket />
                {approveState.kind === "pending"
                  ? "Approving…"
                  : "Approve & deploy"}
              </Button>
              {approveState.kind === "done" ? (
                <span
                  className={
                    approveState.ok
                      ? "text-muted-foreground"
                      : "text-destructive"
                  }
                >
                  {approveState.message}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Source changes: shows the reviewer what changed before they approve. */}
        {sourceSummary !== undefined ? (
          <SourceChangesCard summary={sourceSummary} />
        ) : null}

        {/* Staged build progress events, newest first. The list is height-capped
            and scrolls so a long build does not push the card below the fold. */}
        <div>
          <p className="text-muted-foreground mb-2 font-medium">
            Progress timeline
          </p>
          {events.length === 0 ? (
            <p className="text-muted-foreground">No progress events yet.</p>
          ) : (
            <ol className="max-h-72 space-y-3 overflow-y-auto border-l pl-4 pr-1">
              {[...events].reverse().map((event) => {
                // Fall back to a neutral style: live WebSocket events are not
                // schema-validated client-side, so guard against any unexpected
                // status rather than letting an undefined lookup crash the view.
                const stageStyle =
                  STAGE_STATUS_STYLES[event.status] ?? NEUTRAL_STAGE_STYLE;
                return (
                  <li key={event.id} className="relative space-y-1">
                    <span
                      className={`absolute -left-5.25 top-1 size-2 rounded-full border ${stageStyle.dot}`}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant="outline"
                        className={`shrink-0 ${stageStyle.badge}`}
                      >
                        {event.stage}
                      </Badge>
                      <span className="text-muted-foreground">
                        {event.status}
                      </span>
                      <span className="text-muted-foreground text-xs">
                        #{event.sequence + 1}
                      </span>
                    </div>
                    <p className="break-all">{event.message}</p>
                    <LocalTime
                      value={event.createdAt}
                      className="text-muted-foreground text-xs"
                    />
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function BuildSessionAgentSubscriber({
  name,
  onOpen,
  onUnavailable,
  onStateUpdate,
}: {
  name: string;
  onOpen(): void;
  onUnavailable(): void;
  onStateUpdate(state: BuildSessionAgentState): void;
}) {
  // This child only renders when a build-session Agent instance is known. It uses
  // the dashboard's same-origin `/agents/*` proxy so browser auth stays intact.
  useAgent<BuildSessionAgentState>({
    agent: "BUILD_SESSIONS",
    name,
    onOpen,
    onClose: onUnavailable,
    onError: onUnavailable,
    onStateUpdate,
  });

  return null;
}

// Color accents for build progress events, keyed by stage status so the timeline
// reads at a glance: amber queued, blue in-flight, emerald done, rose failed.
const STAGE_STATUS_STYLES: Record<
  BuildProgressEvent["status"],
  { badge: string; dot: string }
> = {
  pending: {
    badge:
      "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
    dot: "border-amber-500 bg-amber-500/40",
  },
  running: {
    badge: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-400",
    dot: "border-blue-500 bg-blue-500/40",
  },
  completed: {
    badge:
      "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    dot: "border-emerald-500 bg-emerald-500/40",
  },
  failed: {
    badge: "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-400",
    dot: "border-rose-500 bg-rose-500/40",
  },
};

// Neutral fallback for any status outside the known set (defensive against
// unvalidated live WebSocket events).
const NEUTRAL_STAGE_STYLE = { badge: "", dot: "bg-background" };

// Compact live-connection indicator for the build-session Agent subscription.
function SocketIndicator({ state }: { state: SocketState }) {
  if (state === "open") {
    return <Badge variant="default">live</Badge>;
  }
  if (state === "connecting") {
    return <Badge variant="secondary">connecting…</Badge>;
  }
  if (state === "unavailable") {
    return <Badge variant="outline">live updates unavailable</Badge>;
  }
  return <Badge variant="outline">offline</Badge>;
}

function createAgentConnection(input: {
  websocketUrl: string | undefined;
  buildAttemptId: string | undefined;
  buildSessionStatus: BuildSession["status"] | undefined;
}): {
  available: boolean;
  name: string;
} {
  if (input.websocketUrl === undefined || input.buildSessionStatus !== "open") {
    return { available: false, name: "unavailable" };
  }

  try {
    const url = new URL(input.websocketUrl);
    const name = url.pathname.split("/").filter(Boolean).at(-1);

    return {
      available: name !== undefined,
      name: name ?? "unavailable",
    };
  } catch {
    return { available: false, name: "unavailable" };
  }
}

// Walks the event list and returns the sourceSummary payload from the first
// "source-change-summary" event, or undefined if none has been emitted yet.
function extractSourceSummary(
  events: BuildProgressEvent[],
): BuildSourceChangeSummary | undefined {
  const summaryEvent = events.find(
    (event) => event.stage === "source-change-summary",
  );

  return summaryEvent?.sourceSummary;
}

// Renders the structured source-change diff summary for reviewers. Shown between
// the preview approve button and the progress timeline so it is the first thing
// a reviewer sees when the preview is ready.
function SourceChangesCard({
  summary,
}: {
  summary: BuildSourceChangeSummary;
}) {
  if (summary.kind === "template-baseline") {
    return (
      <div className="space-y-3 rounded-lg border p-3">
        <p className="mb-1 flex items-center gap-2 font-medium">
          <FileText className="size-4 text-muted-foreground" />
          Source changes
        </p>
        <p className="text-muted-foreground text-sm">
          Building from template baseline — no source diff available.
        </p>
        <SourcePolicyFacts summary={summary} />
      </div>
    );
  }

  const { filesChanged, changedFiles } = summary;
  const truncated = filesChanged > changedFiles.length;

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <p className="mb-2 flex items-center gap-2 font-medium">
        <FileText className="size-4 text-muted-foreground" />
        Source changes
        <span className="text-muted-foreground text-xs font-normal">
          {filesChanged} file{filesChanged !== 1 ? "s" : ""} changed
        </span>
      </p>
      <ul className="space-y-0.5">
        {changedFiles.map((path) => (
          <li key={path} className="truncate font-mono text-xs">
            {path}
          </li>
        ))}
      </ul>
      {truncated ? (
        <p className="text-muted-foreground mt-1 text-xs">
          …and {filesChanged - changedFiles.length} more
        </p>
      ) : null}
      <SourcePolicyFacts summary={summary} />
    </div>
  );
}

// Displays policy facts emitted by the control plane; the dashboard does not
// derive or re-enforce the source boundary client-side.
function SourcePolicyFacts({
  summary,
}: {
  summary: BuildSourceChangeSummary;
}) {
  const { allowedEditablePaths, sourcePolicyBoundary } = summary;

  if (allowedEditablePaths === undefined && sourcePolicyBoundary === undefined) {
    return null;
  }

  return (
    <div className="grid gap-3 border-t pt-3 sm:grid-cols-2">
      {allowedEditablePaths !== undefined ? (
        <div className="space-y-2">
          <p className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
            Allowed editable paths
          </p>
          {allowedEditablePaths.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              No editable paths emitted by the control plane.
            </p>
          ) : (
            <ul className="space-y-1">
              {allowedEditablePaths.map((entry) => (
                <li
                  key={`${entry.kind}:${entry.path}`}
                  className="flex items-center gap-2 text-xs"
                >
                  <Badge variant="outline" className="shrink-0 capitalize">
                    {entry.kind}
                  </Badge>
                  <code className="truncate">{entry.path}</code>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {sourcePolicyBoundary !== undefined ? (
        <div className="space-y-2">
          <p className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
            Source-policy boundary
          </p>
          <p className="text-muted-foreground text-xs">
            {sourcePolicyBoundary.description}
          </p>
          <p className="text-muted-foreground text-xs">
            Policy decision <code>{sourcePolicyBoundary.policyDecisionId}</code>
          </p>
        </div>
      ) : null}
    </div>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <p className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
        {label}
      </p>
      <div className="break-all">{children}</div>
    </div>
  );
}
