import {
  artifactArchiveKey,
  type ArtifactArchive,
  type ArtifactStore,
} from "./artifact-store.js";

export type { ArtifactStore } from "./artifact-store.js";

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
      archives.set(artifactArchiveKey(input.artifactIdentity), cloneArchive(input.archive));
    },

    async get(input) {
      const archive = archives.get(artifactArchiveKey(input.artifactIdentity));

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
