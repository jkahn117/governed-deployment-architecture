import type {
  WfpAssetFile,
  WfpAssetManifest,
  WfpCreateAssetUploadSessionInput,
  WfpUploadAssetBucketInput,
} from "./wfp-deployer.js";

/**
 * Shared Workers Assets publish helper for WFP deploy adapters.
 *
 * Both assets-only and worker-app deploys use the same upload-session and bucket
 * flow. Keeping it here avoids drift in manifest path normalization, hashing,
 * content-type selection, and JWT rollover handling.
 */

export type WfpAssetUploadClient = {
  createAssetUploadSession(
    input: WfpCreateAssetUploadSessionInput,
  ): Promise<{ jwt: string; buckets?: string[][] }>;
  uploadAssetBucket(input: WfpUploadAssetBucketInput): Promise<{ jwt?: string }>;
};

export type WfpAssetPublishResult = {
  manifest: WfpAssetManifest;
  assetJwt: string;
};

type WfpAssetManifestEntry = {
  assetFile: WfpAssetFile;
  normalizedPath: string;
  hash: string;
};

export async function publishWfpAssets(input: {
  wfpClient: WfpAssetUploadClient;
  namespace: string;
  scriptName: string;
  assetFiles: WfpAssetFile[];
  hashAsset?: (input: WfpAssetFile) => string | Promise<string>;
}): Promise<WfpAssetPublishResult> {
  const manifestEntries = await Promise.all(
    input.assetFiles.map(async (assetFile) => ({
      assetFile,
      normalizedPath: normalizeAssetPath(assetFile.path),
      hash: await (input.hashAsset ?? hashAssetFile)(assetFile),
    })),
  );
  const manifest = createAssetManifest(manifestEntries);
  const uploadSession = await input.wfpClient.createAssetUploadSession({
    namespace: input.namespace,
    scriptName: input.scriptName,
    manifest,
  });
  let assetJwt = uploadSession.jwt;

  for (const bucket of uploadSession.buckets ?? []) {
    const uploadResult = await input.wfpClient.uploadAssetBucket({
      jwt: assetJwt,
      files: bucket.map((hash) => {
        const entry = findAssetBytesByHash(manifestEntries, hash);

        return {
          hash,
          base64: encodeBase64(entry.assetFile.bytes),
          contentType: contentTypeForAsset(entry.normalizedPath),
        };
      }),
    });

    assetJwt = uploadResult.jwt ?? assetJwt;
  }

  return { manifest, assetJwt };
}

function createAssetManifest(entries: WfpAssetManifestEntry[]): WfpAssetManifest {
  return Object.fromEntries(
    entries.map((entry) => [
      entry.normalizedPath,
      { hash: entry.hash, size: entry.assetFile.bytes.byteLength },
    ]),
  );
}

function normalizeAssetPath(path: string): string {
  return `/${path.replace(/^\/+/, "")}`;
}

function findAssetBytesByHash(
  entries: WfpAssetManifestEntry[],
  hash: string,
): WfpAssetManifestEntry {
  const entry = entries.find((candidate) => candidate.hash === hash);

  if (entry === undefined) {
    throw new Error(`asset upload bucket referenced unknown hash: ${hash}`);
  }

  return entry;
}

function contentTypeForAsset(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";

  return "application/null";
}

async function hashAssetFile(input: WfpAssetFile): Promise<string> {
  const digestInput = input.bytes.buffer.slice(
    input.bytes.byteOffset,
    input.bytes.byteOffset + input.bytes.byteLength,
  ) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", digestInput);

  return Array.from(new Uint8Array(digest))
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}
