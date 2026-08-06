import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Suspense } from "react";

import "./globals.css";

import { QuotaFooter } from "@/components/quota-footer";
import { getTenantAiUsageMetrics, getTenantQuotaUsage } from "@/lib/control-plane-client";

// Root layout for the read-only governance dashboard. Keeps chrome minimal; the
// per-page content carries the app list and (later) per-app status views.
//
// The quota footer's two control-plane reads used to be awaited here before
// `children` rendered, which put them on the critical path of *every* page's
// first paint. They now live behind a Suspense boundary (QuotaFooterLive) so the
// page body streams immediately and the sticky footer fills in when its fetches
// resolve. The footer already tolerates undefined data, so the fallback is just
// the empty bar.
export const metadata: Metadata = {
  title: "Governed Deployment Dashboard",
  description: "Read-only view of tenant app build, preview, and deployment status.",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body className="min-h-screen pb-12 antialiased">
        {children}
        {/* Sticky quota footer: always visible, out of main content flow. Its
            data fetches stream in after the page body so they never block first
            paint (Option D placement is preserved; only the fetch timing moved). */}
        <Suspense
          fallback={
            <footer className="border-border bg-background/80 fixed inset-x-0 bottom-0 z-40 border-t backdrop-blur-sm">
              <div className="mx-auto flex h-12 max-w-5xl items-center px-6" />
            </footer>
          }
        >
          <QuotaFooterLive />
        </Suspense>
      </body>
    </html>
  );
}

// Server component that fetches the footer's quota + AI-usage data in parallel
// and renders QuotaFooter. Isolated behind Suspense in the layout so the page
// body never waits on it. Failures are tolerated — QuotaFooter renders graceful
// fallbacks when either datum is undefined.
async function QuotaFooterLive() {
  const [quotaResult, aiUsageResult] = await Promise.all([
    getTenantQuotaUsage(),
    getTenantAiUsageMetrics("24h"),
  ]);
  const quotaUsage = quotaResult.ok ? quotaResult.data : undefined;
  const aiUsage = aiUsageResult.ok ? aiUsageResult.data : undefined;

  return <QuotaFooter quotaUsage={quotaUsage} aiUsage={aiUsage} />;
}
