import {
  artifactArchiveKey,
  type ArtifactStore,
} from "./artifact-store.js";

/**
 * R2-backed ArtifactStore adapter.
 *
 * R2 is the prototype store for built dist archives because the bytes must
 * outlive the build sandbox and be retrievable later for rollback/redeploy.
 */
export function createR2ArtifactStore(bucket: Pick<R2Bucket, "get" | "put">): ArtifactStore {
  return {
    async put(input) {
      await bucket.put(artifactArchiveKey(input.artifactIdentity), input.archive.bytes, {
        httpMetadata: { contentType: input.archive.contentType },
      });
    },

    async get(input) {
      const object = await bucket.get(artifactArchiveKey(input.artifactIdentity));

      if (object === null) {
        return undefined;
      }

      return {
        contentType: "application/gzip",
        bytes: new Uint8Array(await object.arrayBuffer()),
      };
    },
  };
}
