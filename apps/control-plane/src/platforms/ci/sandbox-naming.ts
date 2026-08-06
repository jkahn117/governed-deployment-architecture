/**
 * Projects a build/repository handle into a DNS-safe sandbox name.
 *
 * Sandbox preview hostnames include `${port}-${sandboxName}` as one DNS label,
 * so the projection must stay short enough for DNS while preserving a readable
 * build-id prefix for prototype debugging. Pure and synchronous so the
 * cleanup/read paths can resolve the sandbox name without awaiting.
 */
import { PREVIEW_SERVER_PORT } from "./preview-server.js";

const DNS_LABEL_MAX_LENGTH = 63;
const PREVIEW_LABEL_PREFIX = `${PREVIEW_SERVER_PORT}-`;
const SANDBOX_NAME_MAX_LENGTH = DNS_LABEL_MAX_LENGTH - PREVIEW_LABEL_PREFIX.length;

// Sandbox preview hostnames include `${port}-${sandboxName}` as one DNS label.
// Keep the deterministic projection short enough for DNS while preserving a
// readable build-id prefix for prototype debugging.
export function sandboxNameForInput(
  input: { buildId: string; sandboxName?: string } | string,
): string {
  const rawName = typeof input === "string" ? input : (input.sandboxName ?? input.buildId);
  const dnsSafeBuildId = rawName
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const readableName = dnsSafeBuildId.length > 0 ? dnsSafeBuildId : "build";

  if (readableName.length <= SANDBOX_NAME_MAX_LENGTH) {
    return readableName;
  }

  const hashSuffix = stableHashSuffix(rawName);
  const prefixLength = SANDBOX_NAME_MAX_LENGTH - hashSuffix.length - 1;
  const readablePrefix = readableName.slice(0, prefixLength).replace(/-+$/g, "");

  return `${readablePrefix}-${hashSuffix}`;
}

// Small deterministic hash for distinguishing truncated sandbox names without
// making sandbox name resolution asynchronous in cleanup/read paths.
function stableHashSuffix(value: string): string {
  let hash = 0x811c9dc5;

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(36).padStart(7, "0");
}
