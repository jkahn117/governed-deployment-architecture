import { getTenantQuotaUsageResponseSchema } from "@gda/contracts";

import type { JsonResult } from "../api/json.js";
import type { Services } from "../compose.js";
import {
  defaultAiRequestLimit,
  deploymentQuotaWindowHours,
  prototypeQuotaLimits,
} from "../config.js";
import type { CallerContext } from "../identity.js";
import type { AiGatekeeperBinding } from "../platforms/ai-gateway.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

/**
 * Handler for the `getTenantQuotaUsage` operation.
 *
 * Returns the current usage vs. enforced limit for each tracked quota dimension
 * for the caller's tenant. Quota limits come from the prototype config so the
 * response always reflects the same numbers the policy evaluators enforce.
 *
 * Tenant is resolved from the verified Access token via `getCaller`; callers
 * never assert their own tenant id (same pattern as listApps).
 */
export async function getTenantQuotaUsage(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, services } = input;

  // The deployment quota is a rolling window, so count only deployments within the
  // last N hours — this matches what the promotion policy enforces and the "daily"
  // label on the quota card.
  const deploymentWindowStart = new Date(
    Date.now() - deploymentQuotaWindowHours * 60 * 60 * 1000,
  ).toISOString();

  // Both counts are scoped to the caller's tenant; no cross-tenant reads here.
  const [appCount, deploymentCount, aiRequestCount] = await Promise.all([
    repository.countAppsForTenant(caller.tenantId),
    repository.countDeploymentsForTenant(caller.tenantId, deploymentWindowStart),
    readTenantAiRequestCount({
      repository,
      gatekeeper: services.aiGatekeeper,
      tenantId: caller.tenantId,
    }),
  ]);

  return {
    status: 200,
    body: getTenantQuotaUsageResponseSchema.parse({
      appCount: {
        used: appCount,
        limit: prototypeQuotaLimits.maxAppsPerTenant,
      },
      deploymentCount: {
        // Deployments across all of the tenant's apps within the rolling window.
        used: deploymentCount,
        // The per-app limit is the only deployment ceiling the policy enforces.
        // We display it as a per-app reference point; the windowed tenant total can
        // still exceed it once multiple apps deploy. This is a prototype
        // visualization — a future quota model would define a tenant-level limit.
        limit: prototypeQuotaLimits.maxRetainedDeploymentsPerApp,
      },
      ...(aiRequestCount === undefined ? {} : { aiRequestCount }),
    }),
  };
}

async function readTenantAiRequestCount(input: {
  repository: ControlPlaneRepository;
  gatekeeper: AiGatekeeperBinding | undefined;
  tenantId: string;
}): Promise<{ used: number; limit: number } | undefined> {
  const apps = await input.repository.listAppsForTenant(input.tenantId);
  const aiGrantedApps = apps.filter((appRecord) =>
    appRecord.capabilityGrants.some(
      (grant) => grant.capability === "ai" && grant.status === "enabled",
    ),
  );

  if (aiGrantedApps.length === 0) {
    return undefined;
  }

  if (input.gatekeeper === undefined) {
    // Local/tests without the service binding can still show the prototype limit
    // once an AI grant exists; live control-plane config reads authoritative DO usage.
    return { used: 0, limit: defaultAiRequestLimit * aiGrantedApps.length };
  }

  const usages = await Promise.all(
    aiGrantedApps.map((appRecord) => input.gatekeeper?.getUsage(appRecord.id)),
  );

  return usages.reduce(
    (aggregate, usage) => ({
      used: aggregate.used + (usage?.used ?? 0),
      limit: aggregate.limit + (usage?.limit ?? defaultAiRequestLimit),
    }),
    { used: 0, limit: 0 },
  );
}
