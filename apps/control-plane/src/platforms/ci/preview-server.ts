/**
 * Preview-serving commands for the retained review sandbox.
 *
 * Builds the shell scripts that start a background preview server on the built
 * output and synthesizes the platform-owned `wrangler dev` config used to
 * preview worker-app builds. Three preview shapes are detected from the built
 * output at runtime (worker-app, vinext, static); see previewServeInnerScript.
 *
 * Pure string builders (no Sandbox SDK), so previews are unit-testable.
 *
 * Worker-app preview is runtime validation inside the shared CI path (ADR-0009),
 * not a separate deploy intake: boot `_worker.js` under local `wrangler dev`,
 * seed migrations, probe `/api/health` before approval. Binding names and SPA
 * fallback match the wfp-worker deployer so preview exercises the production
 * contract; publication still happens only via control-plane deploy adapters
 * after human approve + ArtifactStore custody.
 */
import { shellQuote } from "./sandbox-shell.js";

// Port the preview file server listens on inside the sandbox container.
// Port 3000 is reserved by the sandbox control plane, so use 8080 instead.
export const PREVIEW_SERVER_PORT = 8080;

// Platform-owned binding names the worker-app template codes against. These must
// match the names the wfp-worker deployer injects at deploy (see
// deploy/wfp-worker-deployer.ts) so the preview validates the same contract.
const ASSETS_BINDING_NAME = "ASSETS";
const D1_BINDING_NAME = "DB";
// Compatibility date used for the worker-app preview Worker. Mirrors the
// deployer default and the worker-app template wrangler.jsonc so preview
// runtime semantics match production.
const WORKER_APP_PREVIEW_COMPATIBILITY_DATE = "2026-06-15";

// Built worker-app artifacts carry a runnable `_worker.js` at the dist root.
const WORKER_APP_ENTRY_MODULE = "_worker.js";

function nodePreviewServerCommand(outputPath: string, port: number): string {
  const script = [
    "const http=require('node:http');",
    "const fs=require('node:fs');",
    "const path=require('node:path');",
    // Resolve to an absolute path so the directory-contains check
    // (filePath.startsWith(root)) is reliable. The node process inherits
    // the sandbox exec CWD (the source workspace), so a relative outputPath
    // resolves correctly. Using $PWD would not work here because shellQuote
    // wraps the script in single quotes, preventing shell expansion.
    `const root=path.resolve(${JSON.stringify(outputPath)});`,
    "const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'};",
    "http.createServer((req,res)=>{const urlPath=decodeURIComponent(new URL(req.url,'http://preview.local').pathname);let filePath=path.normalize(path.join(root,urlPath));if(!filePath.startsWith(root)){res.writeHead(403);res.end('forbidden');return;}if(fs.existsSync(filePath)&&fs.statSync(filePath).isDirectory())filePath=path.join(filePath,'index.html');if(!fs.existsSync(filePath)){res.writeHead(404);res.end('not found');return;}res.writeHead(200,{'content-type':types[path.extname(filePath)]||'application/octet-stream'});fs.createReadStream(filePath).pipe(res);}).listen(process.argv[1],'0.0.0.0');",
  ].join("");

  return `node -e ${shellQuote(script)} ${port}`;
}

/**
 * Synthesizes the platform-owned wrangler config used to preview a worker-app
 * build under `wrangler dev`.
 *
 * The tenant's own wrangler.jsonc points `main` at `src/` (pre-build source) and
 * carries a placeholder D1 id, so it cannot preview the built artifact. This
 * config instead points `main` at the built `_worker.js` and serves the built
 * assets, mirroring exactly what the wfp-worker deployer publishes (same binding
 * names, SPA fallback, compat date) — but against a LOCAL D1 so preview mutates
 * no account. `previewDirectory` is a throwaway copy of the build output so the
 * content-addressed `dist/` archive stays pristine.
 *
 * Pure (no I/O) so it is unit-testable without a sandbox.
 */
export function workerAppPreviewWranglerConfig(previewDirectory: string): string {
  return JSON.stringify(
    {
      name: "gda-preview",
      // Entry is the built, flattened Worker module (shape-dist output).
      main: `${previewDirectory}/_worker.js`,
      compatibility_date: WORKER_APP_PREVIEW_COMPATIBILITY_DATE,
      // Serve the built SPA assets, with the same SPA fallback the deployer sets.
      assets: {
        directory: previewDirectory,
        binding: ASSETS_BINDING_NAME,
        not_found_handling: "single-page-application",
      },
      // Local D1 bound under the platform contract name. database_name/id are
      // arbitrary local handles; wrangler creates the local DB on first use.
      d1_databases: [
        {
          binding: D1_BINDING_NAME,
          database_name: "gda-preview",
          database_id: "gda-preview-local",
        },
      ],
    },
    null,
    2,
  );
}

/**
 * `.assetsignore` written into the worker-app preview asset directory.
 *
 * Root-anchored (leading `/`) so it only excludes top-level build output, never
 * nested client assets under `assets/`. It hides the runnable Worker module(s)
 * and the migrations/ SQL from the served assets — mirroring the deployer's
 * partition (root-level .js/.mjs/.wasm = Worker code, migrations = control-plane
 * input) — and is also what lets `wrangler dev` accept a `_worker.js` that lives
 * inside the assets directory (otherwise it errors; see wrangler asset upload
 * validation).
 */
export const workerAppPreviewAssetsIgnore =
  ["/_worker.js", "/*.js", "/*.mjs", "/*.wasm", "/migrations/"].join("\n") + "\n";

// Builds the POSIX sh script that backgrounds the preview server and polls it
// until it answers before reporting the stage complete. Exported so a fast unit
// test can syntax-check it with `sh -n` instead of waiting for a full sandbox
// build to surface shell quoting/joining bugs.
//
// Three preview shapes are detected from the built output at runtime (the runner
// is not told the template kind, matching the existing implicit convention):
//   - worker-app (dist/_worker.js): run the built Worker under `wrangler dev`
//     with a local, migration-seeded D1, and validate the data path
//     (/api/health + /api/products) before approval. This is the deploy gate for
//     tenant-authored server code: a Worker that fails to boot or whose data path
//     errors fails the build instead of reaching production.
//   - vinext (dist/server/index.js): start the framework server.
//   - static: serve the output directory with a tiny node file server.
//
// Lines are joined with newlines, not spaces: the `for ... do/done` loop and the
// statements inside it (the readiness probe, `sleep 1`, `exit 0`) are separate
// shell commands. Space-joining collapses them onto one line so `done` is parsed
// as an argument to `sleep` rather than the loop terminator, which makes dash
// fail with "end of file unexpected (expecting \"done\")" (exit 2).
export function previewServeInnerScript(outputDirectory: string, port: number): string {
  // Relative path: the node process inherits the sandbox exec CWD (the source
  // workspace), and nodePreviewServerCommand resolves it to absolute via
  // path.resolve(). Using $PWD here would not work because shellQuote wraps
  // the node script in single quotes, preventing shell expansion.
  const staticOutputPath = outputDirectory;
  // Throwaway copy of the build output: the preview writes a platform-owned
  // .assetsignore into it, so previewing the original dist/ would pollute the
  // content-addressed artifact archive (read after this stage) and desync it
  // from the manifest hash. Previewing a copy keeps dist/ pristine.
  const previewDirectory = `${outputDirectory}-preview`;
  const previewConfigFile = "wrangler.preview.json";
  // Shared local-persistence dir so `d1 execute` seeds the same DB `dev` serves.
  const previewStateDir = ".wrangler-preview-state";
  const previewConfig = workerAppPreviewWranglerConfig(previewDirectory);

  // Liveness probe reading its target URL from argv so the same node invocation
  // serves both the readiness loop and the final check, for any preview shape.
  const liveProbe = `node -e ${shellQuote(`fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`)} "$READY_URL"`;
  return [
    // Default: a static/file-server preview is ready once `/` answers.
    `MODE=static`,
    `READY_URL=${shellQuote(`http://127.0.0.1:${port}/`)}`,
    `if test -f ${shellQuote(`${outputDirectory}/${WORKER_APP_ENTRY_MODULE}`)}; then`,
    `MODE=worker-app`,
    // worker-app readiness is the Worker's health route, not a static asset, so
    // we don't report ready until the Worker itself is serving.
    `READY_URL=${shellQuote(`http://127.0.0.1:${port}/api/health`)}`,
    // Stage a copy of the output to keep dist/ pristine for the artifact archive.
    `rm -rf ${shellQuote(previewDirectory)} && cp -r ${shellQuote(outputDirectory)} ${shellQuote(previewDirectory)}`,
    `printf '%s' ${shellQuote(previewConfig)} > ${shellQuote(previewConfigFile)}`,
    `printf '%s' ${shellQuote(workerAppPreviewAssetsIgnore)} > ${shellQuote(`${previewDirectory}/.assetsignore`)}`,
    // Seed the local D1 with the artifact's migrations, in filename order. CI=1
    // keeps wrangler non-interactive in the sandbox (no TTY/telemetry prompts).
    `for migration in $(ls ${shellQuote(`${previewDirectory}/migrations`)}/*.sql 2>/dev/null | sort); do`,
    `CI=1 pnpm exec wrangler d1 execute ${D1_BINDING_NAME} -c ${shellQuote(previewConfigFile)} --local --persist-to ${shellQuote(previewStateDir)} -y --file "$migration" > /tmp/preview.log 2>&1 || { echo "preview migration failed: $migration"; cat /tmp/preview.log; exit 1; }`,
    `done`,
    // Boot the built Worker locally (no account creds needed) against that DB.
    `CI=1 pnpm exec wrangler dev -c ${shellQuote(previewConfigFile)} --local --ip 0.0.0.0 --port ${port} --persist-to ${shellQuote(previewStateDir)} > /tmp/preview.log 2>&1 &`,
    `elif test -f ${shellQuote(`${outputDirectory}/server/index.js`)}; then`,
    `pnpm exec vinext start --port ${port} --hostname 0.0.0.0 > /tmp/preview.log 2>&1 &`,
    "else",
    `${nodePreviewServerCommand(staticOutputPath, port)} > /tmp/preview.log 2>&1 &`,
    "fi",
    // wrangler dev cold-starts (bundle + workerd + local D1) can exceed the
    // static/vinext startup, so allow a longer readiness window.
    "for i in $(seq 1 60); do",
    `${liveProbe} >/dev/null 2>&1 && break`,
    "sleep 1",
    "done",
    `${liveProbe} >/dev/null 2>&1 || { echo "preview did not become ready"; cat /tmp/preview.log; exit 1; }`,
    `echo "preview-started"`,
    "exit 0",
  ].join("\n");
}

// Wraps the inner preview script in `sh -c` for a single sandbox exec.
export function previewServeCommand(outputDirectory: string, port: number): string {
  return `sh -c ${shellQuote(previewServeInnerScript(outputDirectory, port))}`;
}
