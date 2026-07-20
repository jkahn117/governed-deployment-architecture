"use client";

import { useEffect, useState } from "react";

import { formatTimestamp } from "@/lib/utils";

// Renders a prototype ISO timestamp in the *viewer's* local time.
//
// Why a client component: the dashboard is server-rendered on Cloudflare Workers,
// whose runtime time zone is UTC. If we format during SSR, the server bakes a UTC
// string into the HTML; reconciling that against the viewer's zone proved
// unreliable (timestamps could stay stuck on the server's UTC value). So we render
// a stable placeholder on the server and the first client paint — which hydrate
// identically — then format to the viewer's local zone in an effect after mount.
// This guarantees every timestamp ends up in the viewer's zone, and also refreshes
// when `value` changes (e.g. a newer build/deploy record arrives).
export function LocalTime({
  value,
  className,
}: {
  value: string | undefined;
  className?: string;
}) {
  // Undefined until mounted, so server and first client render match exactly.
  const [formatted, setFormatted] = useState<string | undefined>(undefined);

  useEffect(() => {
    setFormatted(formatTimestamp(value));
  }, [value]);

  return (
    <time dateTime={value} className={className} suppressHydrationWarning>
      {formatted ?? "…"}
    </time>
  );
}
