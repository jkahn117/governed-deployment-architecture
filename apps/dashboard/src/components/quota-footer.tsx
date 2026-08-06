"use client";

/**
 * QuotaFooter — sticky footer bar showing per-quota usage badges and AI usage.
 *
 * Intentionally kept out of the main page flow (Option D): quota info is
 * always visible at a glance without occupying prime real estate. Badge color
 * shifts amber at ≥80% and red at ≥95% of the limit. Hovering a badge reveals
 * a tooltip with the exact used/limit breakdown — a low-friction starting
 * point for richer disclosure (sparklines, AI token detail, etc.) later.
 *
 * AI token usage is an observability metric rather than a quota (no hard
 * limit), so it renders as a plain count badge with a Sparks icon. Tooltip
 * shows the same 24h request/token breakdown as the AI request quota.
 *
 * This is a client component so it can use TooltipProvider + Tooltip from
 * shadcn without a separate provider wrapper.
 */

import type { GetTenantAiUsageMetricsResponse, GetTenantQuotaUsageResponse } from "@gda/contracts";
import { Gauge, Sparkles } from "lucide-react";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

// ─── Types ───────────────────────────────────────────────────────────────────

type QuotaBadgeProps = {
  label: string;
  used: number;
  limit: number;
  // Optional longer description shown in the tooltip.
  detail?: string;
};

type AiUsageBadgeProps = {
  // Full AI usage summary for the current window.
  aiUsage: GetTenantAiUsageMetricsResponse;
};

type QuotaFooterProps = {
  // Undefined when the control-plane fetch failed; footer renders a muted
  // fallback pill so the bar still shows without crashing the layout.
  quotaUsage: GetTenantQuotaUsageResponse | undefined;
  // Undefined when the AI usage fetch failed; badge is simply omitted.
  aiUsage: GetTenantAiUsageMetricsResponse | undefined;
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Returns the fraction used (0–1), clamped at 1.
function usageFraction(used: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.min(used / limit, 1);
}

// Maps usage fraction to a Tailwind color variant for the badge.
// ≥95% → red  |  ≥80% → amber  |  otherwise → neutral
function badgeVariant(fraction: number): "red" | "amber" | "neutral" {
  if (fraction >= 0.95) return "red";
  if (fraction >= 0.8) return "amber";
  return "neutral";
}

// Tailwind class sets per variant, applied to the badge pill.
const VARIANT_CLASSES: Record<"red" | "amber" | "neutral" | "ai", string> = {
  red: "bg-red-100 text-red-700 border-red-200 dark:bg-red-950 dark:text-red-400 dark:border-red-800",
  amber:
    "bg-amber-100 text-amber-700 border-amber-200 dark:bg-amber-950 dark:text-amber-400 dark:border-amber-800",
  neutral: "bg-secondary text-secondary-foreground border-border",
  // AI badge uses a distinct violet tint to visually separate it from quota badges.
  ai: "bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950 dark:text-violet-400 dark:border-violet-800",
};

// Formats a token count compactly: ≥1 000 → "1.2k", ≥1 000 000 → "1.2M".
function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

// ─── Sub-components ───────────────────────────────────────────────────────────

/**
 * A single quota badge with a tooltip.
 * The pill shows "Label used/limit"; tooltip expands with detail text and the
 * percentage consumed — a natural extension point for richer disclosure later.
 */
function QuotaBadge({ label, used, limit, detail }: QuotaBadgeProps) {
  const fraction = usageFraction(used, limit);
  const variant = badgeVariant(fraction);
  const pct = Math.round(fraction * 100);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={[
            "inline-flex cursor-default items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium tabular-nums transition-colors select-none",
            VARIANT_CLASSES[variant],
          ].join(" ")}
        >
          {label}
          <span className="opacity-70">
            {used}/{limit}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs text-xs">
        <p className="font-semibold">{label}</p>
        <p className="text-muted-foreground">
          {used} of {limit} used ({pct}%)
        </p>
        {detail && <p className="text-muted-foreground mt-0.5">{detail}</p>}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * AI usage badge — shows input/output tokens in the current 24h window.
 * Unlike quota badges, this has no hard limit, so there is no threshold
 * coloring. Tooltip breaks down input vs. output tokens and request count.
 */
function AiUsageBadge({ aiUsage }: AiUsageBadgeProps) {
  const { summary, windowLabel } = aiUsage;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={[
            "inline-flex cursor-default items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium tabular-nums transition-colors select-none",
            VARIANT_CLASSES.ai,
          ].join(" ")}
        >
          <Sparkles className="size-3 shrink-0" />
          Tokens
          <span className="opacity-70">
            {formatTokens(summary.inputTokens)} / {formatTokens(summary.outputTokens)}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs text-xs">
        <p className="font-semibold">AI Usage ({windowLabel})</p>
        <p className="text-muted-foreground">{summary.requests.toLocaleString()} requests</p>
        <p className="text-muted-foreground">
          {formatTokens(summary.inputTokens)} in · {formatTokens(summary.outputTokens)} out ·{" "}
          {formatTokens(summary.totalTokens)} total
        </p>
        {summary.avgLatencyMs !== undefined && (
          <p className="text-muted-foreground mt-0.5">
            avg latency {Math.round(summary.avgLatencyMs)} ms
          </p>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

/**
 * Sticky footer rendered in the root layout. Stays fixed at the bottom of the
 * viewport across all dashboard pages. Both quota and AI usage data are fetched
 * server-side by the layout and passed down as props to avoid client waterfalls.
 */
export function QuotaFooter({ quotaUsage, aiUsage }: QuotaFooterProps) {
  // Keep the footer's AI request and token counts on the same reporting window.
  const aiRequestCount = quotaUsage?.aiRequestCount;
  const visibleAiRequestUsed = aiUsage?.summary.requests ?? aiRequestCount?.used;

  return (
    <TooltipProvider delayDuration={200}>
      <footer className="border-border bg-background/80 fixed inset-x-0 bottom-0 z-40 border-t backdrop-blur-sm">
        <div className="mx-auto flex h-12 max-w-5xl items-center gap-1.5 px-6">
          {/* Gauge icon anchors the quota section without a text label */}
          <Gauge className="text-muted-foreground mr-1 size-3.5 shrink-0" />

          {quotaUsage === undefined ? (
            // Graceful fallback: quota data unavailable (control-plane error).
            <span className="text-muted-foreground text-xs">Quota data unavailable</span>
          ) : (
            <>
              <QuotaBadge
                label="Apps"
                used={quotaUsage.appCount.used}
                limit={quotaUsage.appCount.limit}
                detail="Total governed apps provisioned for this tenant."
              />
              <QuotaBadge
                label="Deployments"
                used={quotaUsage.deploymentCount.used}
                limit={quotaUsage.deploymentCount.limit}
                detail="Deployments consumed today. Resets at midnight UTC."
              />
              {aiRequestCount !== undefined && visibleAiRequestUsed !== undefined && (
                <QuotaBadge
                  label="AI Requests (24h)"
                  used={visibleAiRequestUsed}
                  limit={aiRequestCount.limit}
                  detail="AI request quota for the same rolling 24h metrics window as token usage. Falls back to the gatekeeper counter only when metrics are unavailable."
                />
              )}
            </>
          )}

          {/* Divider between quota badges and AI usage metric */}
          {aiUsage !== undefined && (
            <>
              <span className="bg-border mx-1 h-3.5 w-px shrink-0" aria-hidden />
              <AiUsageBadge aiUsage={aiUsage} />
            </>
          )}
        </div>
      </footer>
    </TooltipProvider>
  );
}
