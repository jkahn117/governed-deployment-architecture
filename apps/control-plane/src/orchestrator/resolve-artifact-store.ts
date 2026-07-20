import type { ArtifactStore } from "../built-artifacts/artifact-store.js";
import { createInMemoryArtifactStore } from "../built-artifacts/in-memory-artifact-store.js";
import { createR2ArtifactStore } from "../built-artifacts/r2-artifact-store.js";
import { getArtifactArchiveBucket } from "../bindings.js";

// Singleton fallback keeps the build and promotion phases connected in the same
// local isolate when no R2 bucket binding is configured.
const inMemoryArtifactStore = createInMemoryArtifactStore();

/**
 * Selects the ArtifactStore for the current environment.
 *
 * R2 is the durable prototype path. The in-memory fallback is for Node tests,
 * smoke, and binding-absent local exploration only.
 */
export function resolveArtifactStore(env: unknown): ArtifactStore {
  const bucket = getArtifactArchiveBucket(env);

  if (bucket !== undefined) {
    return createR2ArtifactStore(bucket);
  }

  return inMemoryArtifactStore;
}
