import type { App } from "@gda/contracts";
import { workerAppStarterTemplateId } from "@gda/template-registry";
import { describe, expect, it } from "vitest";

import {
  getAppDeploymentInstructions,
  prepareSourceRepository,
} from "../src/apps/application-manager.js";
import { compose } from "../src/compose.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

describe("prepareSourceRepository sequencing", () => {
  it("reuses durable repository coordinates on prepare retry", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const appRecord = makeApp();
    const artifacts = makeArtifactsBinding();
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

    expect((await prepareSourceRepository(input)).status).toBe(200);
    expect((await prepareSourceRepository(input)).status).toBe(200);
    expect(artifacts.forkCalls).toBe(1);
    expect(artifacts.existingRepositoryReads).toBe(1);
    expect(
      (await repository.getApp(appRecord.id))?.sourceRepository?.preparationReadyAt,
    ).toBeDefined();
  });

  it("resolves an already-prepared app by durable coordinates without re-forking", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const preparedAt = "2026-06-15T01:00:00.000Z";
    const appRecord = makeApp();
    appRecord.sourceRepository = {
      artifactsNamespace: "gda",
      repositoryName: "quiet-river-12345678",
      deployBranch: "main",
      gitRemoteUrl: "https://acct.artifacts.cloudflare.net/git/gda/quiet-river-12345678.git",
      lineage: {
        templateRepositoryName: "template-worker-app-starter",
        baselineCommitSha: "b".repeat(40),
      },
      preparationReadyAt: preparedAt,
    };
    const artifacts = makeArtifactsBinding();
    await repository.saveApp(appRecord);

    const services = await compose(makeEnvironment(artifacts.binding));
    if (services === undefined) {
      throw new Error("compose returned undefined");
    }

    const instructions = await getAppDeploymentInstructions({
      repository,
      caller: { tenantId: appRecord.tenantId, actorId: "actor-1" },
      request: { appId: appRecord.id },
      services,
    });

    expect(instructions.status).toBe(200);
    expect(instructions.body).toMatchObject({
      needsSourceRepositoryPreparation: false,
      sourceRepository: {
        repositoryName: "quiet-river-12345678",
        preparationReadyAt: preparedAt,
        lineage: {
          templateRepositoryName: "template-worker-app-starter",
          baselineCommitSha: "b".repeat(40),
        },
      },
    });
    expect(artifacts.forkCalls).toBe(0);
  });
});

function makeEnvironment(artifacts: Artifacts): Record<string, unknown> {
  return {
    CONTROL_PLANE_ACCOUNT_ID: "account-123",
    CONTROL_PLANE_API_TOKEN: "token-123",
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
