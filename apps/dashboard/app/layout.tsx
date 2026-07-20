import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

import { QuotaFooter } from "@/components/quota-footer";
import {
  getTenantAiUsageMetrics,
  getTenantQuotaUsage,
} from "@/lib/control-plane-client";

// Root layout for the read-only governance dashboard. Keeps chrome minimal; the
// per-page content carries the app list and (later) per-app status views.
//
// Quota data is fetched here once per navigation so the sticky QuotaFooter has
// fresh values without each page needing to fetch it independently.
export const metadata: Metadata = {
  title: "Governed Deployment Dashboard",
  description:
    "Read-only view of tenant app build, preview, and deployment status.",
};

export default async function RootLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  // Fetch quota and AI usage in parallel at the layout level so the footer is
  // always populated without each page fetching independently. Failures are
  // tolerated — QuotaFooter renders graceful fallbacks when either is undefined.
  const [quotaResult, aiUsageResult] = await Promise.all([
    getTenantQuotaUsage(),
    getTenantAiUsageMetrics("24h"),
  ]);
  const quotaUsage = quotaResult.ok ? quotaResult.data : undefined;
  const aiUsage = aiUsageResult.ok ? aiUsageResult.data : undefined;

  return (
    <html lang="en">
      <body className="min-h-screen pb-12 antialiased">
        {children}
        {/* Sticky quota footer: always visible, out of main content flow. */}
        <QuotaFooter quotaUsage={quotaUsage} aiUsage={aiUsage} />
      </body>
    </html>
  );
}
