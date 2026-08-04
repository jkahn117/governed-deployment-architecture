import type { ArtifactIdentity } from "@gda/contracts";
import { describe, expect, it } from "vitest";

import { createR2ArtifactStore } from "../src/platforms/artifact-store.js";

const artifactIdentity: ArtifactIdentity = {
  artifactsNamespace: "gda",
  repositoryName: "quiet-panda-1234abcd",
  ref: "refs/heads/main",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  manifestHash: "manifest-hash-123",
  templateId: "template-static-starter",
  templateVersionId: "version-static-starter-1",
};

describe("R2ArtifactStore", () => {
  it("reads a legacy global archive when the app-owned key is absent", async () => {
    const getKeys: string[] = [];
    const bucket = {
      async put() { return null; },
      async get(key: string) {
        getKeys.push(key);
        return key.startsWith("artifacts/")
          ? { arrayBuffer: async () => new Uint8Array([1, 2]).buffer }
          : null;
      },
      async list() { return { objects: [], truncated: false, delimitedPrefixes: [] } as R2Objects; },
      async delete() {},
    } as unknown as Pick<R2Bucket, "delete" | "get" | "list" | "put">;

    await expect(createR2ArtifactStore(bucket).get({ appId: "app-1", artifactIdentity }))
      .resolves.toMatchObject({ bytes: new Uint8Array([1, 2]) });
    expect(getKeys).toEqual([
      "apps/app-1/artifacts/manifest-hash-123.tar.gz",
      "artifacts/manifest-hash-123.tar.gz",
    ]);
  });

  it("stores archives under an encoded app ownership prefix", async () => {
    const putKeys: string[] = [];
    const bucket = {
      async put(key: string) {
        putKeys.push(key);
        return null;
      },
      async get() {
        return null;
      },
      async list() {
        return { objects: [], truncated: false, delimitedPrefixes: [] } as R2Objects;
      },
      async delete() {},
    } as unknown as Pick<R2Bucket, "delete" | "get" | "list" | "put">;
    const store = createR2ArtifactStore(bucket);

    await store.put({
      appId: "app/one",
      artifactIdentity,
      archive: { contentType: "application/gzip", bytes: new Uint8Array([1, 2, 3]) },
    });

    expect(putKeys).toEqual([
      "apps/app%2Fone/artifacts/manifest-hash-123.tar.gz",
    ]);
  });

  it("deletes every app archive except the retained manifest across list pages", async () => {
    const listCalls: R2ListOptions[] = [];
    const deleteCalls: Array<string | string[]> = [];
    const pages = [
      {
        objects: [
          { key: "apps/app-1/artifacts/old.tar.gz" },
          { key: "apps/app-1/artifacts/keep.tar.gz" },
        ],
        truncated: true,
        cursor: "next-page",
        delimitedPrefixes: [],
      },
      {
        objects: [{ key: "apps/app-1/artifacts/newer.tar.gz" }],
        truncated: false,
        delimitedPrefixes: [],
      },
    ] as unknown as R2Objects[];
    const bucket = {
      async put() {
        return null;
      },
      async get() {
        return null;
      },
      async list(options: R2ListOptions) {
        listCalls.push(options);
        const page = pages.shift();

        if (page === undefined) {
          throw new Error("unexpected list call");
        }

        return page;
      },
      async delete(keys: string | string[]) {
        deleteCalls.push(keys);
      },
    } as unknown as Pick<R2Bucket, "delete" | "get" | "list" | "put">;
    const store = createR2ArtifactStore(bucket);

    const result = await store.deleteAppArchives({
      appId: "app-1",
      retainManifestHash: "keep",
      legacyManifestHashes: ["old", "keep"],
    });

    expect(result).toEqual({ deleted: 3 });
    expect(listCalls).toEqual([
      { prefix: "apps/app-1/artifacts/" },
      { prefix: "apps/app-1/artifacts/", cursor: "next-page" },
    ]);
    expect(deleteCalls).toEqual([
      [
        "apps/app-1/artifacts/old.tar.gz",
        "apps/app-1/artifacts/newer.tar.gz",
      ],
      ["artifacts/old.tar.gz"],
    ]);
  });

  it("deletes no objects when an app has no archives", async () => {
    const deleteCalls: Array<string | string[]> = [];
    const bucket = {
      async put() {
        return null;
      },
      async get() {
        return null;
      },
      async list() {
        return { objects: [], truncated: false, delimitedPrefixes: [] } as R2Objects;
      },
      async delete(keys: string | string[]) {
        deleteCalls.push(keys);
      },
    } as unknown as Pick<R2Bucket, "delete" | "get" | "list" | "put">;
    const store = createR2ArtifactStore(bucket);

    await expect(store.deleteAppArchives({ appId: "missing-app" }))
      .resolves.toEqual({ deleted: 0 });
    expect(deleteCalls).toEqual([]);
  });
});
