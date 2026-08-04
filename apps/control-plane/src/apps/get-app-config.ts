import {
  type GetAppConfigRequest,
  getAppConfigResponseSchema,
} from "@gda/contracts";
import { notFound, type JsonResult, serviceUnavailable } from "../api/json.js";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

/**
 * getAppConfig: dashboard-only read of the platform-synthesized wrangler config.
 *
 * Returns the `wfpDeployedConfig` persisted on the latest deployment for an app —
 * what the platform actually deployed on the tenant's behalf (real D1 id, AI
 * service binding to the gatekeeper, observability, tenant tags). This makes the
 * platform's transformation visible: the tenant's local-dev `wrangler.jsonc` has
 * placeholder bindings and no AI binding; the platform synthesizes the real
 * config from `capabilityGrants` at deploy time (ADR-0007).
 *
 * Tenant isolation: the caller's app ownership is verified through the repository
 * (same pattern as getAppLogs / listAppPolicyDecisions). A missing app or a
 * tenantId mismatch both read as 404 — never disclose another tenant's app.
 *
 * The config is absent when no deployment exists, the deployment failed, or the
 * deployment predates config persistence (e.g. stub deployer or older records).
 * The dashboard renders an empty state in that case.
 */
export async function getAppConfig(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: GetAppConfigRequest;
}): Promise<JsonResult> {
  const { repository, caller, request } = input;

  // Verify the caller's tenant owns this app. A missing app or tenantId mismatch
  // both read as 404 — never disclose the existence of another tenant's app.
  let appRecord: Awaited<ReturnType<typeof repository.getApp>>;

  try {
    appRecord = await repository.getApp(request.appId);
  } catch (error) {
    return serviceUnavailable(`store read failed: ${String(error)}`);
  }

  if (appRecord === undefined || appRecord.tenantId !== caller.tenantId) {
    return notFound("app was not found");
  }

  // Read the latest deployment; the config is persisted on it at deploy time.
  let deployment: Awaited<ReturnType<typeof repository.getLatestDeploymentForApp>>;

  try {
    deployment = await repository.getLatestDeploymentForApp(request.appId);
  } catch (error) {
    return serviceUnavailable(`store read failed: ${String(error)}`);
  }

  // No deployment yet, or the deployment predates config persistence — return
  // the empty state so the dashboard renders "no config available" instead of
  // an error.
  const config = deployment?.wfpDeployedConfig;

  return {
    status: 200,
    body: getAppConfigResponseSchema.parse(
      config !== undefined ? { config } : {},
    ),
  };
}
