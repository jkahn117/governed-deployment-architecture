import { gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { readTarGzipArtifactArchive } from "../src/platforms/deploy/artifact-archive-reader.js";

describe("readTarGzipArtifactArchive", () => {
  it("expands gzip-compressed tar file entries", async () => {
    const archive = gzipSync(
      Buffer.from(
        createTar([
          { path: "./index.html", content: "<h1>Hello</h1>" },
          { path: "assets/app.js", content: "console.log('hello');" },
        ]),
      ),
    );

    const files = await readTarGzipArtifactArchive({
      contentType: "application/gzip",
      bytes: new Uint8Array(archive),
    });

    expect(
      files.map((file) => ({
        path: file.path,
        text: new TextDecoder().decode(file.bytes),
      })),
    ).toEqual([
      { path: "/index.html", text: "<h1>Hello</h1>" },
      { path: "/assets/app.js", text: "console.log('hello');" },
    ]);
  });
});

function createTar(files: Array<{ path: string; content: string }>): Uint8Array {
  const chunks: Uint8Array[] = [];

  for (const file of files) {
    const body = new TextEncoder().encode(file.content);
    const header = new Uint8Array(512);

    writeString(header, 0, 100, file.path);
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, body.byteLength);
    writeOctal(header, 136, 12, 0);
    writeString(header, 148, 8, "        ");
    header[156] = "0".charCodeAt(0);
    writeString(header, 257, 6, "ustar");
    writeString(header, 263, 2, "00");
    writeOctal(header, 148, 8, checksum(header));

    chunks.push(header, body, new Uint8Array(paddingLength(body.byteLength)));
  }

  chunks.push(new Uint8Array(1024));

  return concat(chunks);
}

function writeString(bytes: Uint8Array, offset: number, length: number, value: string): void {
  bytes.set(new TextEncoder().encode(value).subarray(0, length), offset);
}

function writeOctal(bytes: Uint8Array, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  writeString(bytes, offset, length, text);
}

function checksum(bytes: Uint8Array): number {
  return bytes.reduce((sum, byte) => sum + byte, 0);
}

function paddingLength(length: number): number {
  return (512 - (length % 512)) % 512;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return bytes;
}
