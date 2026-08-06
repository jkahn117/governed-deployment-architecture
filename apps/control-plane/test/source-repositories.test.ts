import type { App } from "@gda/contracts";
import { workerAppStarterTemplateId } from "@gda/template-registry";
import { describe, expect, it } from "vitest";

import {
  goldenTemplateRepositoryName,
  prepareSourceRepositoryForApp,
} from "../src/apps/source-repositories.js";
import { resolveArtifactsManager } from "../src/platforms/artifacts/artifacts-manager.js";

// Unit tests for the Artifacts source-repository boundary (ADR-0004). They use a
// fake ARTIFACTS binding so the fork-seeding path is exercised without a real
// account, complementing the local-placeholder path covered by the app tests.

const baselineCommitSha = "a".repeat(40);

// Minimal worker-app fixture; only the fields the boundary reads are meaningful.
function makeApp(overrides: Partial<App> = {}): App {
  return {
    id: "app-test",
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
    ...overrides,
  };
}

// Builds a fake ARTIFACTS binding whose golden repo handle records fork calls.
function makeFakeArtifacts() {
  const forkCalls: Array<{ name: string; options: Record<string, unknown> | undefined }> = [];
  let createCalled = false;
  const existingRepositoryName = "tenant-tenant-1-app-app-test";
  const existingRepositoryRemote = `https://acct.artifacts.cloudflare.net/git/gda/${existingRepositoryName}.git`;

  const goldenHandle = createCallableRepoHandle({
    name: goldenTemplateRepositoryName(workerAppStarterTemplateId),
    remote: "https://acct.artifacts.cloudflare.net/git/gda/template-worker-app-starter.git",
    fork: makeRpcMethod(async (name: string, options?: Record<string, unknown>) => {
      forkCalls.push({ name, options });
      return {
        id: "repo-forked",
        name,
        description: null,
        remote: `https://acct.artifacts.cloudflare.net/git/gda/${name}.git`,
        defaultBranch: "main",
        token: "fork-token",
        tokenExpiresAt: "2026-06-15T00:15:00.000Z",
      };
    }),
    log: makeRpcMethod(async () => ({ commits: [{ id: baselineCommitSha }] })),
  });

  // Existing repos are returned by Artifacts.get() as callable RPC stubs. This
  // regression fixture matches that shape so `isRecord` false-negatives cannot
  // quietly fall back to artifacts.local again.
  const existingHandle = createCallableRepoHandle({
    name: existingRepositoryName,
    remote: existingRepositoryRemote,
  });

  const artifacts = {
    create: async () => {
      createCalled = true;
      throw new Error("create() must not be called when forking a golden repo");
    },
    get: async (name: string) => {
      return name === existingRepositoryName ? existingHandle : goldenHandle;
    },
  };

  return {
    env: { ARTIFACTS: artifacts },
    forkCalls,
    existingRepositoryRemote,
    wasCreateCalled: () => createCalled,
  };
}

function createCallableRepoHandle(input: {
  name: string;
  remote: string;
  fork?: (name: string, options?: Record<string, unknown>) => Promise<unknown>;
  log?: () => Promise<unknown>;
}) {
  const handle = (() => undefined) as unknown as {
    name: string;
    remote: string;
    defaultBranch: string;
    fork?: (name: string, options?: Record<string, unknown>) => Promise<unknown>;
    log?: () => Promise<unknown>;
    info(): Promise<unknown>;
    createToken(scope: string, ttlSeconds: number): Promise<unknown>;
  };

  Object.defineProperties(handle, {
    name: { configurable: true, value: input.name },
    remote: { configurable: true, value: input.remote },
    defaultBranch: { configurable: true, value: "main" },
  });
  handle.createToken = makeRpcMethod(async (_scope: string, _ttlSeconds: number) => ({
    id: "token-resolved",
    plaintext: "resolved-token",
    scope: "write",
    expiresAt: "2026-06-15T00:15:00.000Z",
  }));
  handle.info = makeRpcMethod(async () => ({
    name: input.name,
    remote: input.remote,
    defaultBranch: "main",
  }));

  if (input.fork !== undefined) {
    handle.fork = input.fork;
  }

  if (input.log !== undefined) {
    handle.log = input.log;
  }

  return handle;
}

function makeRpcMethod<Args extends unknown[], Result>(
  method: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  Object.defineProperty(method, "call", {
    configurable: true,
    value: () => {
      throw new Error('The RPC receiver does not implement the method "call".');
    },
  });

  return method;
}

describe("prepareSourceRepositoryForApp (Artifacts fork path)", () => {
  it("seeds a new app repo by forking the golden template repo and records lineage", async () => {
    const appRecord = makeApp();
    const { env, forkCalls, wasCreateCalled } = makeFakeArtifacts();

    const prepared = await prepareSourceRepositoryForApp({
      appRecord,
      artifactsManager: resolveArtifactsManager(env.ARTIFACTS),
    });

    // Forked from the golden repo, not created empty.
    expect(wasCreateCalled()).toBe(false);
    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0]?.name).toBe(appRecord.projectName);

    expect(prepared.sourceRepository.repositoryName).toBe(appRecord.projectName);
    expect(prepared.sourceRepository.lineage).toEqual({
      templateRepositoryName: goldenTemplateRepositoryName(workerAppStarterTemplateId),
      baselineCommitSha,
    });
    expect(prepared.credential.password).toBe("fork-token");
  });

  it("resolves an already-prepared repo without forking again", async () => {
    const appRecord = makeApp({
      sourceRepository: {
        artifactsNamespace: "gda",
        repositoryName: "tenant-tenant-1-app-app-test",
        deployBranch: "main",
        gitRemoteUrl:
          "https://acct.artifacts.cloudflare.net/git/gda/tenant-tenant-1-app-app-test.git",
      },
    });
    const { env, existingRepositoryRemote, forkCalls } = makeFakeArtifacts();

    const prepared = await prepareSourceRepositoryForApp({
      appRecord,
      artifactsManager: resolveArtifactsManager(env.ARTIFACTS),
    });

    // Re-preparing an existing repo only mints a fresh token; no new fork.
    expect(forkCalls).toHaveLength(0);
    expect(prepared.sourceRepository.repositoryName).toBe("tenant-tenant-1-app-app-test");
    expect(prepared.sourceRepository.gitRemoteUrl).toBe(existingRepositoryRemote);
    expect(prepared.credential.password).toBe("resolved-token");
  });

  it("does not fall back to local placeholders when an Artifacts binding call fails", async () => {
    const appRecord = makeApp();
    const remoteError = Object.assign(new Error("remote Artifacts binding failed"), {
      remote: true,
    });

    await expect(
      prepareSourceRepositoryForApp({
        appRecord,
        artifactsManager: resolveArtifactsManager({
          create: async () => {
            throw new Error("create() must not be called when forking a golden repo");
          },
          get: async () => {
            throw remoteError;
          },
        }),
      }),
    ).rejects.toThrow("remote Artifacts binding failed");
  });

  it("surfaces a binding contract violation without a REST fallback", async () => {
    const appRecord = makeApp();
    const artifactsBinding = {
      get: async () => ({ name: "template-static-app-starter" }),
    };

    await expect(
      prepareSourceRepositoryForApp({
        appRecord,
        artifactsManager: resolveArtifactsManager(artifactsBinding),
      }),
    ).rejects.toThrow("sourceRepository.fork is not a function");
  });
});
