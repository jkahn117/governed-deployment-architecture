/**
 * Stable serving identities for Workers for Platforms deployments.
 *
 * Slugs are presentation and routing data. The WFP User Worker script name uses
 * the internal app/repo name so platform operators see the same handle in both
 * Artifacts and Workers for Platforms.
 */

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
