import { describe, expect, it } from "vitest";

import {
  createCloudflareD1Deprovisioner,
  createCloudflareD1Provisioner,
} from "../src/platforms/d1-provisioner.js";

describe("CloudflareD1Provisioner", () => {
  it("creates an app-scoped database and returns its uuid", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const provisioner = createCloudflareD1Provisioner({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch(requests, [
        { success: true, result: { uuid: "db-uuid-123", name: "gda-catalog" } },
      ]),
    });

    const result = await provisioner.provision({
      appId: "app-1",
      tenantId: "tenant-1",
      appSlug: "catalog",
    });

    expect(result).toEqual({ databaseId: "db-uuid-123" });
    expect(requests[0]?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/account-123/d1/database",
    );
    expect(requests[0]?.init.method).toBe("POST");
    expect(requests[0]?.init.headers).toMatchObject({ Authorization: "Bearer api-token" });
    expect(requests[0]?.init.body).toBe(JSON.stringify({ name: "gda-catalog" }));
  });

  it("surfaces Cloudflare API failure details", async () => {
    const provisioner = createCloudflareD1Provisioner({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch(
        [],
        [{ success: false, errors: [{ code: 7400, message: "quota exceeded" }] }],
        { status: 403 },
      ),
    });

    await expect(
      provisioner.provision({ appId: "app-1", tenantId: "tenant-1", appSlug: "catalog" }),
    ).rejects.toThrow("7400: quota exceeded");
  });

  it("throws when the response is missing result.uuid", async () => {
    const provisioner = createCloudflareD1Provisioner({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch([], [{ success: true, result: {} }]),
    });

    await expect(
      provisioner.provision({ appId: "app-1", tenantId: "tenant-1", appSlug: "catalog" }),
    ).rejects.toThrow("missing result.uuid");
  });
});

describe("CloudflareD1Deprovisioner", () => {
  it("deletes the provisioned database by id", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const deprovisioner = createCloudflareD1Deprovisioner({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch(requests, [{ success: true, result: null }]),
    });

    await deprovisioner.deprovision({ databaseId: "db-uuid-123" });

    expect(requests[0]).toMatchObject({
      url: "https://api.cloudflare.com/client/v4/accounts/account-123/d1/database/db-uuid-123",
      init: {
        method: "DELETE",
        headers: { Authorization: "Bearer api-token" },
      },
    });
  });

  it("treats an already-missing database as deprovisioned", async () => {
    const deprovisioner = createCloudflareD1Deprovisioner({
      accountId: "account-123",
      apiToken: "api-token",
      fetcher: createJsonFetch([], [{ success: false }], { status: 404 }),
    });

    await expect(deprovisioner.deprovision({ databaseId: "db-uuid-123" }))
      .resolves.toBeUndefined();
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
