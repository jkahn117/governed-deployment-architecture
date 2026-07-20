import type { ArtifactArchive, ArtifactStore } from "../built-artifacts/artifact-store.js";
import { readTarGzipArtifactArchive } from "./artifact-archive-reader.js";
import type { Deployer, DeployInput, DeployResult } from "./deployer.js";
import { AI_GATEKEEPER_ENTRYPOINT, AI_GATEKEEPER_SCRIPT_NAME } from "./ai-gatekeeper-identity.js";
import { publishWfpAssets } from "./wfp-assets.js";
import { createSubdomainAppUrl, createWfpScriptName } from "./wfp-serving-identity.js";
import { createWfpWorkerTags } from "./wfp-tags.js";
import { logger } from "../util/logger.js";
import {
  type WfpAssetFile,
  type WfpCreateAssetUploadSessionInput,
  type WfpUploadAssetBucketInput,
} from "./wfp-deployer.js";

// Scoped sub-logger for WFP worker deployment — a critical audit-worthy event.
const log = logger.withComponent("wfp-deployer");

/**
 * Workers-for-Platforms deployer for worker-app templates (`wfp-worker` target).
 *
 * Unlike {@link import("./wfp-deployer.js").createWfpDeployer} (assets-only), a
 * worker-app deploy publishes a runnable User Worker module (`_worker.js`) AND
 * its static assets, and binds the platform-provisioned D1 database (as `DB`)
 * onto the published Worker. The publish sequence is therefore:
 *
 *   1. expand the built artifact archive into files;
 *   2. split worker module file(s) from static asset files;
 *   3. run the Workers Assets upload-session/bucket flow for the asset files;
 *   4. PUT the User Worker with the module(s), the `ASSETS` binding, a `DB` D1
 *      binding for the provisioned database, and SPA `not_found_handling`.
 *
 * This adapter is selected by `resolveDeployer` for the `wfp-worker` target only
 * when explicit live WFP config + `CONTROL_PLANE_API_TOKEN` are present. Node
 * tests/smoke and unconfigured local dev never reach this path (they use the
 * stub deployer), so account mutation stays behind explicit configuration.
 */

// Module file uploaded as part of the User Worker (the entry plus any sibling
// code-split chunks or wasm). `name` is the module specifier used in the
// multipart form and referenced by `main_module`.
export type WfpWorkerModule = {
  name: string;
  bytes: Uint8Array;
  contentType: string;
};

// Static-asset serving config attached to the worker (a subset of the WFP
// `assets.config` surface). SPA fallback is what the worker-app starter
// declares in its local wrangler.jsonc; the platform reproduces it here.
export type WfpWorkerAssetsConfig = {
  not_found_handling?: string;
  html_handling?: string;
};

// One binding entry in the published worker metadata. The platform injects only
// bindings tied to enabled capability grants plus the assets binding required by
// every worker-app deployment.
export type WfpWorkerBinding =
  | { type: "assets"; name: string }
  | { type: "d1"; name: string; id: string }
  | {
      type: "service";
      name: string;
      service: string;
      entrypoint: string;
      props: Record<string, unknown>;
    };

export type WfpWorkerMetadata = {
  main_module: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  // Workers Logs toggle. WFP script uploads do NOT inherit the artifact's
  // wrangler.json `observability` setting, so the platform must set it
  // explicitly; otherwise dispatched user workers emit no logs and runtime
  // failures surface only as opaque dispatch errors (e.g. a 522 boot failure).
  observability?: { enabled: boolean };
  assets: { jwt: string; config?: WfpWorkerAssetsConfig };
  bindings: WfpWorkerBinding[];
  tags: string[];
};

export type WfpUpdateUserWorkerModuleInput = {
  namespace: string;
  scriptName: string;
  metadata: WfpWorkerMetadata;
  // The worker's own code modules (entry + chunks). Distinct from static assets,
  // which travel through the asset upload session, not the script multipart body.
  modules: WfpWorkerModule[];
};

/**
 * Workers-for-Platforms API boundary for module-worker publishes.
 *
 * Reuses the asset upload-session/bucket methods from the assets-only flow and
 * adds `updateUserWorkerModule`, which uploads the actual built worker module(s)
 * (not the generated assets shim the assets-only deployer uses) plus the D1/asset
 * bindings. The concrete REST implementation lives in `wfp-client.ts`.
 */
export interface WfpWorkerClient {
  createAssetUploadSession(
    input: WfpCreateAssetUploadSessionInput,
  ): Promise<{ jwt: string; buckets?: string[][] }>;
  uploadAssetBucket(input: WfpUploadAssetBucketInput): Promise<{ jwt?: string }>;
  updateUserWorkerModule(input: WfpUpdateUserWorkerModuleInput): Promise<void>;
}

export type WfpWorkerDeployerOptions = {
  accountId: string;
  apiToken: string;
  namespace: string;
  routerBaseUrl: string;
  artifactStore: ArtifactStore;
  wfpClient: WfpWorkerClient;
  readArtifactArchive?: (archive: ArtifactArchive) => Promise<WfpAssetFile[]>;
  hashAsset?: (input: WfpAssetFile) => string | Promise<string>;
  compatibilityDate?: string;
};

// Worker entry module name produced by the worker-app template's shape-dist step.
const WORKER_ENTRY_MODULE = "_worker.js";
// Vinext's Cloudflare Vite build emits the Worker runtime under dist/server.
const VINEXT_ENTRY_MODULE = "server/index.js";
// Platform-synthesized entry uploaded alongside the vinext server bundle. It
// adapts vinext's bare default-exported handler into an ExportedHandler so the
// User Worker boots under workerd (see createVinextEntryModule).
const VINEXT_SYNTHESIZED_ENTRY_MODULE = "worker-entry.js";
// Matches the worker-app starter wrangler.jsonc (worker-app compat date).
const DEFAULT_COMPATIBILITY_DATE = "2026-06-15";
// Platform-owned binding names (the worker-app template codes against these).
const ASSETS_BINDING_NAME = "ASSETS";
const D1_BINDING_NAME = "DB";
const AI_BINDING_NAME = "AI";

export function createWfpWorkerDeployer(options: WfpWorkerDeployerOptions): Deployer {
  return {
    async deploy(input: DeployInput): Promise<DeployResult> {
      const startedAt = Date.now();
      const deployLog = input.diagnostics === undefined
        ? log
        : log.child({ correlationId: input.diagnostics.correlationId });
      const missingConfiguration = findMissingConfiguration(options);

      if (missingConfiguration !== undefined) {
        return failed(`missing WFP deployer configuration: ${missingConfiguration}`, startedAt);
      }

      // Confirm the built artifact is retrievable before any account mutation, so
      // a missing archive is a distinct, clear failure from a publish error.
      const archive = await options.artifactStore.get({
        artifactIdentity: input.artifactIdentity,
      });

      if (archive === undefined) {
        return failed(
          `artifact archive was not found: ${input.artifactIdentity.manifestHash}`,
          startedAt,
        );
      }

      const files = await (options.readArtifactArchive ?? readTarGzipArtifactArchive)(archive);
      const { modules, assetFiles, mainModule } = partitionWorkerOutput(files);

      // Worker-app artifacts must include a runnable entry module. Supported
      // shapes are the explicit `_worker.js` template output and Vinext's
      // Cloudflare Worker runtime under `server/index.js`.
      if (mainModule === undefined) {
        return failed(
          `worker-app artifact is missing a supported entry module (${WORKER_ENTRY_MODULE} or ${VINEXT_ENTRY_MODULE})`,
          startedAt,
        );
      }

      const scriptName = createWfpScriptName({ appName: input.artifactIdentity.repositoryName });

      // Vinext's server bundle default-exports a bare async (request, env, ctx)
      // handler, which workerd cannot boot as a Worker entry (it attempts
      // `class extends <fn>` at startup and the isolate fails to start -> the
      // dispatch namespace returns a fast 522). The platform owns the Worker
      // boundary, so for vinext artifacts we publish a synthesized entry module
      // that adapts that handler into a standard ExportedHandler. Other targets
      // (`_worker.js`) already export `{ fetch }`, so they keep their own entry.
      const isVinext = mainModule === VINEXT_ENTRY_MODULE;
      const publishModules = isVinext ? [...modules, createVinextEntryModule()] : modules;
      const entryModule = isVinext ? VINEXT_SYNTHESIZED_ENTRY_MODULE : mainModule;

      deployLog.info("wfp worker publish", {
        scriptName,
        mainModule,
        entryModule,
        moduleNames: publishModules.map((module) => module.name).sort(),
        assetPaths: assetFiles.map((assetFile) => assetFile.path).sort(),
      });

      // Static assets travel through the upload-session/bucket flow, identical to
      // the assets-only deployer. Worker code modules do NOT — they go in the
      // script multipart body below.
      const { assetJwt } = await publishWfpAssets({
        wfpClient: options.wfpClient,
        namespace: options.namespace,
        scriptName,
        assetFiles,
        ...(options.hashAsset !== undefined ? { hashAsset: options.hashAsset } : {}),
      });

      // Bind the platform-provisioned D1 database as `DB` when the app has an
      // enabled "d1" capability grant (ADR-0005). The worker-app promotion path
      // grants it before deploy; a "paused" grant is the kill switch, enforced
      // here by dropping out of the bindings array on the next deploy.
      const bindings: WfpWorkerBinding[] = [{ type: "assets", name: ASSETS_BINDING_NAME }];
      const d1Grant = input.capabilityGrants.find(
        (grant) => grant.capability === "d1" && grant.status === "enabled",
      );

      if (d1Grant !== undefined) {
        // NOTE(live-verify): the raw script-upload metadata D1 binding field is
        // `id` (the database id), which differs from wrangler.jsonc's
        // `database_id`. Confirm against a live account on first WFP smoke.
        bindings.push({ type: "d1", name: D1_BINDING_NAME, id: d1Grant.resourceRef });
      }

      const aiGrant = input.capabilityGrants.find(
        (grant) => grant.capability === "ai" && grant.status === "enabled",
      );

      if (aiGrant !== undefined) {
        // The service-binding props are platform-owned identity. Tenant code sees
        // only env.AI.run(model, input); appId is delivered to the gatekeeper via
        // ctx.props and cannot be spoofed from the tenant's editable source tree.
        bindings.push({
          type: "service",
          name: AI_BINDING_NAME,
          service: AI_GATEKEEPER_SCRIPT_NAME,
          entrypoint: AI_GATEKEEPER_ENTRYPOINT,
          props: { appId: input.appId },
        });
      }

      await options.wfpClient.updateUserWorkerModule({
        namespace: options.namespace,
        scriptName,
        metadata: {
          main_module: entryModule,
          compatibility_date: options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE,
          ...(isVinext ? { compatibility_flags: ["nodejs_compat"] } : {}),
          // Enable Workers Logs on every published user worker so dispatch-time
          // failures (boot errors, exceptions) are queryable by script name via
          // the observability API instead of appearing as opaque 5xx responses.
          observability: { enabled: true },
          assets: {
            jwt: assetJwt,
            config: isVinext
              // Vinext owns framework routing; Workers Assets should only serve
              // real static files, matching vinext deploy's generated config.
              ? { not_found_handling: "none" }
              // The worker-app starter ships a SPA UI behind its Worker.
              : { not_found_handling: "single-page-application" },
          },
          bindings,
          tags: createWfpWorkerTags({
            tenantId: input.tenantId,
            appId: input.appId,
            appName: input.artifactIdentity.repositoryName,
          }),
        },
        modules: publishModules,
      });

      return {
        status: "succeeded",
        url: createSubdomainAppUrl({ routerBaseUrl: options.routerBaseUrl, appSlug: input.appSlug }),
        scriptName,
        durationMs: Date.now() - startedAt,
      };
    },
  };
}

/**
 * Splits the flattened build output into worker code modules vs static assets.
 *
 * The template's shape-dist step emits `_worker.js` (and any sibling code-split
 * chunks/wasm) at the dist ROOT, alongside `index.html` and a hashed `assets/`
 * directory. Vite places client JS under `assets/`, so any root-level
 * `.js`/`.mjs`/`.wasm` file is worker code and everything else is a static
 * asset. This heuristic is prototype-scoped; revisit if a template emits
 * root-level client scripts.
 *
 * The artifact also carries a `migrations/` subtree (the app's D1 schema, see
 * ADR-0003). Those SQL files are consumed by the control plane's migration-apply
 * step, NOT served, so they are excluded here and never uploaded as public
 * assets.
 */
function partitionWorkerOutput(files: WfpAssetFile[]): {
  modules: WfpWorkerModule[];
  assetFiles: WfpAssetFile[];
  mainModule: string | undefined;
} {
  const modules: WfpWorkerModule[] = [];
  const assetFiles: WfpAssetFile[] = [];

  for (const file of files) {
    const rootRelativeName = file.path.replace(/^\/+/, "");

    // Migration SQL travels in the artifact for the migration-apply step; it is
    // neither a Worker module nor a public asset, so never upload it.
    if (rootRelativeName.startsWith("migrations/")) {
      continue;
    }

    if (isVinextClientAsset(rootRelativeName)) {
      if (rootRelativeName === "client/.assetsignore") {
        continue;
      }

      assetFiles.push({
        path: rootRelativeName.slice("client/".length),
        bytes: file.bytes,
      });
      continue;
    }

    if (isWorkerModule(rootRelativeName)) {
      modules.push({
        name: rootRelativeName,
        bytes: file.bytes,
        contentType: moduleContentType(rootRelativeName),
      });
    } else if (!rootRelativeName.startsWith("server/")) {
      assetFiles.push(file);
    }
  }

  const moduleNames = new Set(modules.map((module) => module.name));
  const mainModule = moduleNames.has(WORKER_ENTRY_MODULE)
    ? WORKER_ENTRY_MODULE
    : moduleNames.has(VINEXT_ENTRY_MODULE)
      ? VINEXT_ENTRY_MODULE
      : undefined;

  return { modules, assetFiles, mainModule };
}

// Vinext's Cloudflare build treats dist/client as the Workers Assets directory.
function isVinextClientAsset(rootRelativeName: string): boolean {
  return rootRelativeName.startsWith("client/");
}

// A worker module is either a root-level JS/wasm file or a Vinext server module.
function isWorkerModule(rootRelativeName: string): boolean {
  return (
    (isModuleFile(rootRelativeName) && !rootRelativeName.includes("/")) ||
    (rootRelativeName.startsWith("server/") && isModuleFile(rootRelativeName))
  );
}

function isModuleFile(rootRelativeName: string): boolean {
  return rootRelativeName.endsWith(".js") ||
    rootRelativeName.endsWith(".mjs") ||
    rootRelativeName.endsWith(".wasm");
}

function moduleContentType(name: string): string {
  return name.endsWith(".wasm") ? "application/wasm" : "application/javascript+module";
}

// Builds the platform-owned Worker entry for vinext artifacts. Vinext's
// `server/index.js` default-exports a bare `(request, env, ctx)` handler, which
// workerd rejects as a Worker entry; this thin module re-exports it as a
// standard `{ fetch }` ExportedHandler. The relative specifier resolves to the
// uploaded `server/index.js` module because both share the script module root.
function createVinextEntryModule(): WfpWorkerModule {
  const source =
    `import handler from "./${VINEXT_ENTRY_MODULE}";\n` +
    `export default {\n` +
    `  async fetch(request, env, ctx) {\n` +
    `    return handler(request, env, ctx);\n` +
    `  },\n` +
    `};\n`;

  return {
    name: VINEXT_SYNTHESIZED_ENTRY_MODULE,
    bytes: new TextEncoder().encode(source),
    contentType: "application/javascript+module",
  };
}

function findMissingConfiguration(options: WfpWorkerDeployerOptions): string | undefined {
  if (options.accountId.length === 0) return "accountId";
  if (options.apiToken.length === 0) return "apiToken";
  if (options.namespace.length === 0) return "namespace";
  if (options.routerBaseUrl.length === 0) return "routerBaseUrl";

  return undefined;
}

function failed(message: string, startedAt: number): DeployResult {
  return {
    status: "failed",
    message,
    durationMs: Date.now() - startedAt,
  };
}
