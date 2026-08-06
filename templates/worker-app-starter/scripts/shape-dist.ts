import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Prototype build shaping for the worker-app starter.
 *
 * The Cloudflare Vite plugin emits a deploy-oriented layout under `dist/`:
 * client assets (including `index.html`) under `dist/client/`, and the bundled
 * Worker under a per-worker directory (`dist/<worker-name>/`) alongside a
 * generated `wrangler.json` that names the Worker entry module.
 *
 * The governed wfp-worker deployer expects a flat, platform-owned contract:
 *
 *   dist/_worker.js   - the runnable Worker module (entry)
 *   dist/index.html   - the SPA entry
 *   dist/assets/...   - hashed client assets
 *
 * This script normalizes the plugin output into that shape. It mirrors the
 * static starter's `export-static.ts` (which flattens a different framework's
 * output) so each template hands the platform the same predictable contract.
 *
 * NOTE (prototype): the exact Vite-plugin output layout is version-dependent
 * and this shaping runs only inside the governed build sandbox, so it is not
 * verified by the repo's local test suite. Confirm against a live build when
 * bumping `@cloudflare/vite-plugin`.
 */

const distDirectory = "dist";
const stagedDirectory = "dist-shaped";
const clientDirectory = join(distDirectory, "client");
// Tenant-editable schema directory carried into the artifact (see below).
const migrationsDirectory = "migrations";

if (!existsSync(clientDirectory)) {
  throw new Error(
    `shape-dist: expected ${clientDirectory} (Vite client output) to exist; did the build run?`,
  );
}

// Locate the Worker output directory: the dist subdirectory that carries the
// plugin-generated wrangler.json (anything other than the client assets dir).
const workerDirectory = await findWorkerDirectory();
const workerEntryFile = await resolveWorkerEntry(workerDirectory);

// Stage the flattened output, then atomically swap it in for dist.
await rm(stagedDirectory, { force: true, recursive: true });
await mkdir(stagedDirectory, { recursive: true });

// 1. Client assets + index.html become the dist root.
await cp(clientDirectory, stagedDirectory, { recursive: true });

// 2. The Worker entry module becomes dist/_worker.js. Sibling JS/wasm chunks
//    (if the bundle is code-split) are copied alongside so imports still
//    resolve relative to the entry.
await cp(join(workerDirectory, workerEntryFile), join(stagedDirectory, "_worker.js"));

for (const siblingFile of await readdir(workerDirectory)) {
  if (siblingFile === workerEntryFile || siblingFile === "wrangler.json") {
    continue;
  }

  const sourcePath = join(workerDirectory, siblingFile);

  if ((await stat(sourcePath)).isFile()) {
    await cp(sourcePath, join(stagedDirectory, siblingFile));
  }
}

// 3. Carry the migrations/ directory into the artifact so the control plane can
//    apply the schema against the platform-provisioned D1 database at deploy
//    (ADR-0003). These SQL files are NOT served as public assets: the wfp-worker
//    deployer excludes the migrations/ subtree from the assets upload. The build
//    only transports them; application happens at the credentialed control-plane
//    seam, because at build time the database does not exist yet.
if (existsSync(migrationsDirectory)) {
  await cp(migrationsDirectory, join(stagedDirectory, migrationsDirectory), { recursive: true });
}

// 4. Replace dist with the staged, contract-shaped output.
await rm(distDirectory, { force: true, recursive: true });
await cp(stagedDirectory, distDirectory, { recursive: true });
await rm(stagedDirectory, { force: true, recursive: true });

// Finds the per-worker output directory under dist (not the client assets dir).
async function findWorkerDirectory(): Promise<string> {
  const entries = await readdir(distDirectory, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "client") {
      continue;
    }

    const candidate = join(distDirectory, entry.name);

    // The plugin writes a wrangler.json next to the bundled Worker entry.
    if (existsSync(join(candidate, "wrangler.json"))) {
      return candidate;
    }
  }

  throw new Error("shape-dist: could not locate the Worker output directory under dist/");
}

// Reads the Worker entry module name from the plugin-generated wrangler.json,
// falling back to the conventional index.js when main is absent.
async function resolveWorkerEntry(workerDirectory: string): Promise<string> {
  const wranglerConfigPath = join(workerDirectory, "wrangler.json");

  if (!existsSync(wranglerConfigPath)) {
    return "index.js";
  }

  const config = JSON.parse(await readFile(wranglerConfigPath, "utf8")) as { main?: string };

  // `main` is relative to the worker directory (e.g. "index.js").
  return config.main ?? "index.js";
}
