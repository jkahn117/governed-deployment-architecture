import type { ArtifactIdentity } from "@gda/contracts";
import { describe, expect, it } from "vitest";

import type { ArtifactStore } from "../src/platforms/artifact-store.js";
import { createWfpDeployer, type WfpClient } from "../src/platforms/deploy/wfp-deployer.js";

const artifactIdentity: ArtifactIdentity = {
  artifactsNamespace: "gda",
  repositoryName: "quiet-panda-1234abcd",
  ref: "refs/heads/main",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  manifestHash: "manifest-hash-123",
  templateId: "template-static-starter",
  templateVersionId: "version-static-starter-1",
};

describe("WfpDeployer", () => {
  it("publishes static assets to the shared dispatch namespace", async () => {
    const artifactStore = createExpandedArtifactStore([
      {
        path: "/index.html",
        bytes: new TextEncoder().encode("<h1>Hello</h1>"),
      },
      {
        path: "assets/app.js",
        bytes: new TextEncoder().encode("console.log('hello');"),
      },
    ]);
    const wfpClient = createRecordingWfpClient({
      buckets: [["index-hash", "script-hash"]],
      uploadJwt: "upload-token",
      completionJwt: "completion-token",
    });

    const deployer = createWfpDeployer({
      accountId: "account-123",
      apiToken: "token-123",
      namespace: "gda-production",
      routerBaseUrl: "https://gda-app-router.workers.dev",
      artifactStore,
      wfpClient,
      readArtifactArchive: async () => [
        {
          path: "/index.html",
          bytes: new TextEncoder().encode("<h1>Hello</h1>"),
        },
        {
          path: "assets/app.js",
          bytes: new TextEncoder().encode("console.log('hello');"),
        },
      ],
      hashAsset: (input) => (input.path === "/index.html" ? "index-hash" : "script-hash"),
    });

    const result = await deployer.deploy({
      deploymentId: "deployment-1",
      tenantId: "tenant-1",
      actorId: "actor-demo",
      actorUsername: "demo-user",
      appId: "app-1",
      appSlug: "hello-world",
      appVersionId: "version-1",
      artifactIdentity,
      capabilityGrants: [],
    });

    expect(result).toMatchObject({
      status: "succeeded",
      scriptName: "quiet-panda-1234abcd",
      url: "https://hello-world.gda-app-router.workers.dev/",
    });
    expect(wfpClient.calls).toEqual([
      {
        method: "createAssetUploadSession",
        namespace: "gda-production",
        scriptName: "quiet-panda-1234abcd",
        manifest: {
          "/index.html": { hash: "index-hash", size: 14 },
          "/assets/app.js": { hash: "script-hash", size: 21 },
        },
      },
      {
        method: "uploadAssetBucket",
        jwt: "upload-token",
        files: [
          {
            hash: "index-hash",
            base64: "PGgxPkhlbGxvPC9oMT4=",
            contentType: "text/html; charset=utf-8",
          },
          {
            hash: "script-hash",
            base64: "Y29uc29sZS5sb2coJ2hlbGxvJyk7",
            contentType: "text/javascript; charset=utf-8",
          },
        ],
      },
      {
        method: "updateUserWorker",
        namespace: "gda-production",
        scriptName: "quiet-panda-1234abcd",
        metadata: {
          main_module: "index.js",
          compatibility_date: "2026-06-11",
          observability: { enabled: true },
          assets: {
            jwt: "completion-token",
            config: { html_handling: "auto-trailing-slash", not_found_handling: "404-page" },
          },
          bindings: [{ type: "assets", name: "ASSETS" }],
          tags: [
            "tenant:tenant-1",
            "app_id:app-1",
            "app_name:quiet-panda-1234abcd",
          ],
        },
      },
    ]);
  });

  it("fails clearly when the artifact archive is missing", async () => {
    const wfpClient = createRecordingWfpClient({
      buckets: [],
      uploadJwt: "upload-token",
      completionJwt: "completion-token",
    });
    const deployer = createWfpDeployer({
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
      appSlug: "hello-world",
      appVersionId: "version-1",
      capabilityGrants: [],
      artifactIdentity,
    });

    expect(result).toMatchObject({
      status: "failed",
      message: "artifact archive was not found: manifest-hash-123",
    });
    expect(wfpClient.calls).toEqual([]);
  });
});

function createExpandedArtifactStore(
  _files: Array<{ path: string; bytes: Uint8Array }>,
): ArtifactStore {
  return {
    async put() {},
    async get() {
      return {
        contentType: "application/gzip",
        bytes: new TextEncoder().encode("archive bytes"),
      };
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
}): WfpClient & { calls: unknown[] } {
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

    async updateUserWorker(request) {
      calls.push({ method: "updateUserWorker", ...request });
    },
  };
}
