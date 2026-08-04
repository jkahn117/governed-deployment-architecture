import {
  type AppRouteResolutionResponse,
  appRouteResolutionResponseSchema,
  appSlugSchema,
} from "@gda/contracts";
import { createWfpScriptName } from "../platforms/deploy/identities.js";
import { errorBody } from "../api/json.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

export const APP_ROUTE_CACHE_CONTROL = "public, max-age=3600, stale-while-revalidate=60";
// Negative route responses must never be cached — a stale 404 persists after the
// app becomes active or after promotion fixes a script-name mismatch, making the
// app unreachable for up to the heuristic TTL even though the purge ran.
const APP_ROUTE_404_CACHE_CONTROL = "no-store";
const APP_ROUTE_CACHE_TAG_PREFIX = "app-route-";

// The reason a route resolution returned no result. Surfaced in the 404 body so
// the app-router's canonical log line and ad-hoc curl debugging can distinguish
// "never existed" from "archived" from "no repository name to derive a script
// name from" without a second round-trip to the control plane.
export type AppRouteNotFoundReason =
  | "app-not-found"
  | "app-archived"
  | "missing-repository-name";

export type AppRouteResult =
  | { status: "found"; resolution: AppRouteResolutionResponse }
  | { status: "not-found"; reason: AppRouteNotFoundReason };

/**
 * Router-facing app directory read model.
 *
 * The app-router uses this through a Workers service-binding RPC entrypoint so
 * route changes are driven by control-plane app state, not by redeploying a
 * static router var. Slugs are globally unique in the prototype, which lets the
 * router resolve slug -> internal WFP script name without tenant identity.
 */
export async function resolveAppRoute(input: {
  repository: ControlPlaneRepository;
  slug: string;
}): Promise<AppRouteResult> {
  const slugResult = appSlugSchema.safeParse(input.slug);

  if (!slugResult.success) {
    return { status: "not-found", reason: "app-not-found" };
  }

  const appRecord = await input.repository.getAppBySlug(slugResult.data);

  if (appRecord === undefined) {
    return { status: "not-found", reason: "app-not-found" };
  }

  if (appRecord.status !== "active") {
    return { status: "not-found", reason: "app-archived" };
  }

  // Derive the WFP script name from the same source the deployer uses. The
  // deployer (wfp-deployer / wfp-worker-deployer) publishes to
  // `createWfpScriptName({ appName: artifactIdentity.repositoryName })`, and
  // `artifactIdentity.repositoryName` traces back to `sourceRepository.repositoryName`
  // via `createSourceIdentity`. This resolver MUST use the same field — falling
  // back to `projectName` or `slug` produces a script name the deployer never
  // published to, so the app-router dispatches to a non-existent WFP script and
  // the app returns "not found" after promotion.
  const appName = appRecord.sourceRepository?.repositoryName;

  if (appName === undefined) {
    return { status: "not-found", reason: "missing-repository-name" };
  }

  return {
    status: "found",
    resolution: appRouteResolutionResponseSchema.parse({
      slug: appRecord.slug,
      scriptName: createWfpScriptName({
        appName,
      }),
    }),
  };
}

// Human-readable messages for each not-found reason, used in the 404 body so
// the response is self-diagnosing without requiring callers to parse codes.
const APP_ROUTE_NOT_FOUND_MESSAGES: Record<AppRouteNotFoundReason, string> = {
  "app-not-found": "app route was not found: no active app for this slug",
  "app-archived": "app route was not found: app is archived",
  "missing-repository-name":
    "app route was not found: app has no source repository name to derive a WFP script name",
};

/**
 * Fetch-shaped route lookup for AppDirectoryEntrypoint so Workers Cache can
 * cache the router's slug -> scriptName read model on GET requests.
 */
export async function resolveAppRouteFetch(input: {
  repository: ControlPlaneRepository;
  request: Request;
}): Promise<Response> {
  const url = new URL(input.request.url);
  const routeMatch = /^\/route\/([^/]+)$/.exec(url.pathname);

  if (input.request.method !== "GET" || routeMatch === null) {
    return Response.json(
      errorBody("app route lookup was not found"),
      { status: 404, headers: { "Cache-Control": APP_ROUTE_404_CACHE_CONTROL } },
    );
  }

  const slug = decodeURIComponent(routeMatch[1] ?? "");
  const result = await resolveAppRoute({ repository: input.repository, slug });

  if (result.status === "not-found") {
    return Response.json(
      errorBody(APP_ROUTE_NOT_FOUND_MESSAGES[result.reason], { reason: result.reason }),
      { status: 404, headers: { "Cache-Control": APP_ROUTE_404_CACHE_CONTROL } },
    );
  }

  return Response.json(result.resolution, {
    headers: {
      "Cache-Control": APP_ROUTE_CACHE_CONTROL,
      "Cache-Tag": createAppRouteCacheTag(result.resolution.slug),
    },
  });
}

export function createAppRouteCacheTag(slug: string): string {
  return `${APP_ROUTE_CACHE_TAG_PREFIX}${slug}`;
}
