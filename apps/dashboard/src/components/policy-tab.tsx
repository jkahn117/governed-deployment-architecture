"use client";

import { useState, useTransition } from "react";
import type { PolicyDecision } from "@gda/contracts";
import { ShieldCheck } from "lucide-react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/local-time";
import { listAppPolicyDecisionsAction } from "@/lib/actions";

/**
 * Policy & Audit tab for the app detail page.
 *
 * Surfaces the last 20 policy decisions recorded for this app so reviewers can
 * see what the control plane allowed or denied and why. It is a client component
 * so it can re-fetch on demand; the initial data is passed from the server-rendered
 * page to avoid a double waterfall on first load.
 */
export function PolicyTab({
  appId,
  initialDecisions,
}: {
  appId: string;
  initialDecisions: PolicyDecision[];
}) {
  const [decisions, setDecisions] = useState<PolicyDecision[]>(initialDecisions);
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, startTransition] = useTransition();

  // Re-fetch the last 20 policy decisions on demand (no polling per AGENTS.md).
  const refresh = () => {
    setError(undefined);
    startTransition(async () => {
      const result = await listAppPolicyDecisionsAction(appId);
      if (result.ok) {
        setDecisions(result.data.policyDecisions);
      } else {
        setError(`${result.error} (status ${result.status})`);
      }
    });
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <span className="flex size-7 items-center justify-center rounded-md bg-violet-500/10 text-violet-600 dark:text-violet-400">
                <ShieldCheck className="size-4" />
              </span>
              Policy decisions
            </CardTitle>
            <CardDescription className="mt-1">
              Last 20 governance decisions recorded for this app, newest first.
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
        ) : decisions.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No policy decisions recorded yet for this app.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-left text-xs">
              <thead className="bg-muted/40">
                <tr>
                  <th className="px-3 py-2 font-medium">When</th>
                  <th className="px-3 py-2 font-medium">Operation</th>
                  <th className="px-3 py-2 font-medium">Decision</th>
                  <th className="px-3 py-2 font-medium">Actor</th>
                  <th className="px-3 py-2 font-medium">Reasons</th>
                </tr>
              </thead>
              <tbody>
                {decisions.map((decision) => (
                  <PolicyDecisionRow key={decision.id} decision={decision} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// Renders one policy decision row; reasons are collapsed when there are many.
function PolicyDecisionRow({ decision }: { decision: PolicyDecision }) {
  const [expanded, setExpanded] = useState(false);
  // Show at most two reasons inline; a toggle reveals the rest.
  const visibleReasons = expanded ? decision.reasons : decision.reasons.slice(0, 2);
  const hasMore = decision.reasons.length > 2;

  return (
    <tr className="border-t align-top">
      <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
        <LocalTime value={decision.createdAt} />
      </td>
      <td className="px-3 py-2 font-mono">{decision.operation}</td>
      <td className="px-3 py-2">
        <DecisionBadge decision={decision.decision} />
      </td>
      <td className="px-3 py-2 font-mono text-muted-foreground">
        {/* Actor id is the only stable identifier available in the prototype. */}
        {decision.actorId}
      </td>
      <td className="px-3 py-2">
        <ul className="space-y-0.5">
          {visibleReasons.map((reason, index) => (
            <li key={index} className="text-muted-foreground">
              {reason}
            </li>
          ))}
        </ul>
        {hasMore ? (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="mt-1 text-xs text-violet-600 underline underline-offset-2 hover:text-violet-500 dark:text-violet-400"
          >
            {expanded ? "Show less" : `+${decision.reasons.length - 2} more`}
          </button>
        ) : null}
      </td>
    </tr>
  );
}

// Allow → green badge; Deny → destructive badge.
function DecisionBadge({ decision }: { decision: "allow" | "deny" }) {
  if (decision === "allow") {
    return (
      <Badge className="bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-400">
        Allow
      </Badge>
    );
  }

  return (
    <Badge variant="destructive" className="bg-red-500/10 text-red-700 hover:bg-red-500/20 dark:text-red-400">
      Deny
    </Badge>
  );
}
