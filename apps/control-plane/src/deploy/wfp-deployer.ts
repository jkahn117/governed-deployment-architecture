import type { ArtifactArchive, ArtifactStore } from "../built-artifacts/artifact-store.js";
import { readTarGzipArtifactArchive } from "./artifact-archive-reader.js";
import type { Deployer, DeployInput, DeployResult } from "./deployer.js";
import { publishWfpAssets } from "./wfp-assets.js";
import { createSubdomainAppUrl, createWfpScriptName } from "./wfp-serving-identity.js";
import { createWfpWorkerTags } from "./wfp-tags.js";

export type WfpAssetFile = {
  path: string;
  bytes: Uint8Array;
};

export type WfpAssetManifest = Record<string, { hash: string; size: number }>;

export type WfpWorkerMetadata = {
  main_module: string;
  compatibility_date: string;
  assets: {
    jwt: string;
    config?: {
      html_handling?: "auto-trailing-slash" | "force-trailing-slash" | "drop-trailing-slash" | "none";
      not_found_handling?: "single-page-application" | "404-page" | "none";
    };
  };
  bindings: Array<{ type: "assets"; name: "ASSETS" }>;
  tags: string[];
};

export type WfpCreateAssetUploadSessionInput = {
  namespace: string;
  scriptName: string;
  manifest: WfpAssetManifest;
};

export type WfpUploadAssetBucketInput = {
  jwt: string;
  files: Array<{ hash: string; base64: string; contentType: string }>;
};

export type WfpUpdateUserWorkerInput = {
  namespace: string;
  scriptName: string;
  metadata: WfpWorkerMetadata;
};

/**
 * Minimal Workers for Platforms API boundary used by the real deploy adapter.
 *
 * The production implementation will translate these calls to Cloudflare REST
 * requests. Tests use a recording implementation so the deployer can prove the
 * publish sequence without mutating an account.
 */
export interface WfpClient {
  createAssetUploadSession(
    input: WfpCreateAssetUploadSessionInput,
  ): Promise<{ jwt: string; buckets?: string[][] }>;
  uploadAssetBucket(input: WfpUploadAssetBucketInput): Promise<{ jwt?: string }>;
  updateUserWorker(input: WfpUpdateUserWorkerInput): Promise<void>;
}

export type WfpDeployerOptions = {
  accountId: string;
  apiToken: string;
  namespace: string;
  routerBaseUrl: string;
  artifactStore: ArtifactStore;
  wfpClient: WfpClient;
  readArtifactArchive?: (archive: ArtifactArchive) => Promise<WfpAssetFile[]>;
  hashAsset?: (input: WfpAssetFile) => string | Promise<string>;
  compatibilityDate?: string;
};

const DEFAULT_MAIN_MODULE = "index.js";
const DEFAULT_COMPATIBILITY_DATE = "2026-06-11";

/**
 * Creates the Workers for Platforms deployer for the shared namespace strategy.
 *
 * This module is intentionally not selected by `resolveDeployer` yet. It gives
 * the prototype a tested account-mutation boundary before live credentials or
 * runtime config are introduced.
 */
export function createWfpDeployer(options: WfpDeployerOptions): Deployer {
  return {
    async deploy(input: DeployInput): Promise<DeployResult> {
      const startedAt = Date.now();
      const missingConfiguration = findMissingConfiguration(options);

      if (missingConfiguration !== undefined) {
        return failed(`missing WFP deployer configuration: ${missingConfiguration}`, startedAt);
      }

      const archive = await options.artifactStore.get({
        artifactIdentity: input.artifactIdentity,
      });

      if (archive === undefined) {
        return failed(
          `artifact archive was not found: ${input.artifactIdentity.manifestHash}`,
          startedAt,
        );
      }

      const scriptName = createWfpScriptName({ appName: input.artifactIdentity.repositoryName });
      const assetFiles = await (options.readArtifactArchive ?? readTarGzipArtifactArchive)(archive);
      const { assetJwt } = await publishWfpAssets({
        wfpClient: options.wfpClient,
        namespace: options.namespace,
        scriptName,
        assetFiles,
        ...(options.hashAsset !== undefined ? { hashAsset: options.hashAsset } : {}),
      });

      await options.wfpClient.updateUserWorker({
        namespace: options.namespace,
        scriptName,
        metadata: {
          main_module: DEFAULT_MAIN_MODULE,
          compatibility_date: options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE,
          assets: {
            jwt: assetJwt,
            // Static exports emit nested routes as `route/index.html`. Make WFP
            // Assets resolve `/route/` to that file, matching the sandbox preview
            // server and the template's App Router route shape.
            config: { html_handling: "auto-trailing-slash", not_found_handling: "404-page" },
          },
          bindings: [{ type: "assets", name: "ASSETS" }],
          tags: createWfpWorkerTags({
            tenantId: input.tenantId,
            appId: input.appId,
            appName: input.artifactIdentity.repositoryName,
          }),
        },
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

function findMissingConfiguration(options: WfpDeployerOptions): string | undefined {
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
