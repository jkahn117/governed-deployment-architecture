import type { DeployInput } from "./deployer.js";

/**
 * Builds the WFP User Worker tags used to find deployed scripts.
 *
 * Cloudflare currently allows up to five tags per script upload, so this keeps
 * the prototype's most useful ownership dimensions in one shared place.
 */
export function createWfpWorkerTags(input: Pick<
  DeployInput,
  | "tenantId"
  | "appId"
> & { appName: string }): string[] {
  return [
    `tenant:${input.tenantId}`,
    `app_id:${input.appId}`,
    `app_name:${input.appName}`,
  ];
}
