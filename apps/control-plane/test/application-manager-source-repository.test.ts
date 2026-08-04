import { describe, expect, it, vi } from "vitest";
import { workerAppStarterTemplateId } from "@gda/template-registry";

import {
  getAppDeploymentInstructions,
  prepareSourceRepository,
} from "../src/apps/application-manager.js";
import { compose } from "../src/compose.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";
import type { App } from "@gda/contracts";

// Covers the readiness boundary that HTTP-level tests cannot observe: durable
// coordinates must precede confirmed event wiring, and failed wiring must remain
// visible and retryable without creating a second repository.

describe("prepareSourceRepository sequencing", () => {
  it("saves the prepared repository before ensuring the Artifacts subscription, inline", async () => {
    const originalFetch = globalThis.fetch;
    const repository = createInMemoryControlPlaneRepository();
    const appRecord = makeApp();
    const fetchMock = vi.fn(async () => {
      const savedApp = await repository.getApp(appRecord.id);

      // The wiring must observe the already-saved source coordinates, proving the
      // durable write happens before the subscription side effect runs.
      expect(savedApp?.sourceRepository?.repositoryName).toBe(appRecord.projectName);

      return jsonResponse({
        success: true,
        result: [{ queue_id: "queue-123", queue_name: "gda-artifacts-push-events" }],
      });
    }) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    try {
      await repository.saveApp(appRecord);

      const env = {
        CONTROL_PLANE_ACCOUNT_ID: "account-123",
        CONTROL_PLANE_API_TOKEN: "token-123",
        ARTIFACTS_PUSH_QUEUE_NAME: "gda-artifacts-push-events",
        ARTIFACTS: {
          async get(_repositoryName: string) {
            return {
              async fork(name: string) {
                return {
                  id: "repo-forked",
                  name,
                  description: null,
                  remote: `https://acct.artifacts.cloudflare.net/git/gda/${name}.git`,
                  defaultBranch: "main",
                  token: "fork-token",
                  tokenExpiresAt: "2026-06-15T00:15:00.000Z",
                };
              },
              async log() {
                return { commits: [{ id: "a".repeat(40) }] };
              },
            };
          },
          async create() {
            throw new Error("create() must not be called");
          },
        },
      };
      const services = await compose(env);
      if (services === undefined) {
        throw new Error("compose returned undefined");
      }

      const result = await prepareSourceRepository({
        repository,
        caller: { tenantId: appRecord.tenantId, actorId: "actor-1" },
        request: { appId: appRecord.id },
        services,
      });

      expect(result.status).toBe(200);
      // The subscription wiring is awaited inline, so by the time prepare returns
      // the account REST calls have already been made (no waitUntil deferral).
      expect(fetchMock).toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reports subscription failure as retryable after saving repository coordinates", async () => {
    const originalFetch = globalThis.fetch;
    const repository = createInMemoryControlPlaneRepository();
    const appRecord = makeApp();
    const artifacts = makeArtifactsBinding();
    let requestCount = 0;
    const fetchMock = vi.fn(async () => {
      requestCount += 1;

      if (requestCount === 1) {
        return jsonResponse({
          success: true,
          result: [{ queue_id: "queue-123", queue_name: "gda-artifacts-push-events" }],
        });
      }

      if (requestCount === 2) {
        return jsonResponse({ success: true, result: [] });
      }

      return jsonResponse({
        success: false,
        errors: [{ code: 1000, message: "subscription unavailable" }],
      }, 503);
    }) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    try {
      await repository.saveApp(appRecord);

      const services = await compose(makeEnvironment(artifacts.binding));
      if (services === undefined) {
        throw new Error("compose returned undefined");
      }

      const result = await prepareSourceRepository({
        repository,
        caller: { tenantId: appRecord.tenantId, actorId: "actor-1" },
        request: { appId: appRecord.id },
        services,
      });

      expect(result).toMatchObject({
        status: 503,
        body: {
          error: {
            message: "source repository Git push wiring failed; retry prepareSourceRepository",
            retryable: true,
          },
        },
      });
      expect((await repository.getApp(appRecord.id))?.sourceRepository?.repositoryName).toBe(
        appRecord.projectName,
      );
      const instructionsServices = await compose({});
      if (instructionsServices === undefined) {
        throw new Error("compose returned undefined");
      }
      const instructions = await getAppDeploymentInstructions({
        repository,
        caller: { tenantId: appRecord.tenantId, actorId: "actor-1" },
        request: { appId: appRecord.id },
        services: instructionsServices,
      });
      expect(instructions.body).toMatchObject({ needsSourceRepositoryPreparation: true });
      expect(artifacts.forkCalls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reuses durable repository coordinates and completes wiring on retry", async () => {
    const originalFetch = globalThis.fetch;
    const repository = createInMemoryControlPlaneRepository();
    const appRecord = makeApp();
    const artifacts = makeArtifactsBinding();
    let requestCount = 0;
    const fetchMock = vi.fn(async () => {
      requestCount += 1;
      const requestWithinAttempt = ((requestCount - 1) % 3) + 1;

      if (requestWithinAttempt === 1) {
        return jsonResponse({
          success: true,
          result: [{ queue_id: "queue-123", queue_name: "gda-artifacts-push-events" }],
        });
      }

      if (requestWithinAttempt === 2) {
        return jsonResponse({ success: true, result: [] });
      }

      return requestCount === 3
        ? jsonResponse({ success: false, errors: [{ message: "temporary failure" }] }, 503)
        : jsonResponse({ success: true, result: { id: "subscription-123" } });
    }) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    try {
      await repository.saveApp(appRecord);
      const services = await compose(makeEnvironment(artifacts.binding));
      if (services === undefined) {
        throw new Error("compose returned undefined");
      }
      const input = {
        repository,
        caller: { tenantId: appRecord.tenantId, actorId: "actor-1" },
        request: { appId: appRecord.id },
        services,
      };

      expect((await prepareSourceRepository(input)).status).toBe(503);
      const retryResult = await prepareSourceRepository(input);

      expect(retryResult.status).toBe(200);
      expect(artifacts.forkCalls).toBe(1);
      expect(artifacts.existingRepositoryReads).toBe(1);
      expect((await repository.getApp(appRecord.id))?.sourceRepository?.repositoryName).toBe(
        appRecord.projectName,
      );
      expect(
        (await repository.getApp(appRecord.id))?.sourceRepository?.preparationReadyAt,
      ).toBeDefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

function makeEnvironment(artifacts: Artifacts): Record<string, unknown> {
  return {
    CONTROL_PLANE_ACCOUNT_ID: "account-123",
    CONTROL_PLANE_API_TOKEN: "token-123",
    ARTIFACTS_PUSH_QUEUE_NAME: "gda-artifacts-push-events",
    ARTIFACTS: artifacts,
  };
}

function makeArtifactsBinding(): {
  binding: Artifacts;
  forkCalls: number;
  existingRepositoryReads: number;
} {
  const state = {
    forkCalls: 0,
    existingRepositoryReads: 0,
  };
  const repositoryName = "quiet-river-12345678";
  const repositoryInfo = {
    id: "repo-123",
    name: repositoryName,
    description: null,
    defaultBranch: "main",
    createdAt: "2026-06-15T00:00:00.000Z",
    updatedAt: "2026-06-15T00:00:00.000Z",
    lastPushAt: null,
    source: null,
    readOnly: false,
    remote: `https://acct.artifacts.cloudflare.net/git/gda/${repositoryName}.git`,
  };
  const existingRepository: ArtifactsRepo = {
    ...repositoryInfo,
    async createToken() {
      return {
        id: "token-2",
        plaintext: "retry-token",
        scope: "write",
        expiresAt: "2026-06-15T00:15:00.000Z",
      };
    },
    async listTokens() {
      return { tokens: [], total: 0 };
    },
    async revokeToken() {
      return true;
    },
    async fork() {
      throw new Error("an existing repository must not be forked");
    },
  };
  const goldenRepository = Object.assign(
    {
      ...repositoryInfo,
      name: "template-worker-app-starter",
      async createToken() {
        throw new Error("the golden repository must not mint a token");
      },
      async listTokens() {
        return { tokens: [], total: 0 };
      },
      async revokeToken() {
        return true;
      },
      async fork(name: string) {
        state.forkCalls += 1;
        return {
          id: "repo-123",
          name,
          description: null,
          defaultBranch: "main",
          remote: `https://acct.artifacts.cloudflare.net/git/gda/${name}.git`,
          token: "fork-token",
          tokenExpiresAt: "2026-06-15T00:15:00.000Z",
        };
      },
    } satisfies ArtifactsRepo,
    {
      async log() {
        return { commits: [{ id: "a".repeat(40) }] };
      },
    },
  );
  const binding: Artifacts = {
    async create() {
      throw new Error("create() must not be called");
    },
    async get(name: string) {
      if (name === repositoryName) {
        state.existingRepositoryReads += 1;
        return existingRepository;
      }

      return goldenRepository;
    },
    async import() {
      throw new Error("import() must not be called");
    },
    async list() {
      return { repos: [], total: 0 };
    },
    async delete() {
      throw new Error("delete() must not be called");
    },
  };

  return {
    binding,
    get forkCalls() {
      return state.forkCalls;
    },
    get existingRepositoryReads() {
      return state.existingRepositoryReads;
    },
  };
}

function makeApp(): App {
  return {
    id: "app-sequence-test",
    tenantId: "tenant-1",
    slug: "catalog",
    name: "Catalog",
    projectName: "quiet-river-12345678",
    templateId: workerAppStarterTemplateId,
    templateVersionId: `${workerAppStarterTemplateId}@0.1.0`,
    platformHostname: "catalog.apps.gda.local",
    status: "active",
    capabilityGrants: [],
    createdAt: "2026-06-15T00:00:00.000Z",
    updatedAt: "2026-06-15T00:00:00.000Z",
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
