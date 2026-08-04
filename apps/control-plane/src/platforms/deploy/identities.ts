import type { DeployInput } from "./deployer.js";

/**
 * Stable serving and platform-owned identities for Workers for Platforms
 * deployments and the AI gatekeeper Worker.
 *
 * Slugs are presentation and routing data. The WFP User Worker script name uses
 * the internal app/repo name so platform operators see the same handle in both
 * Artifacts and Workers for Platforms. Keeping the AI gatekeeper script name
 * centralized here avoids drift between the provisioner, WFP deployer, and
 * deployment runbook.
 */

// Builds the WFP User Worker tags used to find deployed scripts. Cloudflare
// currently allows up to five tags per script upload, so this keeps the
// prototype's most useful ownership dimensions in one shared place.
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

// Runtime identity for the platform-owned AI gatekeeper Worker. Tenant app
// deploys bind this script as `env.AI` when the app has an enabled AI capability
// grant.
export const AI_GATEKEEPER_SCRIPT_NAME = "gda-ai-gatekeeper";

// Named RPC entrypoint exposed by the gatekeeper Worker.
export const AI_GATEKEEPER_ENTRYPOINT = "AiGatekeeperEntrypoint";

// Stable shared-namespace script identity used by both WFP deploy adapters and
// the app-router directory resolver.
export function createWfpScriptName(input: { appName: string }): string {
  return normalizeScriptNamePart(input.appName);
}

// Public URL the app-router serves for a deployed app slug. Subdomain-per-app
// (#16): the slug becomes the leftmost hostname label of the router origin, e.g.
// routerBaseUrl `https://apps.example.com` + slug `customer-demo` ->
// `https://customer-demo.apps.example.com/`.
export function createSubdomainAppUrl(input: { routerBaseUrl: string; appSlug: string }): string {
  const url = new URL(input.routerBaseUrl);
  url.hostname = `${input.appSlug}.${url.hostname}`;
  url.pathname = "/";
  return url.toString();
}

function normalizeScriptNamePart(part: string): string {
  return part.toLowerCase().replaceAll(/[^a-z0-9_-]+/g, "-");
}
