import { describe, expect, it, vi } from "vitest";
import { createArtifactsManager } from "../src/platforms/artifacts/artifacts-manager.js";

// Manager seam tests prove binding-native Artifacts operations stay on the
// generated binding contract rather than gaining a REST fallback.
describe("ArtifactsManager", () => {
  it("delegates repository, token, and deletion operations directly to the binding", async () => {
    const createToken = vi.fn(async () => ({
      id: "token-1",
      plaintext: "repo-token",
      scope: "write" as const,
      expiresAt: "2026-07-29T00:15:00.000Z",
    }));
    const fork = vi.fn(async (name: string) => createResult(name));
    const repository = repositoryHandle({ createToken, fork });
    const binding = artifactsBinding(repository);
    const manager = createArtifactsManager({ binding });

    expect(await manager.getRepository("source-repo")).toBe(repository);
    expect(await manager.forkRepository({
      sourceRepositoryName: "template-repo",
      targetRepositoryName: "source-repo",
      options: { defaultBranchOnly: true },
    })).toEqual(createResult("source-repo"));
    expect(await manager.createRepositoryToken({
      repositoryName: "source-repo",
      scope: "write" as const,
      ttlSeconds: 900,
    })).toMatchObject({ plaintext: "repo-token" });
    expect(await manager.deleteRepository("source-repo")).toBe(true);

    expect(binding.get).toHaveBeenCalledWith("source-repo");
    expect(fork).toHaveBeenCalledWith("source-repo", { defaultBranchOnly: true });
    expect(createToken).toHaveBeenCalledWith("write", 900);
    expect(binding.delete).toHaveBeenCalledWith("source-repo");
  });

  it("reads repository content through the binding-backed facade", async () => {
    const readCommit = vi.fn(async () => ({ hash: "commit", treeHash: "tree" }));
    const readTree = vi.fn(async () => [{ name: "index.ts", mode: "100644", hash: "blob", type: "blob" }]);
    const readBlob = vi.fn(async () => new Blob(["contents"]));
    const repository = Object.assign(repositoryHandle(), { readCommit, readTree, readBlob });
    const manager = createArtifactsManager({ binding: artifactsBinding(repository) });
    const content = await manager.getRepositoryContent("source-repo");

    await expect(content.readCommit("commit")).resolves.toEqual({ hash: "commit", treeHash: "tree" });
    await expect(content.readTree("tree")).resolves.toHaveLength(1);
    await expect(content.readBlob("blob")).resolves.toBeInstanceOf(Blob);
  });

  it("composes push-subscription lifecycle without exposing REST configuration", async () => {
    const ensureArtifactsRepoPushSubscription = vi.fn(async () => undefined);
    const deleteArtifactsRepoPushSubscription = vi.fn(async () => undefined);
    const manager = createArtifactsManager({
      binding: artifactsBinding(repositoryHandle()),
      pushQueueName: "artifacts-push-events",
      eventSubscriptions: {
        ensureArtifactsRepoPushSubscription,
        deleteArtifactsRepoPushSubscription,
      },
    });

    await manager.ensureRepositoryPushSubscription({
      namespace: "gda",
      repositoryName: "source-repo",
    });
    await manager.deleteRepositoryPushSubscription({ repositoryName: "source-repo" });

    expect(ensureArtifactsRepoPushSubscription).toHaveBeenCalledWith({
      namespace: "gda",
      repositoryName: "source-repo",
      queueName: "artifacts-push-events",
    });
    expect(deleteArtifactsRepoPushSubscription).toHaveBeenCalledWith({
      repositoryName: "source-repo",
    });
  });
});

function artifactsBinding(repository: ArtifactsRepo): Artifacts & {
  get: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
} {
  return {
    create: vi.fn(async (name: string) => createResult(name)),
    get: vi.fn(async () => repository),
    import: vi.fn(async ({ target }: Parameters<Artifacts["import"]>[0]) => createResult(target.name)),
    list: vi.fn(async () => ({ repos: [], total: 0 })),
    delete: vi.fn(async () => true),
  };
}

function repositoryHandle(overrides: Partial<ArtifactsRepo> = {}): ArtifactsRepo {
  return {
    id: "repo-1",
    name: "source-repo",
    description: null,
    defaultBranch: "main",
    createdAt: "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
    lastPushAt: null,
    source: null,
    readOnly: false,
    remote: "https://example.invalid/source-repo.git",
    createToken: vi.fn(async () => ({
      id: "token-1",
      plaintext: "repo-token",
      scope: "write" as const,
      expiresAt: "2026-07-29T00:15:00.000Z",
    })),
    listTokens: vi.fn(async () => ({ tokens: [], total: 0 })),
    revokeToken: vi.fn(async () => true),
    fork: vi.fn(async (name: string) => createResult(name)),
    ...overrides,
  };
}

function createResult(name: string): ArtifactsCreateRepoResult {
  return {
    id: "repo-2",
    name,
    description: null,
    defaultBranch: "main",
    remote: `https://example.invalid/${name}.git`,
    token: "initial-token",
    tokenExpiresAt: "2026-07-29T00:15:00.000Z",
  };
}
