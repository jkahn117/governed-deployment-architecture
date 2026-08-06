import type {
  ArtifactsCommit,
  ArtifactsContentRepo,
  ArtifactsTreeEntry,
} from "./artifacts-content.js";

/** Product facade for all runtime Artifacts repository operations. */
export interface ArtifactsManager {
  createRepository(
    name: string,
    options?: Parameters<Artifacts["create"]>[1],
  ): Promise<ArtifactsCreateRepoResult>;
  getRepository(name: string): Promise<ArtifactsRepo>;
  forkRepository(input: {
    sourceRepositoryName: string;
    targetRepositoryName: string;
    options?: Parameters<ArtifactsRepo["fork"]>[1];
  }): Promise<ArtifactsCreateRepoResult>;
  createRepositoryToken(input: {
    repositoryName: string;
    scope: "read" | "write";
    ttlSeconds: number;
  }): Promise<ArtifactsCreateTokenResult>;
  deleteRepository(name: string): Promise<boolean>;
  getRepositoryContent(name: string): Promise<ArtifactsContentRepo>;
  readLatestCommitSha(input: {
    repositoryName: string;
    branch: string;
  }): Promise<string | undefined>;
}

/** Creates an Artifacts facade backed directly by the generated binding. */
export function createArtifactsManager(input: { binding: Artifacts }): ArtifactsManager {
  return {
    createRepository(name, options) {
      return input.binding.create(name, options);
    },
    getRepository(name) {
      return input.binding.get(name);
    },
    async forkRepository(forkInput) {
      const sourceRepository = await input.binding.get(forkInput.sourceRepositoryName);
      return sourceRepository.fork(forkInput.targetRepositoryName, forkInput.options);
    },
    async createRepositoryToken(tokenInput) {
      const repository = await input.binding.get(tokenInput.repositoryName);
      return repository.createToken(tokenInput.scope, tokenInput.ttlSeconds);
    },
    deleteRepository(name) {
      return input.binding.delete(name);
    },
    async getRepositoryContent(name) {
      const repository = await input.binding.get(name);

      // Wrangler's generated ArtifactsRepo currently omits the binding's content
      // methods. The live RPC contract exposes them; call them directly without
      // runtime shape checks or a REST fallback.
      return repository as ArtifactsRepo & {
        readCommit(hash: string): Promise<ArtifactsCommit>;
        readTree(hash: string): Promise<ArtifactsTreeEntry[]>;
        readBlob(hash: string): Promise<unknown>;
      };
    },
    async readLatestCommitSha(logInput) {
      const repository = await input.binding.get(logInput.repositoryName);

      // Repository log is binding-native but not yet present in Wrangler's
      // generated ArtifactsRepo type. Invoke the known RPC method directly.
      const result = await (
        repository as ArtifactsRepo & {
          log(options: { ref: string; limit: number }): Promise<{
            commits: Array<{ id?: string; hash?: string }>;
          }>;
        }
      ).log({ ref: logInput.branch, limit: 1 });
      const head = result.commits[0];
      return head?.id ?? head?.hash;
    },
  };
}

/**
 * Resolves the runtime facade from the binding value read by compose.ts. The
 * binding is accepted as `unknown` and cast to `Artifacts` internally, mirroring the original
 * `getArtifactsBinding` accessor which read the binding via a raw cast (the
 * generated `Artifacts` type is a callable RPC stub that test doubles only
 * partially implement).
 */
export function resolveArtifactsManager(artifactsBinding: unknown): ArtifactsManager | undefined {
  if (artifactsBinding === undefined) {
    return undefined;
  }

  const binding = artifactsBinding as Artifacts;
  return createArtifactsManager({ binding });
}
