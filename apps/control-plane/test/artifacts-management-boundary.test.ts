import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "../src");
const designatedManagementAdapters = [
  "apps/get-app-logs.ts",
  "apps/tenant-ai-usage-metrics.ts",
  "platforms/d1-rest.ts",
  "platforms/deploy/wfp-client.ts",
  "platforms/d1-provisioner.ts",
];

// Source boundary: Artifacts account-management HTTP stays isolated from every
// binding-native repository, token, and content operation.
describe("Artifacts management boundary", () => {
  it("confines Cloudflare management URLs to designated adapters", () => {
    const sourceFiles = readTypeScriptFiles(sourceRoot);
    const filesWithManagementUrls = sourceFiles
      .filter((filePath) => {
        return readFileSync(filePath, "utf8").includes("api.cloudflare.com/client/v4");
      })
      .map((filePath) => relative(sourceRoot, filePath));
    expect(filesWithManagementUrls.sort()).toEqual(designatedManagementAdapters.sort());
  });
});

function readTypeScriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      return readTypeScriptFiles(entryPath);
    }
    return entry.isFile() && entry.name.endsWith(".ts") ? [entryPath] : [];
  });
}
