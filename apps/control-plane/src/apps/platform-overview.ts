import {
  type App,
  type BuildAttempt,
  type GetPlatformOverviewRequest,
  type PlatformBuildSummary,
  type PlatformUserSummary,
  getPlatformOverviewResponseSchema,
} from "@gda/contracts";
import { type JsonResult, serviceUnavailable } from "../api/json.js";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

/**
 * Platform overview read model for the prototype dashboard.
 *
 * This intentionally aggregates across all tenants so the platform owner can see
 * fleet-level build health and user/app distribution while evaluating the
 * architecture. It is read-only and isolated to this handler until a real admin
 * role model replaces the shim below.
 */

const HORIZON_MS: Record<GetPlatformOverviewRequest["horizon"], number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

export async function getPlatformOverview(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: GetPlatformOverviewRequest;
}): Promise<JsonResult> {
  // SHIM(admin-auth): any authenticated dashboard viewer may read the prototype
  // platform overview. Replace this with a real platform-admin role check before
  // using the endpoint for production cross-tenant reads.
  void input.caller;

  const createdAtOrAfter = new Date(
    Date.now() - HORIZON_MS[input.request.horizon],
  ).toISOString();
  let apps: App[];
  let builds: BuildAttempt[];

  try {
    [apps, builds] = await Promise.all([
      input.repository.listAllApps(),
      input.repository.listBuildAttempts({ createdAtOrAfter }),
    ]);
  } catch (error) {
    return serviceUnavailable(`platform overview store read failed: ${formatStoreError(error)}`);
  }
  const appsById = new Map(apps.map((app) => [app.id, app]));
  const buildSummary = summarizeBuilds(builds);
  const users = summarizeUsers({ apps, builds });

  return {
    status: 200,
    body: getPlatformOverviewResponseSchema.parse({
      buildSummary,
      builds: builds.map((buildAttempt) => ({
        buildAttempt,
        app: appsById.get(buildAttempt.appId),
        ...readBuildDuration(buildAttempt),
      })),
      users,
    }),
  };
}

function formatStoreError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function summarizeBuilds(builds: BuildAttempt[]): PlatformBuildSummary {
  const summary: PlatformBuildSummary = {
    total: builds.length,
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    canceled: 0,
  };

  for (const buildAttempt of builds) {
    summary[buildAttempt.status] += 1;
  }

  return summary;
}

function summarizeUsers(input: {
  apps: App[];
  builds: BuildAttempt[];
}): PlatformUserSummary[] {
  const usersByTenant = new Map<string, PlatformUserSummary>();

  for (const app of input.apps) {
    const user = ensureUser(usersByTenant, app.tenantId);
    user.appCount += 1;

    if (user.email === undefined && app.createdByActorEmail !== undefined) {
      user.email = app.createdByActorEmail;
    }

    user.lastSeenAt = maxTimestamp(user.lastSeenAt, app.updatedAt, app.createdAt);
  }

  for (const buildAttempt of input.builds) {
    const user = ensureUser(usersByTenant, buildAttempt.tenantId);
    user.buildCount += 1;
    user.lastSeenAt = maxTimestamp(user.lastSeenAt, buildAttempt.createdAt);
  }

  return [...usersByTenant.values()].sort((left, right) => {
    const appCountDifference = right.appCount - left.appCount;

    if (appCountDifference !== 0) {
      return appCountDifference;
    }

    return (right.lastSeenAt ?? "").localeCompare(left.lastSeenAt ?? "");
  });
}

function ensureUser(
  usersByTenant: Map<string, PlatformUserSummary>,
  tenantId: string,
): PlatformUserSummary {
  const existing = usersByTenant.get(tenantId);

  if (existing !== undefined) {
    return existing;
  }

  const created: PlatformUserSummary = {
    tenantId,
    appCount: 0,
    buildCount: 0,
  };
  usersByTenant.set(tenantId, created);
  return created;
}

function maxTimestamp(...timestamps: Array<string | undefined>): string | undefined {
  return timestamps.reduce<string | undefined>((latest, timestamp) => {
    if (timestamp === undefined) {
      return latest;
    }

    if (latest === undefined || timestamp > latest) {
      return timestamp;
    }

    return latest;
  }, undefined);
}

function readBuildDuration(
  buildAttempt: BuildAttempt,
): { durationMs?: number } {
  if (buildAttempt.startedAt === undefined || buildAttempt.finishedAt === undefined) {
    return {};
  }

  const durationMs = Date.parse(buildAttempt.finishedAt) - Date.parse(buildAttempt.startedAt);

  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return {};
  }

  return { durationMs };
}
