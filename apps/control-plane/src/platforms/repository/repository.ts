import type {
  App,
  AppVersion,
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
  Deployment,
  PolicyDecision,
} from "@gda/contracts";

/**
 * Result of atomically claiming one source-keyed canonical build.
 *
 * `winner` owns the durable BuildAttempt for (app, deploy branch, commit).
 * `duplicate` means another native Workflow instance already holds that claim;
 * the loser must exit before checkout or tenant execution.
 */
export type CanonicalBuildSourceClaim = {
  role: "winner" | "duplicate";
  /** True only when this call inserted the canonical attempt. */
  created: boolean;
  buildAttempt: BuildAttempt;
  buildSession: BuildSession;
  buildEvents: BuildProgressEvent[];
};

/**
 * Persistence boundary for control-plane records used by current HTTP handlers.
 *
 * The interface is async so the in-memory prototype can be replaced by a
 * PlanetScale-backed adapter later without changing route handler flow.
 */
export type ControlPlaneRepository = {
  // Counts active apps only; archived apps retain history and slugs without consuming quota.
  countAppsForTenant(tenantId: string): Promise<number>;
  // Returns the deployment count across all apps that belong to the tenant. When
  // `since` (an ISO timestamp) is given, only deployments created at or after it
  // are counted, matching the rolling deployment window shown on the quota card.
  countDeploymentsForTenant(tenantId: string, since?: string): Promise<number>;
  listAppsForTenant(tenantId: string): Promise<App[]>;
  listAllApps(): Promise<App[]>;
  countAppVersionsForApp(appId: string): Promise<number>;
  // Counts deployments for an app. When `since` (an ISO timestamp) is provided,
  // only deployments created at or after it are counted — this powers the rolling
  // deployment quota window. Omitting `since` counts all deployments (lifetime).
  countDeploymentsForApp(appId: string, since?: string): Promise<number>;
  countPolicyDecisionsForApp(appId: string): Promise<number>;
  getApp(appId: string): Promise<App | undefined>;
  getAppBySlug(slug: string): Promise<App | undefined>;
  getAppBySourceRepository(input: {
    artifactsNamespace: string;
    repositoryName: string;
  }): Promise<App | undefined>;
  saveApp(appRecord: App): Promise<void>;
  // Compare-and-set boundary preventing promotion from overwriting archival.
  saveAppIfActive(appRecord: App): Promise<boolean>;
  getLatestDeploymentForApp(appId: string): Promise<Deployment | undefined>;
  // Returns the newest deployment that reached production, including later rollbacks.
  getLatestSuccessfulDeploymentForApp(appId: string): Promise<Deployment | undefined>;
  getDeployment(deploymentId: string): Promise<Deployment | undefined>;
  getBuildAttemptBySource(input: {
    appId: string;
    deployBranch: string;
    commitSha: string;
  }): Promise<BuildAttempt | undefined>;
  /**
   * Atomically create-or-recover the canonical BuildAttempt for one source key
   * `(appId, deployBranch, commitSha)`. SQLite uniqueness (and the in-memory
   * equivalent) ensure concurrent claimants produce one winner.
   */
  claimCanonicalBuildSource(input: {
    buildAttempt: BuildAttempt;
    buildSession: BuildSession;
    buildEvents: BuildProgressEvent[];
  }): Promise<CanonicalBuildSourceClaim>;
  // App-scoped build discovery: the newest build attempt for the app by
  // `createdAt`. Lets the dashboard show and refresh build status from the app id
  // alone (no source coordinates) and always reflect the latest build.
  getCurrentBuildForApp(appId: string): Promise<BuildAttempt | undefined>;
  getBuildAttempt(buildAttemptId: string): Promise<BuildAttempt | undefined>;
  listBuildAttempts(input: { createdAtOrAfter?: string }): Promise<BuildAttempt[]>;
  getBuildSession(buildSessionId: string): Promise<BuildSession | undefined>;
  listBuildProgressEvents(buildAttemptId: string): Promise<BuildProgressEvent[]>;
  saveBuildAttempt(buildAttempt: BuildAttempt): Promise<void>;
  saveBuildSession(buildSession: BuildSession): Promise<void>;
  saveBuildProgressEvents(buildEvents: BuildProgressEvent[]): Promise<void>;
  saveAppVersion(appVersion: AppVersion): Promise<void>;
  // Returns retained AppVersions for an app, newest-first, capped at `limit`.
  // Used by the dashboard Diff tab for deploy-to-deploy source comparison.
  listAppVersionsForApp(appId: string, limit: number): Promise<AppVersion[]>;
  // Looks up one AppVersion by id (used when joining versions to deployments).
  getAppVersion(appVersionId: string): Promise<AppVersion | undefined>;
  saveDeployment(deployment: Deployment): Promise<void>;
  savePolicyDecision(policyDecision: PolicyDecision): Promise<void>;
  getPolicyDecision(policyDecisionId: string): Promise<PolicyDecision | undefined>;
  // Returns the most recent policy decisions for an app, newest-first, capped
  // at `limit`. Used by the dashboard Policy tab to surface governance history.
  listPolicyDecisionsForApp(appId: string, limit: number): Promise<PolicyDecision[]>;
};

type InMemoryControlPlaneState = {
  // App records stand in for the future durable app table.
  apps: Map<string, App>;
  // Build attempts model canonical builds before a Workflow-backed runner exists.
  buildAttempts: Map<string, BuildAttempt>;
  // Build sessions represent transient status channels clients can reconnect to.
  buildSessions: Map<string, BuildSession>;
  // Progress events are bounded prototype feedback, not durable audit history.
  buildProgressEvents: BuildProgressEvent[];
  // App versions are immutable deployable units produced by successful builds.
  appVersions: Map<string, AppVersion>;
  // Deployment records preserve production history for quota and audit checks.
  deployments: Map<string, Deployment>;
  // Deployment lookup keeps read handlers shaped before deployment writes exist.
  latestDeploymentsByAppId: Map<string, Deployment>;
  // Policy decisions prove the audit-write sequence before real persistence.
  policyDecisions: PolicyDecision[];
};

// Selects the "current" build attempt for an app from a set of its attempts.
//
// Shared by every repository adapter so app-scoped build discovery behaves the
// same in memory and in SQLite. "Current" is simply the newest attempt by the
// durable `createdAt` timestamp (lexicographic ISO sort), never source
// coordinates or a mock commit SHA. We deliberately do NOT prefer an in-progress
// build: an older build stuck in running/queued must never override a newer
// attempt, otherwise the dashboard's refresh appears to revert to a previous
// build instead of showing the latest one.
export function selectCurrentBuildAttempt(buildAttempts: BuildAttempt[]): BuildAttempt | undefined {
  const newestFirst = [...buildAttempts].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
  return newestFirst[0];
}

// Serializes concurrent claimCanonicalBuildSource calls that share a source key
// so the in-memory adapter matches SQLite uniqueness under Promise.all races.
function sourceClaimKey(buildAttempt: BuildAttempt): string {
  return [
    buildAttempt.appId,
    buildAttempt.sourceIdentity.deployBranch,
    buildAttempt.sourceIdentity.commitSha,
  ].join("\0");
}

function recoverCanonicalBuildSourceClaim(
  state: InMemoryControlPlaneState,
  existing: BuildAttempt,
  proposed: BuildAttempt,
): CanonicalBuildSourceClaim {
  const buildSessionId = existing.buildSessionId;
  if (buildSessionId === undefined) {
    throw new Error(`canonical build ${existing.id} is missing buildSessionId after source claim`);
  }
  const buildSession = state.buildSessions.get(buildSessionId);
  if (buildSession === undefined) {
    throw new Error(`canonical build session ${buildSessionId} is missing after source claim`);
  }
  const buildEvents = state.buildProgressEvents
    .filter((event) => event.buildAttemptId === existing.id)
    .sort((left, right) => left.sequence - right.sequence);
  const sameWinner =
    existing.workflowInstanceId !== undefined &&
    existing.workflowInstanceId === proposed.workflowInstanceId;

  return {
    role: sameWinner ? "winner" : "duplicate",
    created: false,
    buildAttempt: existing,
    buildSession,
    buildEvents,
  };
}

// Creates isolated prototype state for tests and local service instances.
export function createInMemoryControlPlaneRepository(): ControlPlaneRepository {
  const state: InMemoryControlPlaneState = {
    apps: new Map<string, App>(),
    buildAttempts: new Map<string, BuildAttempt>(),
    buildSessions: new Map<string, BuildSession>(),
    buildProgressEvents: [],
    appVersions: new Map<string, AppVersion>(),
    deployments: new Map<string, Deployment>(),
    latestDeploymentsByAppId: new Map<string, Deployment>(),
    policyDecisions: [],
  };
  // Per-source-key mutex chain: each claim awaits the previous claim on that key.
  const sourceClaimChains = new Map<string, Promise<void>>();

  return {
    async countAppsForTenant(tenantId) {
      return [...state.apps.values()].filter(
        (appRecord) => appRecord.tenantId === tenantId && appRecord.status === "active",
      ).length;
    },
    async countDeploymentsForTenant(tenantId, since) {
      // Sum deployments across every app that belongs to this tenant, optionally
      // limited to the rolling window. createdAt is ISO, so lexicographic >= is a
      // valid chronological compare.
      return [...state.deployments.values()].filter(
        (deployment) =>
          deployment.tenantId === tenantId &&
          (since === undefined || deployment.createdAt >= since),
      ).length;
    },
    async listAppsForTenant(tenantId) {
      // Returns all apps for the tenant; ordering is insertion order (Map).
      return [...state.apps.values()].filter((appRecord) => appRecord.tenantId === tenantId);
    },
    async listAllApps() {
      // Platform overview read model: cross-tenant by design for the prototype.
      return [...state.apps.values()];
    },
    async countAppVersionsForApp(appId) {
      return [...state.appVersions.values()].filter((appVersion) => appVersion.appId === appId)
        .length;
    },
    async countDeploymentsForApp(appId, since) {
      // Filter to this app, then (optionally) to the rolling window. createdAt is
      // an ISO timestamp, so lexicographic >= is a valid chronological compare.
      return [...state.deployments.values()].filter(
        (deployment) =>
          deployment.appId === appId && (since === undefined || deployment.createdAt >= since),
      ).length;
    },
    async countPolicyDecisionsForApp(appId) {
      return state.policyDecisions.filter((policyDecision) => policyDecision.appId === appId)
        .length;
    },
    async getApp(appId) {
      return state.apps.get(appId);
    },
    async getAppBySlug(slug) {
      return [...state.apps.values()].find((appRecord) => appRecord.slug === slug);
    },
    async getAppBySourceRepository(input) {
      return [...state.apps.values()].find(
        (appRecord) =>
          appRecord.sourceRepository?.artifactsNamespace === input.artifactsNamespace &&
          appRecord.sourceRepository.repositoryName === input.repositoryName,
      );
    },
    async saveApp(appRecord) {
      state.apps.set(appRecord.id, appRecord);
    },
    async saveAppIfActive(appRecord) {
      if (state.apps.get(appRecord.id)?.status !== "active") {
        return false;
      }
      state.apps.set(appRecord.id, appRecord);
      return true;
    },
    async getLatestDeploymentForApp(appId) {
      return state.latestDeploymentsByAppId.get(appId);
    },
    async getLatestSuccessfulDeploymentForApp(appId) {
      return [...state.deployments.values()]
        .filter(
          (deployment) =>
            deployment.appId === appId &&
            (deployment.status === "active" || deployment.status === "rolled-back"),
        )
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    },
    async getDeployment(deploymentId) {
      return state.deployments.get(deploymentId);
    },
    async getBuildAttemptBySource(input) {
      return [...state.buildAttempts.values()].find(
        (buildAttempt) =>
          buildAttempt.appId === input.appId &&
          buildAttempt.sourceIdentity.deployBranch === input.deployBranch &&
          buildAttempt.sourceIdentity.commitSha === input.commitSha,
      );
    },
    async claimCanonicalBuildSource(input) {
      // Serialize concurrent claimants for the same source key so Promise.all
      // races match SQLite UNIQUE(app_id, deploy_branch, commit_sha) behavior.
      const key = sourceClaimKey(input.buildAttempt);
      const previous = sourceClaimChains.get(key) ?? Promise.resolve();
      let releaseCurrent!: () => void;
      const current = new Promise<void>((resolve) => {
        releaseCurrent = resolve;
      });
      sourceClaimChains.set(
        key,
        previous.then(() => current),
      );
      await previous;

      try {
        const existing = [...state.buildAttempts.values()].find(
          (buildAttempt) =>
            buildAttempt.appId === input.buildAttempt.appId &&
            buildAttempt.sourceIdentity.deployBranch ===
              input.buildAttempt.sourceIdentity.deployBranch &&
            buildAttempt.sourceIdentity.commitSha === input.buildAttempt.sourceIdentity.commitSha,
        );

        if (existing !== undefined) {
          return recoverCanonicalBuildSourceClaim(state, existing, input.buildAttempt);
        }

        state.buildAttempts.set(input.buildAttempt.id, input.buildAttempt);
        state.buildSessions.set(input.buildSession.id, input.buildSession);
        for (const buildEvent of input.buildEvents) {
          const existingIndex = state.buildProgressEvents.findIndex(
            (existingEvent) => existingEvent.id === buildEvent.id,
          );
          if (existingIndex === -1) {
            state.buildProgressEvents.push(buildEvent);
          } else {
            state.buildProgressEvents[existingIndex] = buildEvent;
          }
        }

        return {
          role: "winner",
          created: true,
          buildAttempt: input.buildAttempt,
          buildSession: input.buildSession,
          buildEvents: input.buildEvents,
        };
      } finally {
        releaseCurrent();
      }
    },
    async getCurrentBuildForApp(appId) {
      const attemptsForApp = [...state.buildAttempts.values()].filter(
        (buildAttempt) => buildAttempt.appId === appId,
      );
      return selectCurrentBuildAttempt(attemptsForApp);
    },
    async getBuildAttempt(buildAttemptId) {
      return state.buildAttempts.get(buildAttemptId);
    },
    async listBuildAttempts(input) {
      return [...state.buildAttempts.values()]
        .filter(
          (buildAttempt) =>
            input.createdAtOrAfter === undefined ||
            buildAttempt.createdAt >= input.createdAtOrAfter,
        )
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    },
    async getBuildSession(buildSessionId) {
      return state.buildSessions.get(buildSessionId);
    },
    async listBuildProgressEvents(buildAttemptId) {
      return state.buildProgressEvents
        .filter((buildEvent) => buildEvent.buildAttemptId === buildAttemptId)
        .sort((left, right) => left.sequence - right.sequence);
    },
    async saveBuildAttempt(buildAttempt) {
      state.buildAttempts.set(buildAttempt.id, buildAttempt);
    },
    async saveBuildSession(buildSession) {
      state.buildSessions.set(buildSession.id, buildSession);
    },
    async saveBuildProgressEvents(buildEvents) {
      // Match the durable adapter's event-id upsert so transition retries do not duplicate history.
      for (const buildEvent of buildEvents) {
        const existingIndex = state.buildProgressEvents.findIndex(
          (existingEvent) => existingEvent.id === buildEvent.id,
        );

        if (existingIndex === -1) {
          state.buildProgressEvents.push(buildEvent);
        } else {
          state.buildProgressEvents[existingIndex] = buildEvent;
        }
      }
    },
    async saveAppVersion(appVersion) {
      state.appVersions.set(appVersion.id, appVersion);
    },
    async listAppVersionsForApp(appId, limit) {
      // Newest-first by createdAt (ISO lexicographic sort), then cap.
      return [...state.appVersions.values()]
        .filter((appVersion) => appVersion.appId === appId)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .slice(0, limit);
    },
    async getAppVersion(appVersionId) {
      return state.appVersions.get(appVersionId);
    },
    async saveDeployment(deployment) {
      state.deployments.set(deployment.id, deployment);
      state.latestDeploymentsByAppId.set(deployment.appId, deployment);
    },
    async savePolicyDecision(policyDecision) {
      // Match SQLite's id upsert so a lost response cannot duplicate an audit fact.
      const existingIndex = state.policyDecisions.findIndex(
        (existingDecision) => existingDecision.id === policyDecision.id,
      );

      if (existingIndex === -1) {
        state.policyDecisions.push(policyDecision);
      } else {
        state.policyDecisions[existingIndex] = policyDecision;
      }
    },
    async getPolicyDecision(policyDecisionId) {
      return state.policyDecisions.find((decision) => decision.id === policyDecisionId);
    },
    async listPolicyDecisionsForApp(appId, limit) {
      // Newest-first: reverse insertion order, then cap at the requested limit.
      return [...state.policyDecisions]
        .filter((decision) => decision.appId === appId)
        .reverse()
        .slice(0, limit);
    },
  };
}
