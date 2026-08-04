"use client";

import { useState, useTransition } from "react";
import type { WfpDeployedConfig } from "@gda/contracts";
import { Settings2 } from "lucide-react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { getAppConfigAction } from "@/lib/actions";

/**
 * Config tab for the app detail page.
 *
 * Shows the platform-synthesized wrangler config — what the platform actually
 * deployed on the tenant's behalf. The platform owns `wrangler.jsonc` entirely
 * (ADR-0007): the tenant's local-dev config has placeholder bindings and no AI
 * binding; at deploy time the platform synthesizes the real config from
 * `capabilityGrants` (real D1 id, AI service binding to the gatekeeper with
 * `props: { appId }`, observability enabled, tenant tags injected). Making this
 * visible explains the gatekeeper concept by showing the transformation.
 *
 * Client component so it can re-fetch on demand; initial data is passed from
 * the server-rendered page to avoid a double waterfall on first load.
 */
export function ConfigTab({
  appId,
  initialConfig,
  loadError,
}: {
  appId: string;
  initialConfig: WfpDeployedConfig | undefined;
  loadError: string | undefined;
}) {
  const [config, setConfig] = useState<WfpDeployedConfig | undefined>(initialConfig);
  const [error, setError] = useState<string | undefined>(loadError);
  const [pending, startTransition] = useTransition();

  // Re-fetch the config on demand (no polling per AGENTS.md).
  const refresh = () => {
    setError(undefined);
    startTransition(async () => {
      const result = await getAppConfigAction(appId);
      if (result.ok) {
        setConfig(result.data.config);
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
              <span className="flex size-7 items-center justify-center rounded-md bg-blue-500/10 text-blue-600 dark:text-blue-400">
                <Settings2 className="size-4" />
              </span>
              Deployed configuration
            </CardTitle>
            <CardDescription className="mt-1">
              The settings your app is running with right now. You don&apos;t write
              this file — the platform builds it for you at deploy time, once your
              changes pass review, and fills in the database, AI access, and logging
              your app was approved to use.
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
        ) : config === undefined ? (
          <p className="text-muted-foreground text-sm">
            Nothing to show yet. This appears after your first deploy.
          </p>
        ) : (
          <pre className="overflow-x-auto rounded-md border bg-muted/30 p-4 text-xs leading-relaxed">
            <code className="font-mono">
              {JSON.stringify(config, null, 2)}
            </code>
          </pre>
        )}
      </CardContent>
    </Card>
  );
}
