import type { ArtifactIdentity } from "@gda/contracts";

/**
 * Built-output archive storage port and adapters.
 *
 * Owns durable storage of built artifact archives after a canonical build
 * succeeds and before the serving runtime deploys them.
 *
 * Does not own:
 * - Source repository operations; see `apps/source-repositories.ts` and
 *   `artifacts/artifacts-gateway.ts`.
 * - Build execution and artifact contract validation; see `builds/build-phase.ts`.
 * - Deploy publishing; see `deploy/`.
 */

/**
 * Artifact archive persisted after a canonical build.
 *
 * The archive contains the built static output bytes. It is intentionally kept
 * outside Workflow step return values so durable Workflow checkpoints only carry
 * the content address (`manifestHash`), not the deployable payload.
 */
export type ArtifactArchive = {
  contentType: "application/gzip";
  bytes: Uint8Array;
};

export type ArtifactStorePutInput = {
  appId: string;
  artifactIdentity: ArtifactIdentity;
  archive: ArtifactArchive;
};

export type ArtifactStoreGetInput = {
  appId: string;
  artifactIdentity: ArtifactIdentity;
};

export type DeleteAppArchivesInput = {
  appId: string;
  retainManifestHash?: string;
  // Legacy global keys are supplied only after repository-level ownership checks.
  legacyManifestHashes?: string[];
};

export type DeleteAppArchivesResult = {
  deleted: number;
};

/**
 * Storage port for built artifact archives.
 *
 * The BuildRunner owns execution only; this port owns durable bytes. R2 backs it
 * in Workers, while tests/smoke use an in-memory implementation.
 */
export interface ArtifactStore {
  put(input: ArtifactStorePutInput): Promise<void>;
  get(input: ArtifactStoreGetInput): Promise<ArtifactArchive | undefined>;
}

/** Archive-cleanup port that retains at most one explicitly selected artifact. */
export interface ArtifactArchiveDeleter {
  deleteAppArchives(input: DeleteAppArchivesInput): Promise<DeleteAppArchivesResult>;
}

// --- Key helpers ---

// App ownership is encoded into every key so cleanup cannot cross app boundaries.
export function artifactArchivePrefix(appId: string): string {
  if (appId.trim() === "") {
    throw new Error("artifact archive appId must be a non-empty string");
  }

  return `apps/${encodeURIComponent(appId)}/artifacts/`;
}

export function artifactArchiveKey(appId: string, artifactIdentity: ArtifactIdentity): string {
  return `${artifactArchivePrefix(appId)}${encodeURIComponent(artifactIdentity.manifestHash)}.tar.gz`;
}

/** Key used before archives were namespaced by app id. */
export function legacyArtifactArchiveKey(manifestHash: string): string {
  return `artifacts/${encodeURIComponent(manifestHash)}.tar.gz`;
}

// --- R2 adapter ---

/**
 * R2-backed ArtifactStore adapter.
 *
 * R2 is the prototype store for built dist archives because the bytes must
 * outlive the build sandbox and be retrievable later for rollback/redeploy.
 */
export function createR2ArtifactStore(
  bucket: Pick<R2Bucket, "delete" | "get" | "list" | "put">,
): ArtifactStore & ArtifactArchiveDeleter {
  return {
    async put(input) {
      await bucket.put(artifactArchiveKey(input.appId, input.artifactIdentity), input.archive.bytes, {
        httpMetadata: { contentType: input.archive.contentType },
      });
    },

    async get(input) {
      const object = await bucket.get(artifactArchiveKey(input.appId, input.artifactIdentity))
        ?? await bucket.get(legacyArtifactArchiveKey(input.artifactIdentity.manifestHash));

      if (object === null) {
        return undefined;
      }

      return {
        contentType: "application/gzip",
        bytes: new Uint8Array(await object.arrayBuffer()),
      };
    },

    async deleteAppArchives(input) {
      const prefix = artifactArchivePrefix(input.appId);
      const retainedKey = input.retainManifestHash === undefined
        ? undefined
        : `${prefix}${encodeURIComponent(input.retainManifestHash)}.tar.gz`;
      const keysToDelete: string[] = [];
      let cursor: string | undefined;

      do {
        const page = await bucket.list({
          prefix,
          ...(cursor !== undefined ? { cursor } : {}),
        });

        keysToDelete.push(
          ...page.objects
            .map((object) => object.key)
            .filter((key) => key !== retainedKey),
        );

        if (page.truncated && page.cursor === undefined) {
          throw new Error("R2 artifact archive listing was truncated without a cursor");
        }

        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor !== undefined);

      for (let offset = 0; offset < keysToDelete.length; offset += 1000) {
        await bucket.delete(keysToDelete.slice(offset, offset + 1000));
      }

      const legacyKeys = (input.legacyManifestHashes ?? [])
        .filter((manifestHash) => manifestHash !== input.retainManifestHash)
        .map(legacyArtifactArchiveKey);
      for (let offset = 0; offset < legacyKeys.length; offset += 1000) {
        await bucket.delete(legacyKeys.slice(offset, offset + 1000));
      }

      return { deleted: keysToDelete.length + legacyKeys.length };
    },
  };
}

// --- In-memory stub ---

/**
 * In-memory ArtifactStore for Node tests, smoke, and binding-absent prototype dev.
 *
 * SHIM(artifact-store-memory): this proves the dist archive handoff without an R2
 * bucket. It is isolate-local and should be replaced by R2 for real Worker runs.
 */
export function createInMemoryArtifactStore(): ArtifactStore {
  const archives = new Map<string, ArtifactArchive>();

  return {
    async put(input) {
      archives.set(artifactArchiveKey(input.appId, input.artifactIdentity), cloneArchive(input.archive));
    },

    async get(input) {
      const archive = archives.get(artifactArchiveKey(input.appId, input.artifactIdentity));

      return archive === undefined ? undefined : cloneArchive(archive);
    },
  };
}

// Clone archive bytes so tests cannot mutate stored prototype state by reference.
function cloneArchive(archive: ArtifactArchive): ArtifactArchive {
  return {
    contentType: archive.contentType,
    bytes: new Uint8Array(archive.bytes),
  };
}

// --- Environment resolver ---

// Singleton fallback keeps the build and promotion phases connected in the same
// local isolate when no R2 bucket binding is configured.
const inMemoryArtifactStore = createInMemoryArtifactStore();

// R2 bucket binding for built artifact archives, optional until wrangler config
// explicitly provisions it for the prototype environment.
export type ArtifactArchiveBucket = Pick<R2Bucket, "delete" | "get" | "list" | "put">;

/**
 * Selects the ArtifactStore for the current environment.
 *
 * R2 is the durable prototype path. The in-memory fallback is for Node tests,
 * smoke, and binding-absent local exploration only. Receives the resolved R2
 * bucket directly (compose.ts reads the binding); no env access here.
 */
export function createArtifactStore(bucket?: ArtifactArchiveBucket): ArtifactStore {
  if (bucket !== undefined) {
    return createR2ArtifactStore(bucket);
  }

  return inMemoryArtifactStore;
}
