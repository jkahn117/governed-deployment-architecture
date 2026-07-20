import type { ArtifactIdentity } from "@gda/contracts";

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
  artifactIdentity: ArtifactIdentity;
  archive: ArtifactArchive;
};

export type ArtifactStoreGetInput = {
  artifactIdentity: ArtifactIdentity;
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

// Content-addressed object key. The manifest hash is the canonical artifact id.
export function artifactArchiveKey(artifactIdentity: ArtifactIdentity): string {
  return `artifacts/${artifactIdentity.manifestHash}.tar.gz`;
}
