import { createArtifactIdentity, createSourceIdentity } from "@gda/build-lifecycle";
import {
  type BuildAttempt,
  type BuildProgressEvent,
  type BuildSession,
  type ArtifactsRepoPushedEvent,
  type WfpDeployedConfig,
  approveBuildResponseSchema,
  archiveAppResponseSchema,
  createAppResponseSchema,
  findBuildAttemptBySourceResponseSchema,
  getAppDeploymentInstructionsResponseSchema,
  getCurrentBuildForAppResponseSchema,
  listAppsResponseSchema,
  listAppVersionsResponseSchema,
  prepareSourceRepositoryResponseSchema,
} from "@gda/contracts";
import {
  staticAppStarterTemplateId,
  staticAppStarterTemplateVersionId,
  workerAppStarterTemplateId,
  workerAppStarterTemplateVersionId,
} from "@gda/template-registry";
import { describe, expect, it } from "vitest";

import { createControlPlaneApp } from "../src/api/app.js";
import {
  APP_ROUTE_CACHE_CONTROL,
  createAppRouteCacheTag,
  resolveAppRoute,
  resolveAppRouteFetch,
} from "../src/apps/app-directory.js";
import {
  evaluateCiSourcePolicyStep,
  prepareCiBuildStep,
  runStoreArtifactBytesStep,
  runValidateArtifactContractStep,
} from "../src/builds/build-phase.js";
import { acceptDirectArtifactsPush } from "../src/builds/direct-artifacts-push.js";
import { executePromotion } from "../src/builds/promotion-phase.js";
import { finishFailedBuild } from "../src/builds/terminal-failure.js";
import type { ExecuteBuildInput, ExecuteBuildResult } from "../src/builds/types.js";
import { compose } from "../src/compose.js";
import {
  type ArtifactStore,
  createInMemoryArtifactStore,
} from "../src/platforms/artifact-store.js";
import { createStubReviewSandboxManager } from "../src/platforms/ci/review-sandbox-manager.js";
import type { Deployer, DeployerForTarget } from "../src/platforms/deploy/deployer.js";
import {
  type ControlPlaneRepository,
  createInMemoryControlPlaneRepository,
} from "../src/platforms/repository/repository.js";

// These tests run without WFP config, so every deploy target resolves to the
// same deployer. Which adapter a target selects is covered by
// deployer-selection.test.ts; these cases only need promotion to reach deploy.
function alwaysDeployWith(deployer: Deployer): DeployerForTarget {
  return async () => deployer;
}
import { createStubAppCapabilities } from "./support/app-capabilities.js";

type TestControlPlaneEnv = {
  ENABLE_DEV_IDENTITY: "true";
  CI_WORKFLOW: {
    get(instanceId: string): Promise<{
      sendEvent(event: unknown): Promise<void>;
      status(): Promise<{ status: string }>;
    }>;
  };
  ARCHIVE_APP_WORKFLOW: {
    created: string[];
    restarted: string[];
    create(options: { id: string; params: { appId: string } }): Promise<{ id: string }>;
    get(instanceId: string): Promise<{
      status(): Promise<{ status: string }>;
      restart(): Promise<void>;
    }>;
  };
  BUILD_SESSIONS: {
    getByName(name: string): TestBuildSessionObject;
  };
  ARTIFACTS?: {
    get(repositoryName: string): Promise<{
      remote: string;
      defaultBranch: string;
      createToken(
        scope: "read" | "write",
        ttlSeconds: number,
      ): Promise<{
        id: string;
        plaintext: string;
        scope: "read" | "write";
        expiresAt: string;
      }>;
    }>;
  };
  ARTIFACT_STORE: ArtifactStore;
  // Optional URL origins; unset by default so handlers exercise the `.local`
  // fallbacks. Individual tests set these to assert environment-correct URLs.
  APP_ROUTER_BASE_URL?: string;
  DASHBOARD_BASE_URL?: string;
};

const testEnvsByControlPlane = new WeakMap<
  ReturnType<typeof createControlPlaneApp>,
  TestControlPlaneEnv
>();
const testRepositoriesByControlPlane = new WeakMap<
  ReturnType<typeof createControlPlaneApp>,
  ControlPlaneRepository
>();

// These tests exercise the HTTP contract so backend swaps keep API behavior stable.
describe("control-plane API", () => {
  it("lists platform-owned templates", async () => {
    const controlPlane = createTestControlPlaneApp();

    const response = await postJson(controlPlane, "/operations/listTemplates", {});

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      templates: [
        {
          id: staticAppStarterTemplateId,
          name: "Static Site Starter",
        },
        {
          id: workerAppStarterTemplateId,
          kind: "worker-app",
          name: "Worker App Starter",
        },
      ],
      templateVersions: [
        {
          id: staticAppStarterTemplateVersionId,
          templateId: staticAppStarterTemplateId,
        },
        {
          id: workerAppStarterTemplateVersionId,
          templateId: workerAppStarterTemplateId,
        },
      ],
    });
  });

  it("creates an app without provisioning a source repository", async () => {
    const controlPlane = createTestControlPlaneApp();

    const response = await createTestApp(controlPlane);
    const body = createAppResponseSchema.parse(await response.json());

    expect(response.status).toBe(201);
    expect(body).toMatchObject({
      app: {
        id: body.app.id,
        tenantId: "tenant-1",
        slug: "demo-app",
        templateId: staticAppStarterTemplateId,
        templateVersionId: staticAppStarterTemplateVersionId,
      },
      policyDecision: {
        tenantId: "tenant-1",
        actorId: "actor-1",
        operation: "createApp",
        decision: "allow",
        reasons: ["policy checks passed"],
      },
    });
    // New apps no longer store projectName or platformHostname (slug is the
    // canonical naming identity; hostname is derived from slug + config).
    expect(body.app.projectName).toBeUndefined();
    expect(body.app.platformHostname).toBeUndefined();
    expect(body.app.sourceRepository).toBeUndefined();
    expect(body.sourceRepository).toBeUndefined();
    expect(body.credential).toBeUndefined();
  });

  it("rejects duplicate app slugs", async () => {
    const controlPlane = createTestControlPlaneApp();

    await createTestApp(controlPlane);
    const response = await postJson(controlPlane, "/operations/createApp", {
      name: "Duplicate Demo App",
      slug: "demo-app",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: { message: "app slug is already in use" },
    });
  });

  it("archives an app and starts deterministic cleanup after recording policy", async () => {
    const controlPlane = createTestControlPlaneApp();
    const created = createAppResponseSchema.parse(await (await createTestApp(controlPlane)).json());

    const response = await postJson(controlPlane, "/operations/archiveApp", {
      appId: created.app.id,
    });
    const body = archiveAppResponseSchema.parse(await response.json());
    const testEnv = readTestEnv(controlPlane);

    expect(response.status).toBe(202);
    expect(body.app).toMatchObject({
      id: created.app.id,
      status: "archived",
      capabilityGrants: [],
      archiveCleanup: {
        status: "pending",
        workflowInstanceId: `archive-app-${created.app.id}`,
      },
    });
    expect(body.policyDecision).toMatchObject({
      operation: "archive_app",
      decision: "allow",
    });
    expect(testEnv.ARCHIVE_APP_WORKFLOW.created).toEqual([`archive-app-${created.app.id}`]);
  });

  it("resolves app slugs to stable WFP script names for the app router", async () => {
    const controlPlane = createTestControlPlaneApp();
    const prepared = await createPreparedTestApp(controlPlane);

    const result = await resolveAppRoute({
      repository: readTestRepository(controlPlane),
      slug: "demo-app",
    });

    expect(result.status).toBe("found");
    if (result.status === "found") {
      expect(result.resolution).toEqual({
        slug: "demo-app",
        scriptName: prepared.app.slug,
      });
    }
  });

  it("serves cacheable fetch route resolutions for the app router", async () => {
    const controlPlane = createTestControlPlaneApp();
    const prepared = await createPreparedTestApp(controlPlane);

    const response = await resolveAppRouteFetch({
      repository: readTestRepository(controlPlane),
      request: new Request("https://app-directory.internal/route/demo-app"),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe(APP_ROUTE_CACHE_CONTROL);
    expect(response.headers.get("Cache-Tag")).toBe(createAppRouteCacheTag("demo-app"));
    await expect(response.json()).resolves.toEqual({
      slug: "demo-app",
      scriptName: prepared.app.slug,
    });
  });

  it("returns no router resolution for unknown or invalid app slugs", async () => {
    const controlPlane = createTestControlPlaneApp();

    await expect(
      resolveAppRoute({
        repository: readTestRepository(controlPlane),
        slug: "missing-app",
      }),
    ).resolves.toEqual({ status: "not-found", reason: "app-not-found" });
    await expect(
      resolveAppRoute({
        repository: readTestRepository(controlPlane),
        slug: "Invalid_App",
      }),
    ).resolves.toEqual({ status: "not-found", reason: "app-not-found" });

    const fetchResponse = await resolveAppRouteFetch({
      repository: readTestRepository(controlPlane),
      request: new Request("https://app-directory.internal/route/missing-app"),
    });

    expect(fetchResponse.status).toBe(404);
    expect(fetchResponse.headers.get("Cache-Control")).toBe("no-store");
  });

  it("lists apps for the caller's tenant only", async () => {
    const controlPlane = createTestControlPlaneApp();

    // Tenant-1 creates two apps.
    await createTestApp(controlPlane);
    await postJson(controlPlane, "/operations/createApp", {
      name: "Second App",
      slug: "second-app",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
    });

    // Tenant-2 creates one app — must not appear in tenant-1's list.
    await postJson(
      controlPlane,
      "/operations/createApp",
      {
        name: "Other Tenant App",
        slug: "other-tenant-app",
        templateId: staticAppStarterTemplateId,
        templateVersionId: staticAppStarterTemplateVersionId,
      },
      { tenantId: "tenant-2", actorId: "actor-2" },
    );

    const response = await postJson(controlPlane, "/operations/listApps", {});
    const body = listAppsResponseSchema.parse(await response.json());

    expect(response.status).toBe(200);
    expect(body.apps).toHaveLength(2);
    expect(body.apps.every((app) => app.tenantId === "tenant-1")).toBe(true);
    expect(body.apps.map((app) => app.slug).sort()).toEqual(["demo-app", "second-app"]);
  });

  it("returns deployment instructions that request lazy repository preparation", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createResponse = await createTestApp(controlPlane);
    const createBody = createAppResponseSchema.parse(await createResponse.json());

    const response = await postJson(controlPlane, "/operations/getAppDeploymentInstructions", {
      appId: createBody.app.id,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      app: {
        id: createBody.app.id,
      },
      needsSourceRepositoryPreparation: true,
      // Computed URLs the caller should report (here from the dev fallbacks).
      productionUrl: "https://demo-app.apps.gda.local/",
      dashboardUrl: `https://dashboard.gda.local/apps/${createBody.app.id}`,
    });
  });

  it("reports environment-correct production and dashboard URLs from configured origins", async () => {
    const controlPlane = createTestControlPlaneApp();
    // Configure live-like origins so the computed URLs must reflect them rather
    // than a hardcoded `.local` placeholder (the original deploy-URL bug).
    const testEnv = readTestEnv(controlPlane);
    testEnv.APP_ROUTER_BASE_URL = "https://apps.example.com";
    testEnv.DASHBOARD_BASE_URL = "https://dashboard.example.com";

    const createResponse = await createTestApp(controlPlane);
    const createBody = createAppResponseSchema.parse(await createResponse.json());

    const response = await postJson(controlPlane, "/operations/getAppDeploymentInstructions", {
      appId: createBody.app.id,
    });

    expect(response.status).toBe(200);
    const body = getAppDeploymentInstructionsResponseSchema.parse(await response.json());
    expect(body.productionUrl).toBe("https://demo-app.apps.example.com/");
    expect(body.dashboardUrl).toBe(`https://dashboard.example.com/apps/${createBody.app.id}`);
    // New apps no longer store platformHostname; the read path derives the
    // hostname from slug + router config.
    expect(body.app.platformHostname).toBeUndefined();
  });

  it("prepares a source repository behind policy", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createResponse = await createTestApp(controlPlane);
    const createBody = createAppResponseSchema.parse(await createResponse.json());

    const response = await prepareTestSourceRepository(controlPlane, createBody.app.id);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      app: {
        id: createBody.app.id,
        sourceRepository: {
          artifactsNamespace: "gda",
          repositoryName: createBody.app.slug,
          deployBranch: "main",
          gitRemoteUrl: `https://artifacts.local/gda/${createBody.app.slug}.git`,
        },
      },
      sourceRepository: {
        repositoryName: createBody.app.slug,
      },
      credential: {
        username: `gda-${createBody.app.id}`,
        scopes: ["clone", "pull", "push"],
      },
    });
  });

  it("mints a source repository credential without preparing the repo again", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createResponse = await createTestApp(controlPlane);
    const createBody = createAppResponseSchema.parse(await createResponse.json());

    const prepareResponse = await prepareTestSourceRepository(controlPlane, createBody.app.id);
    expect(prepareResponse.status).toBe(200);

    const response = await postJson(controlPlane, "/operations/mintSourceRepositoryCredential", {
      appId: createBody.app.id,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      sourceRepository: {
        artifactsNamespace: "gda",
        repositoryName: createBody.app.slug,
        deployBranch: "main",
        // Mint returns the sourceRepository persisted during prepare (which uses
        // the local placeholder since prepareTestSourceRepository strips the
        // ARTIFACTS binding); the Artifacts binding is only used for the token.
        gitRemoteUrl: `https://artifacts.local/gda/${createBody.app.slug}.git`,
      },
      credential: {
        username: "x",
        scopes: ["clone", "pull", "push"],
      },
    });
  });

  it("refuses to mint a source credential before repository preparation", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createResponse = await createTestApp(controlPlane);
    const createBody = createAppResponseSchema.parse(await createResponse.json());

    const response = await postJson(controlPlane, "/operations/mintSourceRepositoryCredential", {
      appId: createBody.app.id,
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "app source repository was not prepared" },
    });
  });

  it("returns no build attempt while the pushed commit has not been consumed", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createBody = await createPreparedTestApp(controlPlane);

    const response = await postJson(controlPlane, "/operations/findBuildAttemptBySource", {
      appId: createBody.app.id,
      deployBranch: "main",
      commitSha: "1111111111111111111111111111111111111111",
    });
    const body = findBuildAttemptBySourceResponseSchema.parse(await response.json());

    expect(response.status).toBe(200);
    expect(body).toEqual({ buildEvents: [] });
  });

  it("finds the current build for an app by app id, returning the newest attempt", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createBody = await createPreparedTestApp(controlPlane);
    const repository = readTestRepository(controlPlane);
    const sourceRepository = createBody.app.sourceRepository;

    if (sourceRepository === undefined) {
      throw new Error("prepared app should have a source repository");
    }

    const baseSourceIdentity = {
      artifactsNamespace: sourceRepository.artifactsNamespace,
      repositoryName: sourceRepository.repositoryName ?? createBody.app.slug,
      ref: "refs/heads/main",
      deployBranch: sourceRepository.deployBranch,
    };

    // An older build still stuck in `running`. This must NOT win over the newer
    // attempt below; otherwise the dashboard refresh appears to revert to a
    // previous build instead of showing the latest one.
    await repository.saveBuildAttempt({
      id: "build_attempt_old",
      appId: createBody.app.id,
      tenantId: createBody.app.tenantId,
      sourceIdentity: { ...baseSourceIdentity, commitSha: "1".repeat(40) },
      status: "running",
      createdAt: "2026-06-11T20:00:00.000Z",
    });

    // The newest attempt: even though it already succeeded, it is the latest by
    // `createdAt`, so it is the build the dashboard should show.
    await repository.saveBuildAttempt({
      id: "build_attempt_current",
      appId: createBody.app.id,
      tenantId: createBody.app.tenantId,
      sourceIdentity: { ...baseSourceIdentity, commitSha: "2".repeat(40) },
      status: "succeeded",
      buildSessionId: "build_session_current",
      createdAt: "2026-06-11T21:00:00.000Z",
      startedAt: "2026-06-11T21:00:01.000Z",
      finishedAt: "2026-06-11T21:05:00.000Z",
    });
    await repository.saveBuildSession({
      id: "build_session_current",
      buildAttemptId: "build_attempt_current",
      status: "closed",
      expiresAt: "2026-06-11T21:15:00.000Z",
    });
    await repository.saveBuildProgressEvents([
      {
        id: "build_event_current_0",
        buildAttemptId: "build_attempt_current",
        sequence: 0,
        stage: "run-build",
        status: "completed",
        message: "build completed",
        createdAt: "2026-06-11T21:00:02.000Z",
      },
    ]);

    const response = await postJson(controlPlane, "/operations/getCurrentBuildForApp", {
      appId: createBody.app.id,
    });
    const body = getCurrentBuildForAppResponseSchema.parse(await response.json());

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      buildAttempt: { id: "build_attempt_current", status: "succeeded" },
      buildSession: { id: "build_session_current", status: "closed" },
      buildEvents: [{ stage: "run-build", status: "completed" }],
    });
  });

  it("returns no current build for an app that has never been built", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createBody = await createPreparedTestApp(controlPlane);

    const response = await postJson(controlPlane, "/operations/getCurrentBuildForApp", {
      appId: createBody.app.id,
    });
    const body = getCurrentBuildForAppResponseSchema.parse(await response.json());

    expect(response.status).toBe(200);
    expect(body).toEqual({ buildEvents: [] });
  });

  it("accepts a direct Artifacts pushed event without changedPaths", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createBody = await createPreparedTestApp(controlPlane);
    const testEnv = readTestEnv(controlPlane);
    const repository = readTestRepository(controlPlane);

    if (createBody.sourceRepository === undefined) {
      throw new Error("prepared test app is missing its source repository");
    }

    const event: ArtifactsRepoPushedEvent = {
      type: "cf.artifacts.repo.pushed",
      source: {
        type: "artifacts.repo",
        namespace: createBody.sourceRepository.artifactsNamespace,
        repoName: createBody.sourceRepository.repositoryName ?? createBody.app.slug,
      },
      payload: {
        ref: "refs/heads/main",
        before: "1111111111111111111111111111111111111111",
        after: "2222222222222222222222222222222222222222",
        commits: [],
      },
      metadata: { eventId: "event-real-pushed" },
    };

    await acceptDirectArtifactsPush({
      repository,
      services: (await compose(testEnv))!,
      event,
      nativeWorkflowInstanceId: "native-direct-artifacts-push",
    });

    const buildLookupResponse = await postJson(
      controlPlane,
      "/operations/findBuildAttemptBySource",
      {
        appId: createBody.app.id,
        deployBranch: "main",
        commitSha: "2222222222222222222222222222222222222222",
      },
    );
    const buildLookupBody = findBuildAttemptBySourceResponseSchema.parse(
      await buildLookupResponse.json(),
    );

    expect(buildLookupResponse.status).toBe(200);
    expect(buildLookupBody.buildAttempt).toMatchObject({
      appId: createBody.app.id,
      tenantId: "tenant-1",
      workflowInstanceId: "native-direct-artifacts-push",
    });
  });

  it("approves a preview-window build without an exposed preview URL", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createBody = await createPreparedTestApp(controlPlane);
    const repository = readTestRepository(controlPlane);
    const now = "2026-06-11T20:00:00.000Z";
    const sourceRepository = createBody.app.sourceRepository;

    if (sourceRepository === undefined) {
      throw new Error("prepared app should have a source repository");
    }

    await repository.saveBuildAttempt({
      id: "build_attempt_no_preview_url",
      appId: createBody.app.id,
      tenantId: createBody.app.tenantId,
      sourceIdentity: {
        artifactsNamespace: sourceRepository.artifactsNamespace,
        repositoryName: sourceRepository.repositoryName ?? createBody.app.slug,
        ref: "refs/heads/main",
        commitSha: "5555555555555555555555555555555555555555",
        deployBranch: sourceRepository.deployBranch,
      },
      status: "running",
      workflowInstanceId: "canonical-build-no-preview-url",
      buildSessionId: "build_session_no_preview_url",
      // Durable preview-ready: identity + window; previewUrl intentionally omitted.
      artifactIdentity: {
        artifactsNamespace: sourceRepository.artifactsNamespace,
        repositoryName: sourceRepository.repositoryName ?? createBody.app.slug,
        ref: "refs/heads/main",
        commitSha: "5555555555555555555555555555555555555555",
        manifestHash: "manifest-no-preview-url",
        templateId: createBody.app.templateId,
        templateVersionId: createBody.app.templateVersionId,
      },
      previewExpiresAt: "2026-06-12T20:00:00.000Z",
      createdAt: now,
      startedAt: now,
    });

    const response = await postJson(controlPlane, "/operations/approveBuild", {
      buildAttemptId: "build_attempt_no_preview_url",
    });
    const body = approveBuildResponseSchema.parse(await response.json());

    expect(response.status).toBe(200);
    expect(body).toEqual({
      status: "approved",
      buildAttemptId: "build_attempt_no_preview_url",
    });
  });

  it("denies repository preparation across tenant boundaries", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createResponse = await createTestApp(controlPlane);
    const createBody = createAppResponseSchema.parse(await createResponse.json());

    const response = await postJson(
      controlPlane,
      "/operations/prepareSourceRepository",
      { appId: createBody.app.id },
      { tenantId: "tenant-2", actorId: "actor-2" },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        message: "policy denied prepareSourceRepository",
        policyDecision: {
          tenantId: "tenant-2",
          actorId: "actor-2",
          appId: createBody.app.id,
          operation: "prepareSourceRepository",
          decision: "deny",
          reasons: ["app does not belong to tenant"],
        },
      },
    });
  });
});

// These tests pin the identity trust boundary: governed routes require auth, and
// when Cloudflare Access is configured a verified token is mandatory.
describe("control-plane identity boundary", () => {
  it("fails closed when neither Access nor development identity is configured", async () => {
    // No repository resolver needed: identity configuration rejects first.
    const controlPlane = createControlPlaneApp();

    const response = await controlPlane.request(
      "/operations/listTemplates",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
      {},
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "control-plane identity is not configured" },
    });
  });

  it("fails closed when Access configuration is incomplete", async () => {
    const controlPlane = createControlPlaneApp();

    const response = await controlPlane.request(
      "/operations/listTemplates",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
      {
        ENABLE_DEV_IDENTITY: "true",
        TEAM_DOMAIN: "https://example.cloudflareaccess.com",
        POLICY_AUD: "",
      },
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "Cloudflare Access configuration is incomplete" },
    });
  });

  it("rejects governed operations with no Access token when Access is configured", async () => {
    // No repository resolver needed: auth rejects before the repository middleware runs.
    const controlPlane = createControlPlaneApp();
    // Presence of Access config switches the resolver into verification mode.
    const env = {
      TEAM_DOMAIN: "https://example.cloudflareaccess.com",
      POLICY_AUD: "test-aud",
    };

    const response = await controlPlane.request(
      "/operations/listTemplates",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
      env,
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "missing Cloudflare Access token" },
    });
  });

  it("derives a fixed prototype identity in dev mode when no headers are sent", async () => {
    const controlPlane = createTestControlPlaneApp();

    // No x-gda-* headers: the dev resolver falls back to the default identity.
    const response = await controlPlane.request(
      "/operations/createApp",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Default Identity App",
          slug: "default-identity-app",
          templateId: staticAppStarterTemplateId,
          templateVersionId: staticAppStarterTemplateVersionId,
        }),
      },
      testEnvsByControlPlane.get(controlPlane),
    );
    const body = createAppResponseSchema.parse(await response.json());

    expect(response.status).toBe(201);
    expect(body.app.tenantId).toBe("tenant-prototype");
    expect(body.policyDecision).toMatchObject({
      tenantId: "tenant-prototype",
      actorId: "actor-prototype",
    });
  });
});

function createTestControlPlaneApp(): ReturnType<typeof createControlPlaneApp> {
  const repository = createInMemoryControlPlaneRepository();
  // The resolver returns the same in-memory repository for every request, so the
  // handler and the simulated Workflow (run inside the env's create()) share it.
  const controlPlane = createControlPlaneApp(() => repository);

  testEnvsByControlPlane.set(controlPlane, createTestControlPlaneEnv());
  testRepositoriesByControlPlane.set(controlPlane, repository);
  return controlPlane;
}

// Config-tab read: returns the platform-synthesized wrangler config persisted on
// the latest deployment. Tests tenant isolation, empty state, and config present.
describe("getAppConfig", () => {
  it("returns 404 when the app is missing or owned by another tenant", async () => {
    const controlPlane = createTestControlPlaneApp();

    const missing = await postJson(controlPlane, "/operations/getAppConfig", {
      appId: "app_missing",
    });
    expect(missing.status).toBe(404);

    const created = await createPreparedTestApp(controlPlane);
    const otherTenant = await postJson(
      controlPlane,
      "/operations/getAppConfig",
      { appId: created.app.id },
      { tenantId: "tenant-other", actorId: "actor-other" },
    );
    expect(otherTenant.status).toBe(404);
  });

  it("returns empty config when no deployment exists", async () => {
    const controlPlane = createTestControlPlaneApp();
    const created = await createPreparedTestApp(controlPlane);

    const response = await postJson(controlPlane, "/operations/getAppConfig", {
      appId: created.app.id,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({});
  });

  it("returns the persisted config when a deployment with wfpDeployedConfig exists", async () => {
    const controlPlane = createTestControlPlaneApp();
    const repository = readTestRepository(controlPlane);
    const created = await createPreparedTestApp(controlPlane);

    // Persist a deployment with a platform-synthesized config directly, mirroring
    // what the promotion phase would save after a real WFP worker deploy.
    const config: WfpDeployedConfig = {
      main_module: "_worker.js",
      compatibility_date: "2026-06-15",
      observability: { enabled: true },
      assets: { config: { not_found_handling: "single-page-application" } },
      bindings: [
        { type: "assets", name: "ASSETS" },
        { type: "d1", name: "DB", id: "db-uuid-123" },
        {
          type: "service",
          name: "AI",
          service: "gda-ai-gatekeeper",
          entrypoint: "AiGatekeeperEntrypoint",
          props: { appId: created.app.id },
        },
      ],
      tags: ["tenant:tenant-1", `app_id:${created.app.id}`, "app_name:test-app-1234abcd"],
    };

    await repository.saveDeployment({
      id: "deployment-1",
      appId: created.app.id,
      tenantId: "tenant-1",
      appVersionId: "version-1",
      actorId: "actor-1",
      status: "active",
      target: "production",
      policyDecisionId: "policy-1",
      url: "https://test-app.gda.local/",
      durationMs: 1000,
      wfpDeployedConfig: config,
      createdAt: "2026-07-28T00:00:00.000Z",
      completedAt: "2026-07-28T00:00:01.000Z",
    });

    const response = await postJson(controlPlane, "/operations/getAppConfig", {
      appId: created.app.id,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { config?: WfpDeployedConfig };
    expect(body.config).toEqual(config);
  });

  it("returns empty config when the deployment has no wfpDeployedConfig (stub deployer)", async () => {
    const controlPlane = createTestControlPlaneApp();
    const repository = readTestRepository(controlPlane);
    const created = await createPreparedTestApp(controlPlane);

    // Persist a deployment without wfpDeployedConfig, as the stub deployer would.
    await repository.saveDeployment({
      id: "deployment-stub",
      appId: created.app.id,
      tenantId: "tenant-1",
      appVersionId: "version-1",
      actorId: "actor-1",
      status: "active",
      target: "production",
      policyDecisionId: "policy-1",
      url: "https://test-app.gda.local/",
      durationMs: 0,
      createdAt: "2026-07-28T00:00:00.000Z",
      completedAt: "2026-07-28T00:00:01.000Z",
    });

    const response = await postJson(controlPlane, "/operations/getAppConfig", {
      appId: created.app.id,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({});
  });
});

// Diff-tab read: retained AppVersions newest-first, with optional path summaries
// from the producing build's source-change-summary event.
describe("listAppVersions", () => {
  it("returns 404 when the app is missing or owned by another tenant", async () => {
    const controlPlane = createTestControlPlaneApp();

    const missing = await postJson(controlPlane, "/operations/listAppVersions", {
      appId: "app_missing",
    });
    expect(missing.status).toBe(404);

    const created = await createPreparedTestApp(controlPlane);
    const otherTenant = await postJson(
      controlPlane,
      "/operations/listAppVersions",
      { appId: created.app.id },
      { tenantId: "tenant-other", actorId: "actor-other" },
    );
    expect(otherTenant.status).toBe(404);
  });

  it("lists versions newest-first with active deployment marker and path summary", async () => {
    const controlPlane = createTestControlPlaneApp();
    const repository = readTestRepository(controlPlane);
    const prepared = await createPreparedTestApp(controlPlane);
    const appId = prepared.app.id;
    const sourceRepository = prepared.app.sourceRepository!;

    const olderSource = createSourceIdentity({
      sourceRepository,
      pushedRef: "refs/heads/main",
      commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    const newerSource = createSourceIdentity({
      sourceRepository,
      pushedRef: "refs/heads/main",
      commitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    const olderArtifact = createArtifactIdentity({
      sourceIdentity: olderSource,
      manifestHash: "manifest-older",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
    });
    const newerArtifact = createArtifactIdentity({
      sourceIdentity: newerSource,
      manifestHash: "manifest-newer",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
    });

    await repository.saveAppVersion({
      id: "version_older",
      appId,
      tenantId: "tenant-1",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
      buildAttemptId: "build_older",
      sourceIdentity: olderSource,
      artifactIdentity: olderArtifact,
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    await repository.saveAppVersion({
      id: "version_newer",
      appId,
      tenantId: "tenant-1",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
      buildAttemptId: "build_newer",
      sourceIdentity: newerSource,
      artifactIdentity: newerArtifact,
      createdAt: "2026-06-02T00:00:00.000Z",
    });
    await repository.saveBuildProgressEvents([
      {
        id: "event_summary_newer",
        buildAttemptId: "build_newer",
        sequence: 1,
        stage: "source-change-summary",
        status: "completed",
        message: "2 files changed",
        sourceSummary: {
          kind: "artifacts-checkout",
          filesChanged: 2,
          changedFiles: ["app/page.tsx", "README.md"],
        },
        createdAt: "2026-06-02T00:00:00.000Z",
      },
    ]);
    await repository.saveDeployment({
      id: "deployment_active",
      appId,
      tenantId: "tenant-1",
      appVersionId: "version_newer",
      actorId: "actor-1",
      status: "active",
      target: "production",
      policyDecisionId: "policy_deploy",
      createdAt: "2026-06-02T00:01:00.000Z",
    });

    const response = await postJson(controlPlane, "/operations/listAppVersions", {
      appId,
    });
    expect(response.status).toBe(200);
    const body = listAppVersionsResponseSchema.parse(await response.json());

    expect(body.activeAppVersionId).toBe("version_newer");
    expect(body.versions.map((item) => item.appVersion.id)).toEqual([
      "version_newer",
      "version_older",
    ]);
    expect(body.versions[0]?.sourceSummary).toEqual({
      kind: "artifacts-checkout",
      filesChanged: 2,
      changedFiles: ["app/page.tsx", "README.md"],
    });
    expect(body.versions[1]?.sourceSummary).toBeUndefined();
  });
});

// Diff-tab content read via Artifacts binding (readCommit/readTree/readBlob).
describe("diffAppSource", () => {
  it("returns 404 when the app or version is not owned by the caller", async () => {
    const controlPlane = createTestControlPlaneApp();
    const prepared = await createPreparedTestApp(controlPlane);

    const missingApp = await postJson(controlPlane, "/operations/diffAppSource", {
      appId: "app_missing",
      baseAppVersionId: "version_a",
      headAppVersionId: "version_b",
    });
    expect(missingApp.status).toBe(404);

    const missingVersions = await postJson(controlPlane, "/operations/diffAppSource", {
      appId: prepared.app.id,
      baseAppVersionId: "version_missing_a",
      headAppVersionId: "version_missing_b",
    });
    expect(missingVersions.status).toBe(404);
  });

  it("returns an empty file list when base and head share the same commit", async () => {
    const controlPlane = createTestControlPlaneApp();
    const repository = readTestRepository(controlPlane);
    const prepared = await createPreparedTestApp(controlPlane);
    const appId = prepared.app.id;
    const sourceRepository = prepared.app.sourceRepository!;

    const sourceIdentity = createSourceIdentity({
      sourceRepository,
      pushedRef: "refs/heads/main",
      commitSha: "cccccccccccccccccccccccccccccccccccccccc",
    });
    const artifactIdentity = createArtifactIdentity({
      sourceIdentity,
      manifestHash: "manifest-same",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
    });

    await repository.saveAppVersion({
      id: "version_same_a",
      appId,
      tenantId: "tenant-1",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
      buildAttemptId: "build_same_a",
      sourceIdentity,
      artifactIdentity,
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    await repository.saveAppVersion({
      id: "version_same_b",
      appId,
      tenantId: "tenant-1",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
      buildAttemptId: "build_same_b",
      sourceIdentity,
      artifactIdentity,
      createdAt: "2026-06-02T00:00:00.000Z",
    });

    const response = await postJson(controlPlane, "/operations/diffAppSource", {
      appId,
      baseAppVersionId: "version_same_a",
      headAppVersionId: "version_same_b",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      filesChanged: 0,
      files: [],
      base: { appVersionId: "version_same_a" },
      head: { appVersionId: "version_same_b" },
    });
  });

  it("returns file content pairs from Artifacts binding content reads", async () => {
    const controlPlane = createTestControlPlaneApp();
    const testEnv = readTestEnv(controlPlane);
    const repository = readTestRepository(controlPlane);
    const prepared = await createPreparedTestApp(controlPlane);
    const appId = prepared.app.id;
    const sourceRepository = prepared.app.sourceRepository!;
    const repositoryName = sourceRepository.repositoryName;

    // In-memory git object store for the content methods on the ARTIFACTS double.
    const blobs = new Map<string, string>([
      ["blob_readme_old", "# old\n"],
      ["blob_readme_new", "# new\n"],
      ["blob_added", "added\n"],
    ]);
    const trees = new Map<
      string,
      Array<{ name: string; mode: string; hash: string; type: string }>
    >([
      ["tree_base", [{ name: "README.md", mode: "100644", hash: "blob_readme_old", type: "blob" }]],
      [
        "tree_head",
        [
          { name: "README.md", mode: "100644", hash: "blob_readme_new", type: "blob" },
          { name: "src", mode: "040000", hash: "tree_src_head", type: "tree" },
        ],
      ],
      ["tree_src_head", [{ name: "added.ts", mode: "100644", hash: "blob_added", type: "blob" }]],
    ]);
    const commits = new Map<string, { hash: string; treeHash: string }>([
      [
        "dddddddddddddddddddddddddddddddddddddddd",
        {
          hash: "dddddddddddddddddddddddddddddddddddddddd",
          treeHash: "tree_base",
        },
      ],
      [
        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        {
          hash: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          treeHash: "tree_head",
        },
      ],
    ]);

    testEnv.ARTIFACTS!.get = async (name: string) => {
      expect(name).toBe(repositoryName);
      return {
        remote: `https://artifacts.example/gda/${name}.git`,
        defaultBranch: "main",
        async createToken() {
          return {
            id: "unused-token-id",
            plaintext: "unused-for-content-diff",
            scope: "read" as const,
            expiresAt: "2026-07-29T00:15:00.000Z",
          };
        },
        async readCommit(hash: string) {
          const commit = commits.get(hash);
          if (commit === undefined) {
            throw new Error(`commit not found: ${hash}`);
          }
          return commit;
        },
        async readTree(hash: string) {
          const tree = trees.get(hash);
          if (tree === undefined) {
            throw new Error(`tree not found: ${hash}`);
          }
          return tree;
        },
        async readBlob(hash: string) {
          const text = blobs.get(hash);
          if (text === undefined) {
            throw new Error(`blob not found: ${hash}`);
          }
          return new TextEncoder().encode(text);
        },
      };
    };

    const olderSource = createSourceIdentity({
      sourceRepository,
      pushedRef: "refs/heads/main",
      commitSha: "dddddddddddddddddddddddddddddddddddddddd",
    });
    const newerSource = createSourceIdentity({
      sourceRepository,
      pushedRef: "refs/heads/main",
      commitSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    });
    const olderArtifact = createArtifactIdentity({
      sourceIdentity: olderSource,
      manifestHash: "manifest-d",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
    });
    const newerArtifact = createArtifactIdentity({
      sourceIdentity: newerSource,
      manifestHash: "manifest-e",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
    });

    await repository.saveAppVersion({
      id: "version_d",
      appId,
      tenantId: "tenant-1",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
      buildAttemptId: "build_d",
      sourceIdentity: olderSource,
      artifactIdentity: olderArtifact,
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    await repository.saveAppVersion({
      id: "version_e",
      appId,
      tenantId: "tenant-1",
      templateId: staticAppStarterTemplateId,
      templateVersionId: staticAppStarterTemplateVersionId,
      buildAttemptId: "build_e",
      sourceIdentity: newerSource,
      artifactIdentity: newerArtifact,
      createdAt: "2026-06-02T00:00:00.000Z",
    });

    const response = await postJson(controlPlane, "/operations/diffAppSource", {
      appId,
      baseAppVersionId: "version_d",
      headAppVersionId: "version_e",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      filesChanged: number;
      files: Array<{ path: string; status: string; before?: string; after?: string }>;
    };
    expect(body.filesChanged).toBe(2);
    expect(body.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "README.md",
          status: "modified",
          before: "# old\n",
          after: "# new\n",
        }),
        expect.objectContaining({
          path: "src/added.ts",
          status: "added",
          after: "added\n",
        }),
      ]),
    );
  });
});

async function createTestApp(
  controlPlane: ReturnType<typeof createControlPlaneApp>,
): Promise<Response> {
  return postJson(controlPlane, "/operations/createApp", {
    name: "Demo App",
    slug: "demo-app",
    templateId: staticAppStarterTemplateId,
    templateVersionId: staticAppStarterTemplateVersionId,
  });
}

async function createPreparedTestApp(
  controlPlane: ReturnType<typeof createControlPlaneApp>,
): Promise<ReturnType<typeof createAppResponseSchema.parse>> {
  const createResponse = await createTestApp(controlPlane);
  const createBody = createAppResponseSchema.parse(await createResponse.json());

  const prepareResponse = await prepareTestSourceRepository(controlPlane, createBody.app.id);
  const prepareBody = prepareSourceRepositoryResponseSchema.parse(await prepareResponse.json());

  expect(prepareResponse.status).toBe(200);

  return {
    ...createBody,
    app: prepareBody.app,
    sourceRepository: prepareBody.sourceRepository,
    credential: prepareBody.credential,
  };
}

// Creates + prepares a worker-app app, mirroring
// createPreparedTestApp but selecting the worker-app template so tests can
// exercise the worker-app deploy seam (D1 provisioning + binding).
async function createPreparedWorkerApp(
  controlPlane: ReturnType<typeof createControlPlaneApp>,
): Promise<ReturnType<typeof createAppResponseSchema.parse>> {
  const createResponse = await postJson(controlPlane, "/operations/createApp", {
    name: "Catalog App",
    slug: "catalog-demo",
    templateId: workerAppStarterTemplateId,
    templateVersionId: workerAppStarterTemplateVersionId,
  });
  const createBody = createAppResponseSchema.parse(await createResponse.json());

  const prepareResponse = await prepareTestSourceRepository(controlPlane, createBody.app.id);
  const prepareBody = prepareSourceRepositoryResponseSchema.parse(await prepareResponse.json());

  expect(prepareResponse.status).toBe(200);

  return {
    ...createBody,
    app: prepareBody.app,
    sourceRepository: prepareBody.sourceRepository,
    credential: prepareBody.credential,
  };
}

// Dev-mode identity headers stand in for the Cloudflare Access token in tests.
type TestIdentity = { tenantId: string; actorId: string };
const defaultTestIdentity: TestIdentity = { tenantId: "tenant-1", actorId: "actor-1" };

async function postJson(
  controlPlane: ReturnType<typeof createControlPlaneApp>,
  path: string,
  body: unknown,
  identity: TestIdentity = defaultTestIdentity,
  headers: Record<string, string> = {},
): Promise<Response> {
  return controlPlane.request(
    path,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gda-tenant-id": identity.tenantId,
        "x-gda-actor-id": identity.actorId,
        ...headers,
      },
      body: JSON.stringify(body),
    },
    testEnvsByControlPlane.get(controlPlane),
  );
}

// Most HTTP tests intentionally exercise the local source-repository shim. The
// checkout binding is restored immediately for subsequent build execution.
async function prepareTestSourceRepository(
  controlPlane: ReturnType<typeof createControlPlaneApp>,
  appId: string,
): Promise<Response> {
  const env = readTestEnv(controlPlane);
  const artifacts = env.ARTIFACTS;
  delete env.ARTIFACTS;

  try {
    return await postJson(controlPlane, "/operations/prepareSourceRepository", { appId });
  } finally {
    if (artifacts !== undefined) {
      env.ARTIFACTS = artifacts;
    }
  }
}

function readTestEnv(controlPlane: ReturnType<typeof createControlPlaneApp>): TestControlPlaneEnv {
  const testEnv = testEnvsByControlPlane.get(controlPlane);

  if (testEnv === undefined) {
    throw new Error("test control plane env was not registered");
  }

  return testEnv;
}

function readTestRepository(
  controlPlane: ReturnType<typeof createControlPlaneApp>,
): ControlPlaneRepository {
  const repository = testRepositoriesByControlPlane.get(controlPlane);

  if (repository === undefined) {
    throw new Error("test control plane repository was not registered");
  }

  return repository;
}

function createTestControlPlaneEnv(): TestControlPlaneEnv {
  const buildSessions = new Map<string, TestBuildSessionObject>();
  const artifactStore = createInMemoryArtifactStore();
  const archiveWorkflowsCreated: string[] = [];
  const archiveWorkflowsRestarted: string[] = [];

  const getBuildSession = (name: string): TestBuildSessionObject => {
    const existingBuildSession = buildSessions.get(name);

    if (existingBuildSession !== undefined) {
      return existingBuildSession;
    }

    const buildSession = new TestBuildSessionObject();
    buildSessions.set(name, buildSession);
    return buildSession;
  };

  const testEnv: TestControlPlaneEnv = {
    ENABLE_DEV_IDENTITY: "true",
    CI_WORKFLOW: {
      async get(_instanceId) {
        return {
          async sendEvent(_event: unknown) {},
          async status() {
            return { status: "running" };
          },
        };
      },
    },
    ARCHIVE_APP_WORKFLOW: {
      created: archiveWorkflowsCreated,
      restarted: archiveWorkflowsRestarted,
      async create(options) {
        archiveWorkflowsCreated.push(options.id);
        return { id: options.id };
      },
      async get(instanceId) {
        return {
          async status() {
            return { status: "running" };
          },
          async restart() {
            archiveWorkflowsRestarted.push(instanceId);
          },
        };
      },
    },
    BUILD_SESSIONS: {
      getByName(name) {
        return getBuildSession(name);
      },
    },
    ARTIFACTS: {
      async get(repositoryName) {
        return {
          remote: `https://artifacts.example/gda/${repositoryName}.git`,
          defaultBranch: "main",
          async createToken(scope, ttlSeconds) {
            expect(ttlSeconds).toBe(900);
            return {
              id: "read-token-id",
              plaintext: "read-token",
              scope,
              expiresAt: "2026-07-29T00:15:00.000Z",
            };
          },
        };
      },
    },
    ARTIFACT_STORE: artifactStore,
  };

  return testEnv;
}

class TestBuildSessionObject {
  private buildAttempt: BuildAttempt | undefined;
  private buildSession: BuildSession | undefined;
  private readonly buildEvents: BuildProgressEvent[] = [];

  // Test double for the build-session Agent RPC used by the control-plane route.
  async setBuildAttempt(buildAttempt: BuildAttempt): Promise<void> {
    this.buildAttempt = buildAttempt;
  }

  async setSession(buildSession: BuildSession): Promise<void> {
    this.buildSession = buildSession;
  }

  async appendEvents(buildEvents: BuildProgressEvent[]): Promise<void> {
    this.buildEvents.push(...buildEvents);
    this.buildEvents.sort((left, right) => left.sequence - right.sequence);
  }

  async getSnapshot(): Promise<{
    buildAttempt: BuildAttempt | undefined;
    buildSession: BuildSession | undefined;
    buildEvents: BuildProgressEvent[];
  }> {
    return {
      buildAttempt: this.buildAttempt,
      buildSession: this.buildSession,
      buildEvents: [...this.buildEvents],
    };
  }
}

// These tests pin failure elevation: every terminal failure must reach a
// reported terminal state with a debuggable message and a failure event, and a
// failed deploy must record its reason on the durable Deployment.
describe("control-plane build failure elevation", () => {
  it("records terminal failed state, a failure event, and the deploy reason when promotion deploy fails", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createBody = await createPreparedTestApp(controlPlane);
    const repository = readTestRepository(controlPlane);
    const artifactStore = readTestEnv(controlPlane).ARTIFACT_STORE;

    if (createBody.sourceRepository === undefined) {
      throw new Error("prepared test app is missing its source repository");
    }

    const sourceIdentity = createSourceIdentity({
      sourceRepository: createBody.sourceRepository,
      pushedRef: "refs/heads/main",
      commitSha: "3333333333333333333333333333333333333333",
    });
    const payload = {
      appId: createBody.app.id,
      tenantId: "tenant-1",
      actorId: "actor-1",
      sourceIdentity,
      beforeCommitSha: "2222222222222222222222222222222222222222",
      buildAttemptId: "build-attempt-deploy-fail",
      buildSessionId: "build-session-deploy-fail",
      sessionExpiresAt: "2026-06-12T20:00:00.000Z",
      now: "2026-06-12T19:00:00.000Z",
      workflowInstanceId: "workflow-deploy-fail",
    };
    const buildSession = new TestBuildSessionObject();
    const reviewSandboxManager = createStubReviewSandboxManager({
      archiveBytes: new TextEncoder().encode("deploy failure archive"),
    });

    // Deployer double that fails the publish, mirroring a real WFP upload error.
    const failingDeployer: Deployer = {
      async deploy() {
        return { status: "failed", message: "wfp upload rejected: 413 too large", durationMs: 42 };
      },
    };

    const buildResult = await simulateOfficialCiBuild({
      repository,
      buildSession,
      artifactStore,
      reviewSandboxManager,
      payload,
    });
    expect(buildResult.status).toBe("preview-ready");

    if (buildResult.status !== "preview-ready") {
      throw new Error("expected build to reach preview-ready before promotion");
    }

    const promotionResult = await executePromotion({
      repository,
      buildSession,
      reviewSandboxManager,
      deployerForTarget: alwaysDeployWith(failingDeployer),
      appCapabilities: createStubAppCapabilities(),
      payload,
      buildResult,
    });

    expect(promotionResult.status).toBe("failed");

    // The build attempt reaches terminal failed state with a debuggable message.
    const failedBuildAttempt = await repository.getBuildAttempt(payload.buildAttemptId);
    expect(failedBuildAttempt).toMatchObject({
      status: "failed",
      failureMessage: "deploy failed: wfp upload rejected: 413 too large",
      finishedAt: payload.now,
    });

    // Gap 3: the durable Deployment records the deploy reason and duration.
    const deployment = await repository.getLatestDeploymentForApp(createBody.app.id);
    expect(deployment).toMatchObject({
      status: "failed",
      failureReason: "wfp upload rejected: 413 too large",
      durationMs: 42,
    });

    // Gap 2: the event stream ends with a visible failure event.
    const events = await repository.listBuildProgressEvents(payload.buildAttemptId);
    const failureEvent = events.at(-1);
    expect(failureEvent).toMatchObject({
      status: "failed",
      message: "deploy failed: wfp upload rejected: 413 too large",
    });
  });

  it("records a failed deployment when worker-app migration fails before deploy", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createBody = await createPreparedWorkerApp(controlPlane);
    const repository = readTestRepository(controlPlane);
    const artifactStore = readTestEnv(controlPlane).ARTIFACT_STORE;

    if (createBody.sourceRepository === undefined) {
      throw new Error("prepared worker app is missing its source repository");
    }

    const sourceIdentity = createSourceIdentity({
      sourceRepository: createBody.sourceRepository,
      pushedRef: "refs/heads/main",
      commitSha: "6666666666666666666666666666666666666666",
    });
    const payload = {
      appId: createBody.app.id,
      tenantId: "tenant-1",
      actorId: "actor-1",
      sourceIdentity,
      beforeCommitSha: "5555555555555555555555555555555555555555",
      buildAttemptId: "build-attempt-migration-fail",
      buildSessionId: "build-session-migration-fail",
      sessionExpiresAt: "2026-06-12T20:00:00.000Z",
      now: "2026-06-12T19:00:00.000Z",
      workflowInstanceId: "workflow-migration-fail",
    };
    const buildSession = new TestBuildSessionObject();
    const reviewSandboxManager = createStubReviewSandboxManager({
      archiveBytes: new TextEncoder().encode("migration failure archive"),
    });
    const deployer: Deployer = {
      async deploy() {
        throw new Error("deploy must not run after migration failure");
      },
    };

    const buildResult = await simulateOfficialCiBuild({
      repository,
      buildSession,
      artifactStore,
      reviewSandboxManager,
      payload,
    });
    expect(buildResult.status).toBe("preview-ready");

    if (buildResult.status !== "preview-ready") {
      throw new Error("expected build to reach preview-ready before promotion");
    }

    const promotionResult = await executePromotion({
      repository,
      buildSession,
      reviewSandboxManager,
      deployerForTarget: alwaysDeployWith(deployer),
      appCapabilities: createStubAppCapabilities({
        async apply() {
          throw new Error("syntax error near products");
        },
      }),
      payload,
      buildResult,
    });

    expect(promotionResult.status).toBe("failed");

    const failedBuildAttempt = await repository.getBuildAttempt(payload.buildAttemptId);
    expect(failedBuildAttempt).toMatchObject({
      status: "failed",
      failureMessage: "database migration failed: syntax error near products",
      finishedAt: payload.now,
    });

    // ADR-0003: migration failures use the same promotion outcome model as deploy
    // failures: the immutable AppVersion survives and the failed Deployment says
    // why production did not advance.
    const deployment = await repository.getLatestDeploymentForApp(createBody.app.id);
    expect(deployment).toMatchObject({
      status: "failed",
      failureReason: "database migration failed: syntax error near products",
      durationMs: 0,
    });
  });

  it("funnels unexpected/timeout failures to terminal state with a failure event via finishFailedBuild", async () => {
    const controlPlane = createTestControlPlaneApp();
    const createBody = await createPreparedTestApp(controlPlane);
    const repository = readTestRepository(controlPlane);
    const artifactStore = readTestEnv(controlPlane).ARTIFACT_STORE;

    if (createBody.sourceRepository === undefined) {
      throw new Error("prepared test app is missing its source repository");
    }

    const sourceIdentity = createSourceIdentity({
      sourceRepository: createBody.sourceRepository,
      pushedRef: "refs/heads/main",
      commitSha: "4444444444444444444444444444444444444444",
    });
    const payload = {
      appId: createBody.app.id,
      tenantId: "tenant-1",
      actorId: "actor-1",
      sourceIdentity,
      beforeCommitSha: "3333333333333333333333333333333333333333",
      buildAttemptId: "build-attempt-funnel",
      buildSessionId: "build-session-funnel",
      sessionExpiresAt: "2026-06-12T20:00:00.000Z",
      now: "2026-06-12T19:00:00.000Z",
      workflowInstanceId: "workflow-funnel",
    };
    const buildSession = new TestBuildSessionObject();
    const reviewSandboxManager = createStubReviewSandboxManager({
      archiveBytes: new TextEncoder().encode("terminal failure archive"),
    });

    // Reach preview-ready, then simulate the Workflow's terminal-failure funnel
    // (top-level catch / approval timeout) writing terminal state.
    const buildResult = await simulateOfficialCiBuild({
      repository,
      buildSession,
      artifactStore,
      reviewSandboxManager,
      payload,
    });
    expect(buildResult.status).toBe("preview-ready");

    const result = await finishFailedBuild({
      repository,
      buildSession,
      reviewSandboxManager,
      buildAttemptId: payload.buildAttemptId,
      buildSessionId: payload.buildSessionId,
      failureMessage: "canonical build workflow failed: promotion build records were not found",
      now: "2026-06-12T19:05:00.000Z",
    });

    expect(result.status).toBe("failed");

    const failedBuildAttempt = await repository.getBuildAttempt(payload.buildAttemptId);
    expect(failedBuildAttempt).toMatchObject({
      status: "failed",
      failureMessage: "canonical build workflow failed: promotion build records were not found",
    });

    const events = await repository.listBuildProgressEvents(payload.buildAttemptId);
    expect(events.at(-1)).toMatchObject({
      status: "failed",
      message: "canonical build workflow failed: promotion build records were not found",
    });
  });
});

/** Simulates official CI runner outputs while retaining control-plane policy and custody gates. */
async function simulateOfficialCiBuild(input: ExecuteBuildInput): Promise<ExecuteBuildResult> {
  const handoff = await prepareCiBuildStep(input);
  const appRecord = await input.repository.getApp(input.payload.appId);
  if (appRecord === undefined) {
    throw new Error(`test CI app was not found: ${input.payload.appId}`);
  }

  const workerApp = appRecord.templateId === workerAppStarterTemplateId;
  const sourcePolicy = await evaluateCiSourcePolicyStep(input, handoff, [
    workerApp ? "src/index.ts" : "app/page.tsx",
  ]);
  if (!sourcePolicy.allowed) {
    return {
      status: "failed",
      failureMessage: sourcePolicy.message ?? "source policy denied test CI build",
      failureKind: "policy-denied",
    };
  }

  const contracted = await runValidateArtifactContractStep(input, {
    ...handoff,
    manifestHash: `stub-manifest-${handoff.templateVersionId}`,
    outputFiles: workerApp
      ? ["_worker.js", "index.html", "migrations/0001_init.sql"]
      : ["index.html"],
  });
  if ("status" in contracted) {
    return contracted;
  }

  await input.reviewSandboxManager.restore({
    sandboxName: contracted.sandboxName,
    snapshot: { id: `snapshot-${input.payload.buildAttemptId}`, dir: contracted.workspaceDir },
  });
  const preview = await input.reviewSandboxManager.serve({
    sandboxName: contracted.sandboxName,
    workspaceDir: contracted.workspaceDir,
    outputDirectory: contracted.outputDirectory,
  });
  const previewed = { ...contracted, previewUrl: preview.previewUrl };
  const archiveBytes = await input.reviewSandboxManager.readArchive({
    sandboxName: previewed.sandboxName,
    workspaceDir: previewed.workspaceDir,
    outputDirectory: previewed.outputDirectory,
  });
  return runStoreArtifactBytesStep(input, previewed, archiveBytes);
}
