import { describe, expect, it } from "vitest";
import type {
  App,
  ArtifactDeployTarget,
  ArtifactIdentity,
  BuildAttempt,
  BuildProgressEvent,
  BuildSession,
} from "@gda/contracts";
import {
  staticAppStarterTemplateId,
  staticAppStarterTemplateVersionId,
  workerAppStarterTemplateId,
  workerAppStarterTemplateVersionId,
} from "@gda/template-registry";
import type { BuildRunner } from "../src/platforms/build-runner/build-runner.js";
import type { BuildSessionObjectStub } from "../src/bindings.js";
import { executePromotion } from "../src/builds/promotion-phase.js";
import type { Deployer } from "../src/platforms/deploy/deployer.js";
import { createAppCapabilities } from "../src/platforms/app-capabilities.js";
import {
  createInMemoryControlPlaneRepository,
  type ControlPlaneRepository,
} from "../src/platforms/repository/repository.js";

const now = "2026-07-28T12:00:00.000Z";
const appId = "app-promotion-retry";
const buildAttemptId = "build-promotion-retry";
const buildSessionId = "session-promotion-retry";

// Which template the promoted app is bound to. Promotion reads the template's
// declared deploy target to pick a deployer, so fixtures parameterize the pair.
type TemplateSelection = {
  templateId: string;
  templateVersionId: string;
};

const workerAppTemplateSelection: TemplateSelection = {
  templateId: workerAppStarterTemplateId,
  templateVersionId: workerAppStarterTemplateVersionId,
};

const staticAppTemplateSelection: TemplateSelection = {
  templateId: staticAppStarterTemplateId,
  templateVersionId: staticAppStarterTemplateVersionId,
};

function createArtifactIdentity(selection: TemplateSelection): ArtifactIdentity {
  return {
    artifactsNamespace: "gda",
    repositoryName: "promotion-retry",
    ref: "refs/heads/main",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
    manifestHash: "manifest-promotion-retry",
    templateId: selection.templateId,
    templateVersionId: selection.templateVersionId,
  };
}

const failurePoints = [
  "identities-allocated",
  "policy-decision-record",
  "policy-recorded",
  "app-version-record",
  "app-version-created",
  "first-capability-grant",
  "second-capability-grant",
  "capabilities-prepared",
  "migrations-applied",
  "deployment-record",
  "deployment-recorded",
  "terminal-completed",
] as const;

type FailurePoint = typeof failurePoints[number];

describe("retry-safe App Version promotion", () => {
  it.each(failurePoints)(
    "resumes after %s without duplicating completed promotion effects",
    async (failurePoint) => {
      const fixture = await createPromotionFixture(failurePoint);

      await expect(executePromotion(fixture.input)).rejects.toThrow(
        `injected failure after ${failurePoint}`,
      );

      const interruptedAttempt = await fixture.durableRepository.getBuildAttempt(buildAttemptId);
      const stableIdentities = readPromotionIdentities(interruptedAttempt);
      expect(stableIdentities).toBeDefined();

      await expect(executePromotion(fixture.input)).resolves.toEqual({
        buildAttemptId,
        status: "succeeded",
      });
      await expect(executePromotion(fixture.input)).resolves.toEqual({
        buildAttemptId,
        status: "succeeded",
      });

      const completedAttempt = await fixture.durableRepository.getBuildAttempt(buildAttemptId);
      expect(readPromotionIdentities(completedAttempt)).toEqual(stableIdentities);
      expect(readPromotionStage(completedAttempt)).toBe("terminal-completed");
      await expect(fixture.durableRepository.countPolicyDecisionsForApp(appId)).resolves.toBe(1);
      await expect(fixture.durableRepository.countAppVersionsForApp(appId)).resolves.toBe(1);
      await expect(fixture.durableRepository.countDeploymentsForApp(appId)).resolves.toBe(1);
      expect(fixture.effects).toEqual({
        provisionD1: 1,
        provisionAi: 1,
        migrate: 1,
        deploy: 1,
        purge: 1,
        cleanup: 1,
      });
      await expect(fixture.durableRepository.listBuildProgressEvents(buildAttemptId))
        .resolves.toEqual([
          expect.objectContaining({
            id: `build_event_${buildAttemptId}_promoted`,
            status: "completed",
          }),
        ]);
    },
  );

  it("does not begin governed side effects when the policy audit write fails", async () => {
    const fixture = await createPromotionFixture();
    const repository: ControlPlaneRepository = {
      ...fixture.durableRepository,
      async savePolicyDecision() {
        throw new Error("policy audit unavailable");
      },
    };

    await expect(executePromotion({ ...fixture.input, repository })).rejects.toThrow(
      "policy audit unavailable",
    );
    expect(fixture.effects).toEqual({
      provisionD1: 0,
      provisionAi: 0,
      migrate: 0,
      deploy: 0,
      purge: 0,
      cleanup: 0,
    });
    await expect(fixture.durableRepository.countAppVersionsForApp(appId)).resolves.toBe(0);
    await expect(fixture.durableRepository.countDeploymentsForApp(appId)).resolves.toBe(0);
  });

  it("returns a prior terminal failure without retrying the failed deployment", async () => {
    const fixture = await createPromotionFixture();
    const failingDeployer: Deployer = {
      async deploy() {
        fixture.effects.deploy += 1;
        return { status: "failed", message: "runtime rejected upload", durationMs: 7 };
      },
    };
    const input = { ...fixture.input, deployerForTarget: async () => failingDeployer };

    await expect(executePromotion(input)).resolves.toEqual({
      buildAttemptId,
      status: "failed",
    });
    await expect(executePromotion(input)).resolves.toEqual({
      buildAttemptId,
      status: "failed",
    });

    expect(fixture.effects.deploy).toBe(1);
    expect(fixture.effects.cleanup).toBe(1);
    await expect(fixture.durableRepository.countDeploymentsForApp(appId)).resolves.toBe(1);
    await expect(fixture.durableRepository.getBuildAttempt(buildAttemptId)).resolves.toMatchObject({
      status: "failed",
      failureMessage: "deploy failed: runtime rejected upload",
      promotion: { lastCompletedStage: "terminal-completed" },
    });
  });

  it("cannot overwrite archival when capability provisioning races lifecycle state", async () => {
    const fixture = await createPromotionFixture();
    const repository: ControlPlaneRepository = {
      ...fixture.input.repository,
      async saveAppIfActive(record) {
        const current = await fixture.durableRepository.getApp(record.id);
        if (current === undefined) throw new Error("test app missing");
        await fixture.durableRepository.saveApp({
          ...current,
          status: "archived",
          archivedAt: now,
          capabilityGrants: current.capabilityGrants.map((grant) => ({
            ...grant,
            status: "paused",
          })),
        });
        return fixture.durableRepository.saveAppIfActive(record);
      },
    };

    await expect(executePromotion({ ...fixture.input, repository }))
      .rejects.toThrow("promotion app is archived");
    await expect(fixture.durableRepository.getApp(appId)).resolves.toMatchObject({
      status: "archived",
      capabilityGrants: [],
    });
    expect(fixture.effects.deploy).toBe(0);
  });
});

describe("deployer selection by template deploy target", () => {
  it("promotes a worker-app through the module-worker deploy target", async () => {
    const fixture = await createPromotionFixture(undefined, workerAppTemplateSelection);

    await expect(executePromotion(fixture.input)).resolves.toEqual({
      buildAttemptId,
      status: "succeeded",
    });

    expect(fixture.requestedDeployTargets).toEqual(["wfp-worker"]);
  });

  it("promotes a static-app through the assets-only deploy target", async () => {
    const fixture = await createPromotionFixture(undefined, staticAppTemplateSelection);

    await expect(executePromotion(fixture.input)).resolves.toEqual({
      buildAttemptId,
      status: "succeeded",
    });

    expect(fixture.requestedDeployTargets).toEqual(["wfp-assets"]);
  });
});

async function createPromotionFixture(
  failurePoint?: FailurePoint,
  templateSelection: TemplateSelection = workerAppTemplateSelection,
) {
  const durableRepository = createInMemoryControlPlaneRepository();
  const artifactIdentity = createArtifactIdentity(templateSelection);
  const effects = {
    provisionD1: 0,
    provisionAi: 0,
    migrate: 0,
    deploy: 0,
    purge: 0,
    cleanup: 0,
  };
  // Deploy targets promotion asked for, in order. The defect this guards against
  // is promotion never passing the app's target, so every request is recorded.
  const requestedDeployTargets: ArtifactDeployTarget[] = [];
  const app: App = {
    id: appId,
    tenantId: "tenant-promotion-retry",
    slug: "promotion-retry",
    name: "Promotion Retry",
    projectName: "promotion-retry-a1b2",
    templateId: templateSelection.templateId,
    templateVersionId: templateSelection.templateVersionId,
    platformHostname: "promotion-retry.apps.example.com",
    status: "active",
    capabilityGrants: [],
    createdAt: now,
    updatedAt: now,
  };
  const buildAttempt: BuildAttempt = {
    id: buildAttemptId,
    appId,
    tenantId: app.tenantId,
    sourceIdentity: {
      artifactsNamespace: artifactIdentity.artifactsNamespace,
      repositoryName: artifactIdentity.repositoryName,
      ref: artifactIdentity.ref,
      commitSha: artifactIdentity.commitSha,
      deployBranch: "main",
    },
    status: "running",
    buildSessionId,
    artifactIdentity,
    previewSandboxName: "promotion-retry-a1b2",
    createdAt: now,
    startedAt: now,
  };
  const buildSession: BuildSession = {
    id: buildSessionId,
    buildAttemptId,
    status: "open",
    expiresAt: "2026-07-28T13:00:00.000Z",
  };
  await durableRepository.saveApp(app);
  await durableRepository.saveBuildAttempt(buildAttempt);
  await durableRepository.saveBuildSession(buildSession);

  let injected = false;
  const failAfter = (point: FailurePoint): void => {
    if (!injected && failurePoint === point) {
      injected = true;
      throw new Error(`injected failure after ${point}`);
    }
  };
  const repository: ControlPlaneRepository = {
    ...durableRepository,
    async saveBuildAttempt(record) {
      await durableRepository.saveBuildAttempt(record);
      const stage = readPromotionStage(record);

      if (stage === "identities-allocated") {
        failAfter("identities-allocated");
      } else if (stage === "policy-recorded") {
        failAfter("policy-recorded");
      } else if (stage === "app-version-created") {
        failAfter("app-version-created");
      } else if (stage === "capabilities-prepared") {
        failAfter("capabilities-prepared");
      } else if (stage === "migrations-applied") {
        failAfter("migrations-applied");
      } else if (stage === "deployment-recorded") {
        failAfter("deployment-recorded");
      } else if (stage === "terminal-completed") {
        failAfter("terminal-completed");
      }
    },
    async savePolicyDecision(record) {
      await durableRepository.savePolicyDecision(record);
      failAfter("policy-decision-record");
    },
    async saveAppVersion(record) {
      await durableRepository.saveAppVersion(record);
      failAfter("app-version-record");
    },
    async saveApp(record) {
      await durableRepository.saveApp(record);

      if (record.capabilityGrants.length === 1) {
        failAfter("first-capability-grant");
      } else if (record.capabilityGrants.length === 2) {
        failAfter("second-capability-grant");
      }
    },
    async saveAppIfActive(record) {
      const saved = await durableRepository.saveAppIfActive(record);
      if (saved) {
        if (record.capabilityGrants.length === 1) {
          failAfter("first-capability-grant");
        } else if (record.capabilityGrants.length === 2) {
          failAfter("second-capability-grant");
        }
      }
      return saved;
    },
    async saveDeployment(record) {
      await durableRepository.saveDeployment(record);
      failAfter("deployment-record");
    },
  };
  const runner: BuildRunner = {
    async checkoutAndInstall() {
      throw new Error("promotion must not rebuild");
    },
    async build() {
      throw new Error("promotion must not rebuild");
    },
    async publishArtifact() {
      throw new Error("promotion must not rebuild");
    },
    async run() {
      throw new Error("promotion must not rebuild");
    },
    async servePreview() {
      throw new Error("promotion must not re-serve preview");
    },
    async readArtifactArchive() {
      throw new Error("promotion must not reread the artifact archive");
    },
    async cleanup() {
      effects.cleanup += 1;
    },
  };
  const deployer: Deployer = {
    async deploy() {
      effects.deploy += 1;
      return {
        status: "succeeded",
        url: "https://promotion-retry.apps.example.com/",
        scriptName: "promotion-retry-a1b2",
        durationMs: 12,
      };
    },
  };
  const deployerForTarget = async (
    deployTarget: ArtifactDeployTarget,
  ): Promise<Deployer> => {
    requestedDeployTargets.push(deployTarget);
    return deployer;
  };
  const appCapabilities = createAppCapabilities({
    databaseProvisioner: {
      async provision() {
        effects.provisionD1 += 1;
        return { databaseId: "database-promotion-retry" };
      },
    },
    aiCapabilityProvisioner: {
      async provision() {
        effects.provisionAi += 1;
        return { resourceRef: appId };
      },
    },
    migrationApplier: {
      async apply() {
        effects.migrate += 1;
      },
    },
  });
  const sessionObject = createSessionObject();
  const payload = {
    appId,
    tenantId: app.tenantId,
    actorId: "actor-promotion-retry",
    sourceIdentity: buildAttempt.sourceIdentity,
    buildAttemptId,
    buildSessionId,
    sessionExpiresAt: buildSession.expiresAt,
    now,
    workflowInstanceId: "workflow-promotion-retry",
  };

  return {
    durableRepository,
    effects,
    requestedDeployTargets,
    input: {
      repository,
      buildSession: sessionObject,
      runner,
      deployerForTarget,
      appCapabilities,
      appRouteCacheInvalidator: {
        async purgeAppRoute() {
          effects.purge += 1;
        },
      },
      payload,
      buildResult: {
        status: "preview-ready" as const,
        artifactIdentity,
        previewUrl: "https://promotion-retry.preview.example.com/",
        previewExpiresAt: buildSession.expiresAt,
      },
    },
  };
}

function readPromotionStage(buildAttempt: BuildAttempt | undefined): string | undefined {
  return readPromotion(buildAttempt)?.lastCompletedStage;
}

function readPromotionIdentities(buildAttempt: BuildAttempt | undefined) {
  const promotion = readPromotion(buildAttempt);

  if (promotion === undefined) {
    return undefined;
  }

  return {
    policyDecisionId: promotion.policyDecisionId,
    appVersionId: promotion.appVersionId,
    deploymentId: promotion.deploymentId,
  };
}

function readPromotion(buildAttempt: BuildAttempt | undefined): {
  policyDecisionId: string;
  appVersionId: string;
  deploymentId: string;
  lastCompletedStage: string;
} | undefined {
  return (buildAttempt as BuildAttempt & {
    promotion?: {
      policyDecisionId: string;
      appVersionId: string;
      deploymentId: string;
      lastCompletedStage: string;
    };
  } | undefined)?.promotion;
}

function createSessionObject(): BuildSessionObjectStub {
  const events = new Map<string, BuildProgressEvent>();

  return {
    async setBuildAttempt() {},
    async setSession() {},
    async appendEvents(buildEvents: BuildProgressEvent[]) {
      for (const event of buildEvents) {
        events.set(event.id, event);
      }
    },
    async getSnapshot() {
      return { buildAttempt: undefined, buildSession: undefined, buildEvents: [...events.values()] };
    },
  };
}
