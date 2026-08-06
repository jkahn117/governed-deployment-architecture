import type {
  App,
  AppVersion,
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
  Deployment,
  PolicyDecision,
} from "@gda/contracts";
import { DurableObject } from "cloudflare:workers";

import type { CanonicalBuildSourceClaim, ControlPlaneRepository } from "./repository.js";
import { createSqliteControlPlaneRepository } from "./sqlite-repository.js";

/**
 * Durable Object that serves the control-plane repository as a single shared,
 * cross-isolate store (Step 3).
 *
 * The push handler (fetch isolate) and the canonical-build Workflow (a separate
 * isolate in production) both read and write control-plane records. A per-isolate
 * in-memory module singleton cannot be shared between them, so all repository
 * access is routed through one Durable Object instance (addressed by the fixed
 * name "control-plane"). Its RPC surface mirrors {@link ControlPlaneRepository}.
 *
 * Records are durable: they live in this DO's embedded SQLite store (via the
 * SQLite repository adapter), so they survive isolate eviction. Production-grade
 * concerns (a Hyperdrive + PlanetScale adapter, retention/pruning) can later
 * replace the adapter behind the same async port without touching callers.
 */
export class ControlPlaneStoreObject extends DurableObject<Env> {
  // Durable adapter backed by this DO's embedded SQLite store. Built in the
  // constructor because it needs `ctx.storage.sql` to create its schema.
  private readonly repository: ControlPlaneRepository;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.repository = createSqliteControlPlaneRepository(ctx.storage.sql, (closure) =>
      ctx.storage.transactionSync(closure),
    );
  }

  // Each method below is an RPC entry point that forwards to the in-memory
  // adapter, keeping the store's behavior identical to the single-isolate path.
  countAppsForTenant(tenantId: string): Promise<number> {
    return this.repository.countAppsForTenant(tenantId);
  }

  listAppsForTenant(tenantId: string): Promise<App[]> {
    return this.repository.listAppsForTenant(tenantId);
  }

  listAllApps(): Promise<App[]> {
    return this.repository.listAllApps();
  }

  countAppVersionsForApp(appId: string): Promise<number> {
    return this.repository.countAppVersionsForApp(appId);
  }

  countDeploymentsForApp(appId: string, since?: string): Promise<number> {
    return this.repository.countDeploymentsForApp(appId, since);
  }

  countPolicyDecisionsForApp(appId: string): Promise<number> {
    return this.repository.countPolicyDecisionsForApp(appId);
  }

  getApp(appId: string): Promise<App | undefined> {
    return this.repository.getApp(appId);
  }

  getAppBySlug(slug: string): Promise<App | undefined> {
    return this.repository.getAppBySlug(slug);
  }

  getAppBySourceRepository(input: {
    artifactsNamespace: string;
    repositoryName: string;
  }): Promise<App | undefined> {
    return this.repository.getAppBySourceRepository(input);
  }

  saveApp(appRecord: App): Promise<void> {
    return this.repository.saveApp(appRecord);
  }

  saveAppIfActive(appRecord: App): Promise<boolean> {
    return this.repository.saveAppIfActive(appRecord);
  }

  getLatestDeploymentForApp(appId: string): Promise<Deployment | undefined> {
    return this.repository.getLatestDeploymentForApp(appId);
  }

  getLatestSuccessfulDeploymentForApp(appId: string): Promise<Deployment | undefined> {
    return this.repository.getLatestSuccessfulDeploymentForApp(appId);
  }

  getDeployment(deploymentId: string): Promise<Deployment | undefined> {
    return this.repository.getDeployment(deploymentId);
  }

  getBuildAttemptBySource(input: {
    appId: string;
    deployBranch: string;
    commitSha: string;
  }): Promise<BuildAttempt | undefined> {
    return this.repository.getBuildAttemptBySource(input);
  }

  // Atomic create-or-recover for one source-keyed canonical build (ADR-0009).
  claimCanonicalBuildSource(input: {
    buildAttempt: BuildAttempt;
    buildSession: BuildSession;
    buildEvents: BuildProgressEvent[];
  }): Promise<CanonicalBuildSourceClaim> {
    return this.repository.claimCanonicalBuildSource(input);
  }

  getCurrentBuildForApp(appId: string): Promise<BuildAttempt | undefined> {
    return this.repository.getCurrentBuildForApp(appId);
  }

  getBuildAttempt(buildAttemptId: string): Promise<BuildAttempt | undefined> {
    return this.repository.getBuildAttempt(buildAttemptId);
  }

  listBuildAttempts(input: { createdAtOrAfter?: string }): Promise<BuildAttempt[]> {
    return this.repository.listBuildAttempts(input);
  }

  getBuildSession(buildSessionId: string): Promise<BuildSession | undefined> {
    return this.repository.getBuildSession(buildSessionId);
  }

  listBuildProgressEvents(buildAttemptId: string): Promise<BuildProgressEvent[]> {
    return this.repository.listBuildProgressEvents(buildAttemptId);
  }

  saveBuildAttempt(buildAttempt: BuildAttempt): Promise<void> {
    return this.repository.saveBuildAttempt(buildAttempt);
  }

  saveBuildSession(buildSession: BuildSession): Promise<void> {
    return this.repository.saveBuildSession(buildSession);
  }

  saveBuildProgressEvents(buildEvents: BuildProgressEvent[]): Promise<void> {
    return this.repository.saveBuildProgressEvents(buildEvents);
  }

  saveAppVersion(appVersion: AppVersion): Promise<void> {
    return this.repository.saveAppVersion(appVersion);
  }

  // Returns retained AppVersions for an app, newest-first. RPC for Diff tab.
  listAppVersionsForApp(appId: string, limit: number): Promise<AppVersion[]> {
    return this.repository.listAppVersionsForApp(appId, limit);
  }

  getAppVersion(appVersionId: string): Promise<AppVersion | undefined> {
    return this.repository.getAppVersion(appVersionId);
  }

  saveDeployment(deployment: Deployment): Promise<void> {
    return this.repository.saveDeployment(deployment);
  }

  savePolicyDecision(policyDecision: PolicyDecision): Promise<void> {
    return this.repository.savePolicyDecision(policyDecision);
  }

  getPolicyDecision(policyDecisionId: string): Promise<PolicyDecision | undefined> {
    return this.repository.getPolicyDecision(policyDecisionId);
  }

  // Returns the most recent policy decisions for an app, newest-first, capped
  // at `limit`. RPC entry point for the dashboard Policy tab.
  listPolicyDecisionsForApp(appId: string, limit: number): Promise<PolicyDecision[]> {
    return this.repository.listPolicyDecisionsForApp(appId, limit);
  }

  // Returns the total deployment count across all apps that belong to the
  // tenant. RPC entry point for the quota visualization card.
  countDeploymentsForTenant(tenantId: string, since?: string): Promise<number> {
    return this.repository.countDeploymentsForTenant(tenantId, since);
  }
}
