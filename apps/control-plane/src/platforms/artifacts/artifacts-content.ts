/**
 * Shared Artifacts content-read result types and blob decoding.
 *
 * ArtifactsManager owns the temporary typed bridge to binding content methods;
 * this module contains no binding resolution or management fallback.
 */
/** Commit object returned by repo.readCommit(hash). */
export type ArtifactsCommit = {
  hash: string;
  treeHash: string;
};

/** One entry from repo.readTree(treeHash). */
export type ArtifactsTreeEntry = {
  name: string;
  mode: string;
  hash: string;
  type: "blob" | "tree" | string;
};

/**
 * Content methods present on the live Artifacts repo RPC stub.
 * Not yet in generated worker-configuration.d.ts (wrangler 4.111).
 */
export type ArtifactsContentRepo = {
  readCommit(hash: string): Promise<ArtifactsCommit>;
  readTree(hash: string): Promise<ArtifactsTreeEntry[]>;
  readBlob(hash: string): Promise<unknown>;
};

/** Decodes a readBlob result into UTF-8 text, binary, or missing. */
export async function decodeArtifactsBlob(
  value: unknown,
  maxBytes: number,
): Promise<
  | { kind: "missing" }
  | { kind: "binary" }
  | { kind: "text"; contents: string; truncated: boolean }
> {
  if (value === null || value === undefined) {
    return { kind: "missing" };
  }

  // Live Artifacts binding returns a Web Blob (has text/arrayBuffer/bytes).
  const bytes = await coerceBlobToBytes(value);
  if (bytes === undefined) {
    return { kind: "missing" };
  }

  // Null-byte probe on a small prefix.
  const probeEnd = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < probeEnd; i += 1) {
    if (bytes[i] === 0) {
      return { kind: "binary" };
    }
  }

  const truncated = bytes.byteLength > maxBytes;
  const slice = truncated ? bytes.subarray(0, maxBytes) : bytes;
  return {
    kind: "text",
    contents: new TextDecoder("utf-8", { fatal: false }).decode(slice),
    truncated,
  };
}

// Coerces Blob / ArrayBuffer / TypedArray / string into raw bytes.
async function coerceBlobToBytes(value: unknown): Promise<Uint8Array | undefined> {
  if (typeof value === "string") {
    return new TextEncoder().encode(value);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }

  // Web Blob from the Artifacts RPC stub (constructor name "Blob").
  if (
    typeof value === "object"
    && value !== null
    && typeof (value as { arrayBuffer?: unknown }).arrayBuffer === "function"
  ) {
    const buffer = await (value as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer();
    return new Uint8Array(buffer);
  }

  return undefined;
}
