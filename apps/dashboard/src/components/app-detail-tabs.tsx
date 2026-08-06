"use client";

import { Database, FileDiff, FileText, Hammer, ScrollText, Settings2 } from "lucide-react";
import type { ReactNode } from "react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

// Tab identifiers — kept as a union so the default value is type-checked.
type AppTab = "build" | "diff" | "logs" | "policy" | "config" | "database";

/**
 * AppDetailTabs wraps the app detail page content into a clean tabbed layout.
 *
 * All tab content is server-rendered by the parent page (no lazy fetching on
 * tab switch) so switching tabs is instant and requires no additional requests.
 * Each pane is always mounted but hidden by Radix, which lets the build-session
 * Agent WebSocket stay open regardless of which tab is active.
 *
 * The database tab is only rendered when isWorkerApp is true (ADR-0003).
 * Diff sits immediately after Build for deploy-to-deploy source comparison.
 */
type AppDetailTabsProps = {
  appId: string;
  isWorkerApp: boolean;
  buildTabContent: ReactNode;
  diffTabContent: ReactNode;
  logsTabContent: ReactNode;
  policyTabContent: ReactNode;
  configTabContent: ReactNode;
  // Null when the app is not a worker-app; the tab is omitted entirely.
  databaseTabContent: ReactNode | null;
};

const DEFAULT_TAB: AppTab = "build";

export function AppDetailTabs({
  isWorkerApp,
  buildTabContent,
  diffTabContent,
  logsTabContent,
  policyTabContent,
  configTabContent,
  databaseTabContent,
}: AppDetailTabsProps) {
  return (
    <Tabs defaultValue={DEFAULT_TAB}>
      <TabsList>
        <TabsTrigger value="build">
          <Hammer className="size-5" />
          Build
        </TabsTrigger>
        <TabsTrigger value="diff">
          <FileDiff className="size-5" />
          Diff
        </TabsTrigger>
        <TabsTrigger value="logs">
          <ScrollText className="size-5" />
          Logs
        </TabsTrigger>
        <TabsTrigger value="policy">
          <FileText className="size-5" />
          Policy
        </TabsTrigger>
        <TabsTrigger value="config">
          <Settings2 className="size-5" />
          Config
        </TabsTrigger>
        {isWorkerApp ? (
          <TabsTrigger value="database">
            <Database className="size-5" />
            Database
          </TabsTrigger>
        ) : null}
      </TabsList>

      <TabsContent value="build" className="mt-4">
        {buildTabContent}
      </TabsContent>

      <TabsContent value="diff" className="mt-4">
        {diffTabContent}
      </TabsContent>

      <TabsContent value="logs" className="mt-4">
        {logsTabContent}
      </TabsContent>

      <TabsContent value="policy" className="mt-4">
        {policyTabContent}
      </TabsContent>

      <TabsContent value="config" className="mt-4">
        {configTabContent}
      </TabsContent>

      {isWorkerApp ? (
        <TabsContent value="database" className="mt-4">
          {databaseTabContent}
        </TabsContent>
      ) : null}
    </Tabs>
  );
}
