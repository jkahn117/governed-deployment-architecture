import { describe, expect, it } from "vitest";

import { createCloudflareWfpClient } from "../src/platforms/deploy/wfp-client.js";

describe("CloudflareWfpClient", () => {
  it("creates asset upload sessions with account credentials", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const client = createCloudflareWfpClient({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch(requests, [
        { success: true, result: { jwt: "upload-token", buckets: [["hash-a"]] } },
      ]),
    });

    const result = await client.createAssetUploadSession({
      namespace: "gda-production",
      scriptName: "quiet-panda-1234abcd",
      manifest: { "/index.html": { hash: "hash-a", size: 12 } },
    });

    expect(result).toEqual({ jwt: "upload-token", buckets: [["hash-a"]] });
    expect(requests[0]).toMatchObject({
      url: "https://api.cloudflare.com/client/v4/accounts/account-123/workers/dispatch/namespaces/gda-production/scripts/quiet-panda-1234abcd/assets-upload-session",
      init: {
        method: "POST",
        headers: {
          Authorization: "Bearer api-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ manifest: { "/index.html": { hash: "hash-a", size: 12 } } }),
      },
    });
  });

  it("uploads asset buckets with the short-lived upload token", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const client = createCloudflareWfpClient({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch(requests, [{ success: true, result: { jwt: "completion-token" } }]),
    });

    const result = await client.uploadAssetBucket({
      jwt: "upload-token",
      files: [
        {
          hash: "hash-a",
          base64: "PGgxPkhlbGxvPC9oMT4=",
          contentType: "text/html; charset=utf-8",
        },
      ],
    });

    expect(result).toEqual({ jwt: "completion-token" });
    expect(requests[0]?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/account-123/workers/assets/upload?base64=true",
    );
    expect(requests[0]?.init.method).toBe("POST");
    expect(requests[0]?.init.headers).toEqual({ Authorization: "Bearer upload-token" });
    expect(requests[0]?.init.body).toBeInstanceOf(FormData);
    const formData = requests[0]?.init.body as FormData;
    const uploadedFile = formData.get("hash-a");
    expect(uploadedFile).toBeInstanceOf(Blob);
    expect((uploadedFile as Blob).type).toBe("text/html; charset=utf-8");
  });

  it("updates the User Worker with asset metadata and platform-owned module", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const client = createCloudflareWfpClient({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch(requests, [{ success: true, result: {} }]),
    });

    await client.updateUserWorker({
      namespace: "gda-production",
      scriptName: "quiet-panda-1234abcd",
      metadata: {
        main_module: "index.js",
        compatibility_date: "2026-06-11",
        observability: { enabled: true },
        assets: { jwt: "completion-token" },
        bindings: [{ type: "assets", name: "ASSETS" }],
        tags: ["tenant:tenant-1"],
      },
    });

    expect(requests[0]?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/account-123/workers/dispatch/namespaces/gda-production/scripts/quiet-panda-1234abcd",
    );
    expect(requests[0]?.init.method).toBe("PUT");
    expect(requests[0]?.init.headers).toEqual({ Authorization: "Bearer api-token" });
    expect(requests[0]?.init.body).toBeInstanceOf(FormData);
  });

  it("publishes a module worker with the built module and D1 binding", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const client = createCloudflareWfpClient({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch(requests, [{ success: true, result: {} }]),
    });

    await client.updateUserWorkerModule({
      namespace: "gda-production",
      scriptName: "quiet-panda-1234abcd",
      metadata: {
        main_module: "_worker.js",
        compatibility_date: "2026-06-15",
        assets: {
          jwt: "completion-token",
          config: { not_found_handling: "single-page-application" },
        },
        bindings: [
          { type: "assets", name: "ASSETS" },
          { type: "d1", name: "DB", id: "db-uuid-123" },
        ],
        tags: ["tenant:tenant-1"],
      },
      modules: [
        {
          name: "_worker.js",
          bytes: new TextEncoder().encode("export default {};"),
          contentType: "application/javascript+module",
        },
      ],
    });

    expect(requests[0]?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/account-123/workers/dispatch/namespaces/gda-production/scripts/quiet-panda-1234abcd",
    );
    expect(requests[0]?.init.method).toBe("PUT");
    expect(requests[0]?.init.headers).toEqual({ Authorization: "Bearer api-token" });
    expect(requests[0]?.init.body).toBeInstanceOf(FormData);
    const formData = requests[0]?.init.body as FormData;
    const metadata = formData.get("metadata");
    expect(metadata).toBeInstanceOf(Blob);
    expect((metadata as Blob).type).toBe("application/json");
    const workerModule = formData.get("_worker.js");
    expect(workerModule).toBeInstanceOf(Blob);
    expect((workerModule as Blob).type).toBe("application/javascript+module");
  });

  it("deletes a User Worker from its dispatch namespace", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const client = createCloudflareWfpClient({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch(requests, [{ success: true, result: null }]),
    });

    await client.deleteUserScript({
      namespace: "gda-production",
      scriptName: "quiet-panda-1234abcd",
    });

    expect(requests[0]).toMatchObject({
      url: "https://api.cloudflare.com/client/v4/accounts/account-123/workers/dispatch/namespaces/gda-production/scripts/quiet-panda-1234abcd",
      init: {
        method: "DELETE",
        headers: { Authorization: "Bearer api-token" },
      },
    });
  });

  it("treats an already-missing User Worker as deleted", async () => {
    const client = createCloudflareWfpClient({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch([], [{ success: false }], { status: 404 }),
    });

    await expect(
      client.deleteUserScript({
        namespace: "gda-production",
        scriptName: "quiet-panda-1234abcd",
      }),
    ).resolves.toBeUndefined();
  });

  it("preserves Cloudflare API failure details", async () => {
    const client = createCloudflareWfpClient({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch(
        [],
        [
          {
            success: false,
            errors: [{ code: 10000, message: "Authentication error" }],
          },
        ],
        { status: 403 },
      ),
    });

    await expect(
      client.createAssetUploadSession({
        namespace: "gda-production",
        scriptName: "quiet-panda-1234abcd",
        manifest: { "/index.html": { hash: "hash-a", size: 12 } },
      }),
    ).rejects.toThrow("10000: Authentication error");
  });
});

function createJsonFetch(
  requests: Array<{ url: string; init: RequestInit }>,
  responses: unknown[],
  responseInit?: ResponseInit,
): typeof fetch {
  return async (input, init) => {
    if (typeof input !== "string" || init === undefined) {
      throw new Error("expected string fetch input and init");
    }

    requests.push({ url: input, init });
    const response = responses.shift();

    return Response.json(response ?? { success: true, result: {} }, responseInit);
  };
}
