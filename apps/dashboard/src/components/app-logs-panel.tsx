"use client";

import { useState, useTransition } from "react";
import { ScrollText } from "lucide-react";
import type { AppLogEntry } from "@gda/contracts";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/local-time";
import { getAppLogsAction } from "@/lib/actions";

/**
 * App Logs panel for the app detail page.
 *
 * Displays recent console.log / exception entries captured by the Tail Worker
 * attached to gda-app-router. Entries are fetched server-side on initial load
 * (passed as `initialLogs`) and re-fetched on demand via the Refresh button.
 *
 * This is not real-time: it polls on demand only (no polling per AGENTS.md).
 * Logs appear after the app receives traffic and the Tail Worker writes to WAE.
 */
export function AppLogsPanel({
  appId,
  initialLogs,
}: {
  appId: string;
  initialLogs: AppLogEntry[];
}) {
  const [logs, setLogs] = useState<AppLogEntry[]>(initialLogs);
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, startTransition] = useTransition();

  // Re-fetch the most recent log entries on demand (no timer polling per AGENTS.md).
  const refresh = () => {
    setError(undefined);
    startTransition(async () => {
      const result = await getAppLogsAction(appId);

      if (result.ok) {
        setLogs(result.data.logs);
      } else {
        setError(`${result.error} (status ${String(result.status)})`);
      }
    });
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <span className="flex size-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400">
                <ScrollText className="size-4" />
              </span>
              Logs
            </CardTitle>
            <CardDescription className="mt-1">
              Recent console output from this app, captured by the Tail Worker. Newest first.
            </CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={refresh}
            disabled={pending}
          >
            {pending ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {error ? (
          <p className="text-destructive text-sm">{error}</p>
        ) : logs.length === 0 ? (
          // Empty state: logs appear only after the app has received requests and
          // the Tail Worker has written entries to the gda_app_logs WAE dataset.
          <p className="text-muted-foreground text-sm">
            No logs yet — logs appear after the app receives requests.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-left text-xs">
              <thead className="bg-muted/40">
                <tr>
                  <th className="px-3 py-2 font-medium whitespace-nowrap">Time</th>
                  <th className="px-3 py-2 font-medium">Level</th>
                  <th className="px-3 py-2 font-medium w-full">Message</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((log, index) => (
                  <LogRow key={index} log={log} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// One log row: timestamp on the left, level badge, monospace message on the right.
function LogRow({ log }: { log: AppLogEntry }) {
  return (
    <tr className="border-t align-top">
      {/* Viewer-local timestamp via LocalTime (SSR runtime is UTC). */}
      <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
        <LocalTime value={log.timestamp} />
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        <LevelBadge level={log.level} />
      </td>
      {/* Monospace font for log messages so structured output is readable. */}
      <td className="px-3 py-2 font-mono break-all">{log.message}</td>
    </tr>
  );
}

// Color-codes log levels so errors are immediately visible.
function LevelBadge({ level }: { level: string }) {
  const normalized = level.toLowerCase();

  const className =
    normalized === "error"
      ? "text-red-600 dark:text-red-400"
      : normalized === "warn"
        ? "text-amber-600 dark:text-amber-400"
        : "text-muted-foreground";

  return <span className={`font-mono ${className}`}>{level}</span>;
}
