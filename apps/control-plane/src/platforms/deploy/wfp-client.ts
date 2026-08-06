import { isRecord } from "../../lib.js";
import type {
  WfpClient,
  WfpCreateAssetUploadSessionInput,
  WfpUploadAssetBucketInput,
  WfpUpdateUserWorkerInput,
} from "./wfp-deployer.js";
import type { WfpWorkerClient, WfpUpdateUserWorkerModuleInput } from "./wfp-worker-deployer.js";

type Fetcher = typeof fetch;

export type CloudflareWfpClientOptions = {
  accountId: string;
  apiToken: string;
  fetcher?: Fetcher;
};

export type DeleteWfpUserScriptInput = {
  namespace: string;
  scriptName: string;
};

/** Management-only WFP capability used to remove one app's User Worker. */
export interface WfpUserScriptDeleter {
  deleteUserScript(input: DeleteWfpUserScriptInput): Promise<void>;
}

/**
 * REST-backed Workers for Platforms client.
 *
 * This is the only module that knows Cloudflare API URLs and multipart request
 * shapes. The deployer depends on the smaller `WfpClient` port so tests can
 * assert publishing behavior without account mutation.
 */
export function createCloudflareWfpClient(
  options: CloudflareWfpClientOptions,
): WfpClient & WfpWorkerClient & WfpUserScriptDeleter {
  const fetcher = options.fetcher ?? fetch;
  const baseUrl = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/workers`;

  return {
    async createAssetUploadSession(input: WfpCreateAssetUploadSessionInput) {
      const response = await fetchJson(fetcher, {
        url: `${baseUrl}/dispatch/namespaces/${encodeURIComponent(
          input.namespace,
        )}/scripts/${encodeURIComponent(input.scriptName)}/assets-upload-session`,
        init: {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ manifest: input.manifest }),
        },
      });
      const result = readResult(response);
      const jwt = readString(result, "jwt");
      const buckets = readBuckets(result);

      return buckets === undefined ? { jwt } : { jwt, buckets };
    },

    async uploadAssetBucket(input: WfpUploadAssetBucketInput) {
      const formData = new FormData();

      for (const file of input.files) {
        formData.append(file.hash, new Blob([file.base64], { type: file.contentType }), file.hash);
      }

      const response = await fetchJson(fetcher, {
        url: `${baseUrl}/assets/upload?base64=true`,
        init: {
          method: "POST",
          headers: { Authorization: `Bearer ${input.jwt}` },
          body: formData,
        },
      });
      const result = readResult(response);
      const jwt = readOptionalString(result, "jwt");

      return jwt === undefined ? {} : { jwt };
    },

    async updateUserWorker(input: WfpUpdateUserWorkerInput) {
      const formData = new FormData();
      const workerModule = `export default { async fetch(request, env) { return env.ASSETS.fetch(request); } };`;

      formData.append(
        "metadata",
        new Blob([JSON.stringify(input.metadata)], { type: "application/json" }),
      );
      formData.append(
        input.metadata.main_module,
        new Blob([workerModule], { type: "application/javascript+module" }),
        input.metadata.main_module,
      );

      await fetchJson(fetcher, {
        url: `${baseUrl}/dispatch/namespaces/${encodeURIComponent(
          input.namespace,
        )}/scripts/${encodeURIComponent(input.scriptName)}`,
        init: {
          method: "PUT",
          headers: { Authorization: `Bearer ${options.apiToken}` },
          body: formData,
        },
      });
    },

    // Publishes a worker-app: uploads the actual built worker module(s) (not the
    // generated assets shim) plus the asset/D1 bindings. The multipart body
    // carries the JSON metadata part and one part per worker code module, each
    // named by its module specifier (matching metadata.main_module).
    async updateUserWorkerModule(input: WfpUpdateUserWorkerModuleInput) {
      const formData = new FormData();

      formData.append(
        "metadata",
        new Blob([JSON.stringify(input.metadata)], { type: "application/json" }),
      );

      for (const module of input.modules) {
        // Copy into a fresh ArrayBuffer so the Blob owns contiguous bytes
        // regardless of the source Uint8Array's offset/length view.
        const moduleBytes = module.bytes.buffer.slice(
          module.bytes.byteOffset,
          module.bytes.byteOffset + module.bytes.byteLength,
        ) as ArrayBuffer;

        formData.append(
          module.name,
          new Blob([moduleBytes], { type: module.contentType }),
          module.name,
        );
      }

      await fetchJson(fetcher, {
        url: `${baseUrl}/dispatch/namespaces/${encodeURIComponent(
          input.namespace,
        )}/scripts/${encodeURIComponent(input.scriptName)}`,
        init: {
          method: "PUT",
          headers: { Authorization: `Bearer ${options.apiToken}` },
          body: formData,
        },
      });
    },

    async deleteUserScript(input: DeleteWfpUserScriptInput) {
      await fetchJson(
        fetcher,
        {
          url: `${baseUrl}/dispatch/namespaces/${encodeURIComponent(
            input.namespace,
          )}/scripts/${encodeURIComponent(input.scriptName)}`,
          init: {
            method: "DELETE",
            headers: { Authorization: `Bearer ${options.apiToken}` },
          },
        },
        true,
      );
    },
  };
}

async function fetchJson(
  fetcher: Fetcher,
  input: { url: string; init: RequestInit },
  notFoundIsSuccess = false,
): Promise<unknown> {
  const response = await fetcher(input.url, input.init);

  if (notFoundIsSuccess && response.status === 404) {
    return undefined;
  }

  const body = (await response.json().catch(() => undefined)) as unknown;

  if (!response.ok || !isRecord(body) || body["success"] !== true) {
    const responseDetails = describeCloudflareFailure(body);

    throw new Error(
      `Cloudflare WFP API request failed: ${input.init.method} ${input.url}${responseDetails}`,
    );
  }

  return body;
}

// Preserve Cloudflare API diagnostics so live smoke failures identify the real
// account, permission, namespace, or request-shape issue without exposing tokens.
function describeCloudflareFailure(body: unknown): string {
  if (!isRecord(body)) {
    return "";
  }

  const errors = describeCloudflareMessages(body["errors"]);
  const messages = describeCloudflareMessages(body["messages"]);
  const details = [errors, messages].filter((detail) => detail.length > 0).join("; ");

  return details.length === 0 ? "" : `: ${details}`;
}

function describeCloudflareMessages(value: unknown): string {
  if (!Array.isArray(value)) {
    return "";
  }

  return value
    .map((entry) => {
      if (!isRecord(entry)) {
        return "";
      }

      const code = typeof entry["code"] === "number" ? `${entry["code"]}: ` : "";
      const message = typeof entry["message"] === "string" ? entry["message"] : "";

      return `${code}${message}`.trim();
    })
    .filter((message) => message.length > 0)
    .join(", ");
}

function readResult(response: unknown): Record<string, unknown> {
  if (!isRecord(response) || !isRecord(response["result"])) {
    throw new Error("Cloudflare WFP API response missing result");
  }

  return response["result"];
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];

  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Cloudflare WFP API response missing ${key}`);
  }

  return value;
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];

  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readBuckets(record: Record<string, unknown>): string[][] | undefined {
  const value = record["buckets"];

  if (value === undefined) {
    return undefined;
  }

  if (!Array.isArray(value)) {
    throw new Error("Cloudflare WFP API response buckets must be an array");
  }

  return value.map((bucket) => {
    if (!Array.isArray(bucket) || !bucket.every((hash) => typeof hash === "string")) {
      throw new Error("Cloudflare WFP API response bucket must contain hashes");
    }

    return bucket;
  });
}
