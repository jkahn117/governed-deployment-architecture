import {
  type AppRouteResolutionResponse,
  appRouteResolutionResponseSchema,
  appSlugSchema,
} from "@gda/contracts";
import { createWfpScriptName } from "../deploy/wfp-serving-identity.js";
import { errorBody } from "../http/json.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";

export const APP_ROUTE_CACHE_CONTROL = "public, max-age=3600, stale-while-revalidate=60";
const APP_ROUTE_CACHE_TAG_PREFIX = "app-route-";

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
}): Promise<AppRouteResolutionResponse | undefined> {
  const slugResult = appSlugSchema.safeParse(input.slug);

  if (!slugResult.success) {
    return undefined;
  }

  const appRecord = await input.repository.getAppBySlug(slugResult.data);

  if (appRecord === undefined) {
    return undefined;
  }

  const appName = appRecord.sourceRepository?.repositoryName ?? appRecord.projectName;

  if (appName === undefined) {
    return undefined;
  }

  return appRouteResolutionResponseSchema.parse({
    slug: appRecord.slug,
    scriptName: createWfpScriptName({
      appName,
    }),
  });
}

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
      { status: 404 },
    );
  }

  const slug = decodeURIComponent(routeMatch[1] ?? "");
  const routeResolution = await resolveAppRoute({ repository: input.repository, slug });

  if (routeResolution === undefined) {
    return Response.json(
      errorBody("app route was not found"),
      { status: 404 },
    );
  }

  return Response.json(routeResolution, {
    headers: {
      "Cache-Control": APP_ROUTE_CACHE_CONTROL,
      "Cache-Tag": createAppRouteCacheTag(routeResolution.slug),
    },
  });
}

export function createAppRouteCacheTag(slug: string): string {
  return `${APP_ROUTE_CACHE_TAG_PREFIX}${slug}`;
}
