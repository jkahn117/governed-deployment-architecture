import type { ArtifactIdentity } from "@gda/contracts";
import { describe, expect, it } from "vitest";

import type { ArtifactStore } from "../src/platforms/artifact-store.js";
import {
  createWfpWorkerDeployer,
  type WfpWorkerClient,
} from "../src/platforms/deploy/wfp-worker-deployer.js";

const artifactIdentity: ArtifactIdentity = {
  artifactsNamespace: "gda",
  repositoryName: "quiet-panda-1234abcd",
  ref: "refs/heads/main",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  manifestHash: "manifest-hash-123",
  templateId: "worker-app-starter",
  templateVersionId: "worker-app-starter@0.1.0",
};

describe("WfpWorkerDeployer", () => {
  it("publishes the worker module plus assets and binds D1", async () => {
    const wfpClient = createRecordingWfpClient({
      buckets: [["index-hash", "asset-hash"]],
      uploadJwt: "upload-token",
      completionJwt: "completion-token",
    });

    const deployer = createWfpWorkerDeployer({
      accountId: "account-123",
      apiToken: "token-123",
      namespace: "gda-production",
      routerBaseUrl: "https://gda-app-router.workers.dev",
      artifactStore: createPresentArtifactStore(),
      wfpClient,
      // Provide a flattened worker-app output: a root worker module, the SPA
      // entry, and a hashed client asset under assets/.
      readArtifactArchive: async () => [
        { path: "/_worker.js", bytes: new TextEncoder().encode("export default {};") },
        { path: "/index.html", bytes: new TextEncoder().encode("<h1>Hello</h1>") },
        { path: "assets/app.js", bytes: new TextEncoder().encode("console.log('hi');") },
        // Migration SQL travels in the artifact but must be excluded from the
        // served assets (it is applied by the control plane, see ADR-0003).
        { path: "migrations/0001_init.sql", bytes: new TextEncoder().encode("create table t(x);") },
      ],
      hashAsset: (input) => (input.path === "/index.html" ? "index-hash" : "asset-hash"),
    });

    const result = await deployer.deploy({
      deploymentId: "deployment-1",
      tenantId: "tenant-1",
      actorId: "actor-demo",
      actorUsername: "demo-user",
      appId: "app-1",
      appSlug: "catalog",
      appVersionId: "version-1",
      artifactIdentity,
      capabilityGrants: [
        {
          capability: "d1",
          resourceRef: "db-uuid-123",
          status: "enabled",
          grantedAt: "2026-06-15T00:00:00.000Z",
        },
      ],
    });

    expect(result).toMatchObject({
      status: "succeeded",
      scriptName: "quiet-panda-1234abcd",
      url: "https://catalog.gda-app-router.workers.dev/",
    });

    // The sanitized config is returned for persistence on the Deployment record.
    // The asset JWT must be stripped (it is a short-lived upload credential).
    expect(result).toMatchObject({
      wfpDeployedConfig: {
        main_module: "_worker.js",
        compatibility_date: "2026-06-15",
        observability: { enabled: true },
        assets: { config: { not_found_handling: "single-page-application" } },
        bindings: [
          { type: "assets", name: "ASSETS" },
          { type: "d1", name: "DB", id: "db-uuid-123" },
        ],
        tags: ["tenant:tenant-1", "app_id:app-1", "app_name:quiet-panda-1234abcd"],
      },
    });
    // Verify the JWT is NOT present in the persisted config.
    if (result.status === "succeeded" && result.wfpDeployedConfig) {
      expect("jwt" in result.wfpDeployedConfig.assets).toBe(false);
    }

    // The worker module must NOT be uploaded as a static asset.
    expect(wfpClient.calls[0]).toEqual({
      method: "createAssetUploadSession",
      namespace: "gda-production",
      scriptName: "quiet-panda-1234abcd",
      manifest: {
        "/index.html": { hash: "index-hash", size: 14 },
        "/assets/app.js": { hash: "asset-hash", size: 18 },
      },
    });

    // The actual built module is published with the asset + D1 bindings and SPA
    // fallback config.
    expect(wfpClient.calls[2]).toMatchObject({
      method: "updateUserWorkerModule",
      namespace: "gda-production",
      scriptName: "quiet-panda-1234abcd",
      metadata: {
        main_module: "_worker.js",
        assets: {
          jwt: "completion-token",
          config: { not_found_handling: "single-page-application" },
        },
        bindings: [
          { type: "assets", name: "ASSETS" },
          { type: "d1", name: "DB", id: "db-uuid-123" },
        ],
        tags: ["tenant:tenant-1", "app_id:app-1", "app_name:quiet-panda-1234abcd"],
      },
    });
    const updateCall = wfpClient.calls[2] as {
      modules: Array<{ name: string; contentType: string; source: string }>;
    };
    expect(updateCall.modules).toEqual([
      {
        name: "_worker.js",
        contentType: "application/javascript+module",
        source: expect.any(String),
      },
    ]);
  });

  it("omits the D1 binding when no d1 capability grant is present", async () => {
    const wfpClient = createRecordingWfpClient({
      buckets: [],
      uploadJwt: "upload-token",
      completionJwt: "completion-token",
    });
    const deployer = createWfpWorkerDeployer({
      accountId: "account-123",
      apiToken: "token-123",
      namespace: "gda-production",
      routerBaseUrl: "https://gda-app-router.workers.dev",
      artifactStore: createPresentArtifactStore(),
      wfpClient,
      readArtifactArchive: async () => [
        { path: "/_worker.js", bytes: new TextEncoder().encode("export default {};") },
        { path: "/index.html", bytes: new TextEncoder().encode("<h1>Hi</h1>") },
      ],
    });

    const result = await deployer.deploy({
      deploymentId: "deployment-1",
      tenantId: "tenant-1",
      actorId: "actor-demo",
      appId: "app-1",
      appSlug: "catalog",
      appVersionId: "version-1",
      artifactIdentity,
      capabilityGrants: [],
    });

    expect(result.status).toBe("succeeded");
    const updateCall = wfpClient.calls.at(-1) as { metadata: { bindings: unknown[] } };
    expect(updateCall.metadata.bindings).toEqual([{ type: "assets", name: "ASSETS" }]);
  });

  it("binds the AI gatekeeper service when an ai capability grant is enabled", async () => {
    const wfpClient = createRecordingWfpClient({
      buckets: [],
      uploadJwt: "upload-token",
      completionJwt: "completion-token",
    });
    const deployer = createWfpWorkerDeployer({
      accountId: "account-123",
      apiToken: "token-123",
      namespace: "gda-production",
      routerBaseUrl: "https://gda-app-router.workers.dev",
      artifactStore: createPresentArtifactStore(),
      wfpClient,
      readArtifactArchive: async () => [
        { path: "/_worker.js", bytes: new TextEncoder().encode("export default {};") },
        { path: "/index.html", bytes: new TextEncoder().encode("<h1>Hi</h1>") },
      ],
    });

    const result = await deployer.deploy({
      deploymentId: "deployment-1",
      tenantId: "tenant-1",
      actorId: "actor-demo",
      appId: "app-1",
      appSlug: "catalog",
      appVersionId: "version-1",
      artifactIdentity,
      capabilityGrants: [
        {
          capability: "ai",
          resourceRef: "app-1",
          status: "enabled",
          grantedAt: "2026-07-06T00:00:00.000Z",
        },
      ],
    });

    expect(result.status).toBe("succeeded");
    const updateCall = wfpClient.calls.at(-1) as { metadata: { bindings: unknown[] } };
    expect(updateCall.metadata.bindings).toEqual([
      { type: "assets", name: "ASSETS" },
      {
        type: "service",
        name: "AI",
        service: "gda-ai-gatekeeper",
        entrypoint: "AiGatekeeperEntrypoint",
        props: { appId: "app-1" },
      },
    ]);
  });

  it("omits the D1 binding when the d1 capability grant is paused (kill switch)", async () => {
    const wfpClient = createRecordingWfpClient({
      buckets: [],
      uploadJwt: "upload-token",
      completionJwt: "completion-token",
    });
    const deployer = createWfpWorkerDeployer({
      accountId: "account-123",
      apiToken: "token-123",
      namespace: "gda-production",
      routerBaseUrl: "https://gda-app-router.workers.dev",
      artifactStore: createPresentArtifactStore(),
      wfpClient,
      readArtifactArchive: async () => [
        { path: "/_worker.js", bytes: new TextEncoder().encode("export default {};") },
        { path: "/index.html", bytes: new TextEncoder().encode("<h1>Hi</h1>") },
      ],
    });

    const result = await deployer.deploy({
      deploymentId: "deployment-1",
      tenantId: "tenant-1",
      actorId: "actor-demo",
      appId: "app-1",
      appSlug: "catalog",
      appVersionId: "version-1",
      artifactIdentity,
      capabilityGrants: [
        {
          capability: "d1",
          resourceRef: "db-uuid-123",
          status: "paused",
          grantedAt: "2026-06-15T00:00:00.000Z",
        },
      ],
    });

    expect(result.status).toBe("succeeded");
    const updateCall = wfpClient.calls.at(-1) as { metadata: { bindings: unknown[] } };
    expect(updateCall.metadata.bindings).toEqual([{ type: "assets", name: "ASSETS" }]);
  });

  it("fails clearly when the entry module is missing", async () => {
    const wfpClient = createRecordingWfpClient({
      buckets: [],
      uploadJwt: "upload-token",
      completionJwt: "completion-token",
    });
    const deployer = createWfpWorkerDeployer({
      accountId: "account-123",
      apiToken: "token-123",
      namespace: "gda-production",
      routerBaseUrl: "https://gda-app-router.workers.dev",
      artifactStore: createPresentArtifactStore(),
      wfpClient,
      readArtifactArchive: async () => [
        { path: "/index.html", bytes: new TextEncoder().encode("<h1>Hi</h1>") },
      ],
    });

    const result = await deployer.deploy({
      deploymentId: "deployment-1",
      tenantId: "tenant-1",
      actorId: "actor-demo",
      appId: "app-1",
      appSlug: "catalog",
      appVersionId: "version-1",
      artifactIdentity,
      capabilityGrants: [],
    });

    expect(result).toMatchObject({
      status: "failed",
      message:
        "worker-app artifact is missing a supported entry module (_worker.js or server/index.js)",
    });
    expect(wfpClient.calls).toEqual([]);
  });

  it("publishes Vinext Worker runtime modules and client assets", async () => {
    const wfpClient = createRecordingWfpClient({
      buckets: [["favicon-hash", "client-js-hash"]],
      uploadJwt: "upload-token",
      completionJwt: "completion-token",
    });
    const deployer = createWfpWorkerDeployer({
      accountId: "account-123",
      apiToken: "token-123",
      namespace: "gda-production",
      routerBaseUrl: "https://gda-app-router.workers.dev",
      artifactStore: createPresentArtifactStore(),
      wfpClient,
      readArtifactArchive: async () => [
        { path: "server/index.js", bytes: new TextEncoder().encode("import './chunk.js';") },
        { path: "server/chunk.js", bytes: new TextEncoder().encode("export {};") },
        { path: "server/wrangler.json", bytes: new TextEncoder().encode("{}") },
        { path: "client/favicon.svg", bytes: new TextEncoder().encode("<svg />") },
        {
          path: "client/_next/static/app.js",
          bytes: new TextEncoder().encode("console.log('client');"),
        },
        { path: "client/.assetsignore", bytes: new TextEncoder().encode("**/.git") },
      ],
      hashAsset: (input) => (input.path === "favicon.svg" ? "favicon-hash" : "client-js-hash"),
    });

    const result = await deployer.deploy({
      deploymentId: "deployment-1",
      tenantId: "tenant-1",
      actorId: "actor-demo",
      appId: "app-1",
      appSlug: "static-site",
      appVersionId: "version-1",
      artifactIdentity,
      capabilityGrants: [],
    });

    expect(result.status).toBe("succeeded");
    expect(wfpClient.calls[0]).toMatchObject({
      method: "createAssetUploadSession",
      manifest: {
        "/favicon.svg": { hash: "favicon-hash", size: 7 },
        "/_next/static/app.js": { hash: "client-js-hash", size: 22 },
      },
    });
    expect(wfpClient.calls[2]).toMatchObject({
      method: "updateUserWorkerModule",
      metadata: {
        // Vinext artifacts boot through a platform-synthesized entry, not the
        // raw server bundle whose default export is a bare handler function.
        main_module: "worker-entry.js",
        compatibility_flags: ["nodejs_compat"],
        observability: { enabled: true },
        assets: {
          config: { not_found_handling: "none" },
        },
      },
      modules: [
        { name: "server/index.js", contentType: "application/javascript+module" },
        { name: "server/chunk.js", contentType: "application/javascript+module" },
        // Synthesized last, after the original vinext modules.
        { name: "worker-entry.js", contentType: "application/javascript+module" },
      ],
    });

    // The synthesized entry adapts vinext's bare default export into { fetch }.
    const updateCall = wfpClient.calls[2] as {
      modules: Array<{ name: string; source: string }>;
    };
    const entryModule = updateCall.modules.find((module) => module.name === "worker-entry.js");
    expect(entryModule?.source).toContain('import handler from "./server/index.js"');
    expect(entryModule?.source).toContain("fetch(request, env, ctx)");
  });

  it("fails clearly when the artifact archive is missing", async () => {
    const wfpClient = createRecordingWfpClient({
      buckets: [],
      uploadJwt: "upload-token",
      completionJwt: "completion-token",
    });
    const deployer = createWfpWorkerDeployer({
      accountId: "account-123",
      apiToken: "token-123",
      namespace: "gda-production",
      routerBaseUrl: "https://gda-app-router.workers.dev",
      artifactStore: createMissingArtifactStore(),
      wfpClient,
    });

    const result = await deployer.deploy({
      deploymentId: "deployment-1",
      tenantId: "tenant-1",
      actorId: "actor-demo",
      appId: "app-1",
      appSlug: "catalog",
      appVersionId: "version-1",
      artifactIdentity,
      capabilityGrants: [],
    });

    expect(result).toMatchObject({
      status: "failed",
      message: "artifact archive was not found: manifest-hash-123",
    });
    expect(wfpClient.calls).toEqual([]);
  });
});

function createPresentArtifactStore(): ArtifactStore {
  return {
    async put() {},
    async get() {
      return { contentType: "application/gzip", bytes: new TextEncoder().encode("archive bytes") };
    },
  };
}

function createMissingArtifactStore(): ArtifactStore {
  return {
    async put() {},
    async get() {
      return undefined;
    },
  };
}

function createRecordingWfpClient(input: {
  buckets: string[][];
  uploadJwt: string;
  completionJwt: string;
}): WfpWorkerClient & { calls: unknown[] } {
  const calls: unknown[] = [];

  return {
    calls,

    async createAssetUploadSession(request) {
      calls.push({ method: "createAssetUploadSession", ...request });

      return { jwt: input.uploadJwt, buckets: input.buckets };
    },

    async uploadAssetBucket(request) {
      calls.push({ method: "uploadAssetBucket", ...request });

      return { jwt: input.completionJwt };
    },

    async updateUserWorkerModule(request) {
      // Record module shape plus decoded source (not raw bytes) so assertions
      // stay readable while still allowing inspection of synthesized entries.
      calls.push({
        method: "updateUserWorkerModule",
        namespace: request.namespace,
        scriptName: request.scriptName,
        metadata: request.metadata,
        modules: request.modules.map((module) => ({
          name: module.name,
          contentType: module.contentType,
          source: new TextDecoder().decode(module.bytes),
        })),
      });
    },
  };
}
