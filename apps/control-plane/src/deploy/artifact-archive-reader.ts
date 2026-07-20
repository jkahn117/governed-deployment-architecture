import type { ArtifactArchive } from "../built-artifacts/artifact-store.js";
import type { WfpAssetFile } from "./wfp-deployer.js";

const TAR_BLOCK_SIZE = 512;

/**
 * Expands the Sandbox build artifact archive into static asset files.
 *
 * The Sandbox runner writes `tar -czf - .`; the WFP deployer needs individual
 * files for the Workers Assets upload-session flow. This reader intentionally
 * supports the prototype archive shape only: gzip-compressed ustar file entries.
 */
export async function readTarGzipArtifactArchive(
  archive: ArtifactArchive,
): Promise<WfpAssetFile[]> {
  const tarBytes = await gunzip(archive.bytes);

  return readTarFiles(tarBytes);
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const blobBytes = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const stream = new Blob([blobBytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const response = new Response(stream);

  return new Uint8Array(await response.arrayBuffer());
}

function readTarFiles(bytes: Uint8Array): WfpAssetFile[] {
  const files: WfpAssetFile[] = [];
  let offset = 0;

  while (offset + TAR_BLOCK_SIZE <= bytes.byteLength) {
    const header = bytes.subarray(offset, offset + TAR_BLOCK_SIZE);

    if (isEmptyBlock(header)) {
      break;
    }

    const name = readNullTerminatedString(header, 0, 100);
    const prefix = readNullTerminatedString(header, 345, 155);
    const size = readOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const path = normalizeTarPath(prefix.length > 0 ? `${prefix}/${name}` : name);
    const dataStart = offset + TAR_BLOCK_SIZE;
    const dataEnd = dataStart + size;

    if (dataEnd > bytes.byteLength) {
      throw new Error(`artifact archive tar entry exceeds archive size: ${path}`);
    }

    if (typeFlag === "0" || typeFlag === "\0") {
      files.push({ path, bytes: bytes.slice(dataStart, dataEnd) });
    }

    offset = dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
  }

  return files;
}

function isEmptyBlock(block: Uint8Array): boolean {
  return block.every((byte) => byte === 0);
}

function readNullTerminatedString(bytes: Uint8Array, offset: number, length: number): string {
  const slice = bytes.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  const content = end === -1 ? slice : slice.subarray(0, end);

  return new TextDecoder().decode(content).trim();
}

function readOctal(bytes: Uint8Array, offset: number, length: number): number {
  const value = readNullTerminatedString(bytes, offset, length).trim();

  return value.length === 0 ? 0 : Number.parseInt(value, 8);
}

function normalizeTarPath(path: string): string {
  const withoutCurrentDirectory = path.startsWith("./") ? path.slice(2) : path;

  return withoutCurrentDirectory.startsWith("/")
    ? withoutCurrentDirectory
    : `/${withoutCurrentDirectory}`;
}
