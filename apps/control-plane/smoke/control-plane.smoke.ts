import type { BuildAttempt, BuildProgressEvent, BuildSession } from "@gda/contracts";
import type { CanonicalBuildWorkflowPayload } from "@gda/build-lifecycle";
import {
  workerAppStarterTemplateId,
  workerAppStarterTemplateVersionId,
  staticAppStarterTemplateId,
  staticAppStarterTemplateVersionId,
} from "@gda/template-registry";
import { createControlPlaneApp } from "../src/api/app.js";
import {
  type ControlPlaneRepository,
  createInMemoryControlPlaneRepository,
} from "../src/platforms/repository/repository.js";
import { createStubBuildRunner } from "../src/platforms/build-runner/stub-build-runner.js";
import { createStubDeployer } from "../src/platforms/deploy/stub-deployer.js";
import { createInMemoryArtifactStore } from "../src/platforms/artifact-store.js";
import { executeBuild } from "../src/builds/build-phase.js";
import { executePromotion } from "../src/builds/promotion-phase.js";

type JsonObject = Record<string, unknown>;
type ControlPlaneRequester = {
  request(path: string, init?: RequestInit): Response | Promise<Response>;
};

const smokeCommitSha = "3333333333333333333333333333333333333333";
// Distinct commit sha for the worker-app flow so its build attempt and artifact
// identity never alias the static-app flow's records in the shared smoke state.
const workerAppCommitSha = "4444444444444444444444444444444444444444";
const smokeDeployBranch = "main";

// Exercises the local HTTP contract without depending on Cloudflare runtime services.
async function runSmokeTest(): Promise<void> {
  const controlPlane = createSmokeRequester();

  await expectStatus(controlPlane.request("/health"), 200, "health check");

  const templates = await postJson(controlPlane, "/operations/listTemplates", {});
  assertStatus(templates.response, 200, "list templates");

  const createApp = await postJson(controlPlane, "/operations/createApp", {
    name: "Smoke App",
    slug: "smoke-app",
    templateId: staticAppStarterTemplateId,
    templateVersionId: staticAppStarterTemplateVersionId,
  });
  assertStatus(createApp.response, 201, "create app");

  const appRecord = readObject(createApp.body, "app");
  const appId = readString(appRecord, "id");

  const instructionsAfterCreate = await postJson(
    controlPlane,
    "/operations/getAppDeploymentInstructions",
    {
      appId,
    },
  );
  assertStatus(instructionsAfterCreate.response, 200, "get initial deployment instructions");
  // Source repositories are lazy: a freshly created app must request preparation.
  assertField(
    instructionsAfterCreate.body,
    "needsSourceRepositoryPreparation",
    true,
    "new apps should request lazy source repository preparation",
  );

  const preparedRepository = await postJson(controlPlane, "/operations/prepareSourceRepository", {
    appId,
  });
  assertStatus(preparedRepository.response, 200, "prepare source repository");

  const sourceRepository = readObject(preparedRepository.body, "sourceRepository");
  const preparedGitRemoteUrl = readString(sourceRepository, "gitRemoteUrl");

  // Re-preparing must be idempotent and return the same repository remote.
  const repreparedRepository = await postJson(controlPlane, "/operations/prepareSourceRepository", {
    appId,
  });
  assertStatus(repreparedRepository.response, 200, "re-prepare source repository");
  assertField(
    readObject(repreparedRepository.body, "sourceRepository"),
    "gitRemoteUrl",
    preparedGitRemoteUrl,
    "repository preparation should be idempotent",
  );

  const smokeBuildResult = await triggerSmokeBuild(controlPlane, appId);

  if (smokeBuildResult === "approval-pending") {
    console.log(`control-plane live smoke paused for manual approval for app ${appId}`);
    return;
  }

  const latestDeployment = await pollForActiveDeployment(controlPlane, appId);

  const instructionsAfterPrepare = await postJson(
    controlPlane,
    "/operations/getAppDeploymentInstructions",
    {
      appId,
    },
  );
  assertStatus(instructionsAfterPrepare.response, 200, "get prepared deployment instructions");
  assertField(
    instructionsAfterPrepare.body,
    "needsSourceRepositoryPreparation",
    false,
    "prepared instructions should not require repository preparation",
  );

  console.log(`control-plane smoke test passed for app ${appId}`);
  console.log(`source repository remote: ${preparedGitRemoteUrl}`);
  console.log(`active deployment: ${readString(latestDeployment, "id")}`);

  // Exercise the worker-app (D1-backed) path against the same control plane.
  await runWorkerAppSmoke(controlPlane);
}

// Exercises the worker-app lifecycle: create a D1-backed app, drive the governed
// build -> promote -> deploy flow, and assert the governed SQL path's policy
// gates. The in-process smoke uses stubs (no live Cloudflare account), so it
// proves the seam is wired end to end rather than returning real rows: the
// provisioned-database gate (409 before deploy), the live-config gate (503 after
// deploy, once an isolated D1 id is provisioned), and tenant isolation (404 for a
// different tenant). Real row results are covered by the queryAppDatabase unit
// tests with a mocked D1 fetcher; a live account is required to return rows here.
async function runWorkerAppSmoke(controlPlane: ControlPlaneRequester): Promise<void> {
  const createApp = await postJson(controlPlane, "/operations/createApp", {
    name: "Smoke Worker App",
    slug: "smoke-worker-app",
    templateId: workerAppStarterTemplateId,
    templateVersionId: workerAppStarterTemplateVersionId,
  });
  assertStatus(createApp.response, 201, "create worker-app");

  const appId = readString(readObject(createApp.body, "app"), "id");

  // The D1 database is provisioned at first deploy. Before any deploy, governed
  // SQL must be refused at the provisioned-database policy gate (409), proving a
  // worker-app cannot be queried until it has been deployed at least once.
  const queryBeforeDeploy = await postJson(controlPlane, "/operations/queryAppDatabase", {
    appId,
    sql: "SELECT 1;",
  });
  assertStatus(queryBeforeDeploy.response, 409, "query before first deploy is refused");

  const preparedRepository = await postJson(controlPlane, "/operations/prepareSourceRepository", {
    appId,
  });
  assertStatus(preparedRepository.response, 200, "prepare worker-app source repository");

  // worker-app edits live under `src/`; `app/` would be denied by source-change
  // policy because it is not in this template version's editable paths.
  const smokeBuildResult = await triggerSmokeBuild(
    controlPlane,
    appId,
    workerAppCommitSha,
    "src/index.ts",
  );

  if (smokeBuildResult === "approval-pending") {
    console.log(`worker-app live smoke paused for manual approval for app ${appId}`);
    return;
  }

  const latestDeployment = await pollForActiveDeployment(controlPlane, appId);

  // After deploy the promotion path has provisioned an isolated D1 database and
  // persisted its id on the app (stub: gda-<slug>) and applied migrations.
  // The governed query now passes the ownership and provisioned-database gates;
  // the in-process smoke has no live D1, so it stops at the live-config gate with
  // 503 (not 409/404). This proves provision -> migrate -> governed-access wiring.
  const queryAfterDeploy = await postJson(controlPlane, "/operations/queryAppDatabase", {
    appId,
    sql: "SELECT * FROM products;",
  });
  assertStatus(queryAfterDeploy.response, 503, "query after deploy reaches the live-config gate");

  // Tenant isolation: a different tenant querying this app's database must read as
  // 404 (existence is never disclosed across tenants), not 503.
  const crossTenantQuery = await postJson(
    controlPlane,
    "/operations/queryAppDatabase",
    { appId, sql: "SELECT 1;" },
    { tenantId: "tenant-other", actorId: "actor-other" },
  );
  assertStatus(crossTenantQuery.response, 404, "cross-tenant query is not disclosed");

  console.log(`worker-app smoke test passed for app ${appId}`);
  console.log(`active worker-app deployment: ${readString(latestDeployment, "id")}`);
}

// Starts the build either through the direct source-push shim or through the
// Artifacts queue shim, then pauses live mode unless auto-approval is enabled.
async function triggerSmokeBuild(
  controlPlane: ControlPlaneRequester,
  appId: string,
  commitSha: string = smokeCommitSha,
  // A changed source path the source-change policy accepts. Must fall within the
  // template version's editable paths, so it differs per template kind (static
  // app edits `app/`, worker-app edits `src/`).
  changedPath: string = "app/page.tsx",
): Promise<"approval-pending" | "promoted"> {
  if (process.env.GDA_SMOKE_USE_ARTIFACTS_SHIM === "true") {
    if (process.env.CONTROL_PLANE_URL === undefined || process.env.CONTROL_PLANE_URL.length === 0) {
      throw new Error("GDA_SMOKE_USE_ARTIFACTS_SHIM requires CONTROL_PLANE_URL live mode");
    }

    const queuedPush = await postJson(controlPlane, "/operations/enqueueMockArtifactsPush", {
      appId,
      pushedRef: `refs/heads/${smokeDeployBranch}`,
      commitSha,
      changedPaths: [changedPath],
      sourceRepositorySizeBytes: 1024,
    });
    assertStatus(queuedPush.response, 202, "enqueue mock Artifacts push");
    assertField(queuedPush.body, "queued", true, "mock Artifacts push should queue");
  } else {
    // The direct push shim returns the created build attempt immediately. Fast
    // in-process mode auto-approves inside its Workflow double; live mode waits
    // below for the preview gate and approves through the public API.
    const simulatedPush = await postJson(controlPlane, "/operations/simulateSourcePush", {
      appId,
      pushedRef: `refs/heads/${smokeDeployBranch}`,
      commitSha,
      changedPaths: [changedPath],
      sourceRepositorySizeBytes: 1024,
    });
    assertStatus(simulatedPush.response, 202, "simulate source push");
    assertField(simulatedPush.body, "status", "pending", "push should be accepted as pending");
  }

  if (process.env.CONTROL_PLANE_URL !== undefined && process.env.CONTROL_PLANE_URL.length > 0) {
    const buildAttempt = await pollForPreviewReadyBuild(controlPlane, appId, commitSha);

    if (process.env.GDA_SMOKE_AUTO_APPROVE !== "true") {
      console.log(`preview ready for manual approval: ${readString(buildAttempt, "id")}`);
      return "approval-pending";
    }

    const approval = await postJson(controlPlane, "/operations/approveBuild", {
      buildAttemptId: readString(buildAttempt, "id"),
    });
    assertStatus(approval.response, 200, "approve build");
    assertField(approval.body, "status", "approved", "build approval should be accepted");
  }

  return "promoted";
}

// Finds the build created by the push path and waits until the Workflow has
// persisted the preview approval window. A local run can have no preview URL
// when SANDBOX_PREVIEW_HOSTNAME is unset.
async function pollForPreviewReadyBuild(
  controlPlane: ControlPlaneRequester,
  appId: string,
  commitSha: string = smokeCommitSha,
): Promise<JsonObject> {
  const deadline = Date.now() + 120_000;

  for (;;) {
    const buildLookup = await postJson(controlPlane, "/operations/findBuildAttemptBySource", {
      appId,
      deployBranch: smokeDeployBranch,
      commitSha,
    });
    assertStatus(buildLookup.response, 200, "find build attempt by source");

    const buildAttempt = readOptionalObject(buildLookup.body, "buildAttempt");

    if (
      buildAttempt !== undefined
      && buildAttempt["status"] === "running"
      && typeof buildAttempt["previewExpiresAt"] === "string"
    ) {
      return buildAttempt;
    }

    if (Date.now() > deadline) {
      throw new Error("timed out waiting for a preview-ready build after source push");
    }

    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

// Polls deployment instructions until the build Workflow has promoted an active
// deployment. The timeout covers a real container build in live mode.
async function pollForActiveDeployment(
  controlPlane: ControlPlaneRequester,
  appId: string,
): Promise<JsonObject> {
  const deadline = Date.now() + 120_000;

  for (;;) {
    const instructions = await postJson(
      controlPlane,
      "/operations/getAppDeploymentInstructions",
      { appId },
    );
    assertStatus(instructions.response, 200, "poll deployment instructions");

    const latestDeployment = instructions.body["latestDeployment"];

    if (
      typeof latestDeployment === "object"
      && latestDeployment !== null
      && (latestDeployment as JsonObject)["status"] === "active"
    ) {
      return latestDeployment as JsonObject;
    }

    if (Date.now() > deadline) {
      throw new Error("timed out waiting for an active deployment after source push");
    }

    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

function createSmokeRequester(): ControlPlaneRequester {
  const controlPlaneUrl = process.env.CONTROL_PLANE_URL;

  if (controlPlaneUrl !== undefined && controlPlaneUrl.length > 0) {
    const baseUrl = new URL(controlPlaneUrl);

    // Live mode hits a separately running local server over HTTP.
    return {
      request(path, init) {
        return fetch(new URL(path, baseUrl), init);
      },
    };
  }

  // Fast mode uses the same Hono request path with isolated in-memory state.
  // SHIM(bindings): in-memory doubles for the Workflow and Durable Object bindings
  // let the smoke drive the full push -> build -> deploy flow without the Workers
  // runtime. Live mode (smoke:live) exercises the real bindings instead.
  const repository = createInMemoryControlPlaneRepository();
  const controlPlane = createControlPlaneApp(() => repository);
  const env = createSmokeEnv(repository);

  return {
    request(path, init) {
      return controlPlane.request(path, init, env);
    },
  };
}

// Minimal stand-ins for the build Workflow and build-session Durable Object. The
// Workflow double runs executeCanonicalBuild (the real Workflow body) against the
// in-memory repository so fast mode exercises the async build + promotion path.
function createSmokeEnv(repository: ControlPlaneRepository): Record<string, unknown> {
  const buildSessions = new Map<string, SmokeBuildSession>();
  const artifactStore = createInMemoryArtifactStore();

  const getBuildSession = (name: string): SmokeBuildSession => {
    const existing = buildSessions.get(name);

    if (existing !== undefined) {
      return existing;
    }

    const session = new SmokeBuildSession();
    buildSessions.set(name, session);
    return session;
  };

  return {
    // Fast smoke mode opts into the same header-based identity shim as local dev.
    ENABLE_DEV_IDENTITY: "true",
    CANONICAL_BUILD_WORKFLOW: {
      async create(
        options: { id: string; params?: CanonicalBuildWorkflowPayload },
      ): Promise<{ id: string }> {
        if (options.params !== undefined) {
          const runner = createStubBuildRunner();
          const deployer = createStubDeployer(artifactStore);
          const payload = { ...options.params, workflowInstanceId: options.id };
          const buildSession = getBuildSession(options.params.buildAttemptId);
          // Simulate the Workflow: auto-approve (no real waitForEvent in smoke mode).
          const buildResult = await executeBuild({
            repository,
            buildSession,
            runner,
            artifactStore,
            payload,
          });
          if (buildResult.status === "preview-ready") {
            await executePromotion({
              repository,
              buildSession,
              runner,
              // Smoke runs without WFP config, so both deploy targets resolve
              // to the same stub deployer.
              deployerForTarget: async () => deployer,
              payload,
              buildResult,
            });
          }
        }

        return { id: options.id };
      },
      async get(_instanceId: string) {
        return {
          async sendEvent(_event: unknown) {},
          async status() { return { status: "running" }; },
        };
      },
    },
    BUILD_SESSIONS: {
      getByName(name: string): SmokeBuildSession {
        return getBuildSession(name);
      },
    },
  };
}

// In-memory double for the BuildSessionObject Agent RPC surface.
class SmokeBuildSession {
  private buildAttempt: BuildAttempt | undefined;
  private buildSession: BuildSession | undefined;
  private readonly buildEvents: BuildProgressEvent[] = [];

  async setBuildAttempt(buildAttempt: BuildAttempt): Promise<void> {
    this.buildAttempt = buildAttempt;
  }

  async setSession(buildSession: BuildSession): Promise<void> {
    this.buildSession = buildSession;
  }

  async appendEvents(buildEvents: BuildProgressEvent[]): Promise<void> {
    this.buildEvents.push(...buildEvents);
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

// Identity sent via dev-mode headers. Defaults to the smoke tenant/actor; tests
// of tenant isolation override it to act as a different tenant.
type SmokeIdentity = { tenantId: string; actorId: string };
const defaultSmokeIdentity: SmokeIdentity = {
  tenantId: "tenant-smoke",
  actorId: "actor-smoke",
};

async function postJson(
  controlPlane: ControlPlaneRequester,
  path: string,
  body: JsonObject,
  identity: SmokeIdentity = defaultSmokeIdentity,
): Promise<{ response: Response; body: JsonObject }> {
  const response = await controlPlane.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // Explicitly enabled dev identity uses these headers in place of Access.
      "x-gda-tenant-id": identity.tenantId,
      "x-gda-actor-id": identity.actorId,
    },
    body: JSON.stringify(body),
  });

  const responseBody = await response.json() as JsonObject;
  return { response, body: responseBody };
}

async function expectStatus(
  responsePromise: Response | Promise<Response>,
  expectedStatus: number,
  label: string,
): Promise<void> {
  const response = await responsePromise;
  assertStatus(response, expectedStatus, label);
}

function assertStatus(response: Response, expectedStatus: number, label: string): void {
  if (response.status !== expectedStatus) {
    throw new Error(`${label} failed: expected ${expectedStatus}, received ${response.status}`);
  }
}

function assertField(
  objectValue: JsonObject,
  fieldName: string,
  expectedValue: unknown,
  label: string,
): void {
  if (objectValue[fieldName] !== expectedValue) {
    throw new Error(
      `${label}: expected ${fieldName}=${String(expectedValue)}, received ${String(objectValue[fieldName])}`,
    );
  }
}

function readObject(objectValue: JsonObject, fieldName: string): JsonObject {
  const fieldValue = objectValue[fieldName];

  if (typeof fieldValue !== "object" || fieldValue === null || Array.isArray(fieldValue)) {
    throw new Error(`expected ${fieldName} to be an object`);
  }

  return fieldValue as JsonObject;
}

function readOptionalObject(objectValue: JsonObject, fieldName: string): JsonObject | undefined {
  const fieldValue = objectValue[fieldName];

  if (fieldValue === undefined) {
    return undefined;
  }

  if (typeof fieldValue !== "object" || fieldValue === null || Array.isArray(fieldValue)) {
    throw new Error(`expected ${fieldName} to be an object when present`);
  }

  return fieldValue as JsonObject;
}

function readString(objectValue: JsonObject, fieldName: string): string {
  const fieldValue = objectValue[fieldName];

  if (typeof fieldValue !== "string") {
    throw new Error(`expected ${fieldName} to be a string`);
  }

  return fieldValue;
}

runSmokeTest().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
