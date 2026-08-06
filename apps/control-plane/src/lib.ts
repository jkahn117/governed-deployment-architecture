import { Logger } from "@workers-powertools/logger";

/**
 * Small shared library helpers for the control-plane prototype.
 *
 * Centralized so every module mints prefixed, non-predictable ids the same way,
 * narrows loosely-typed external values consistently, and shares one logger
 * singleton instead of duplicating these across handlers and services.
 */

// Uses Web Crypto IDs so generated prototype identifiers are not predictable.
export function createId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}

// Narrows an unknown value to a plain object so property access stays type-safe.
// Shared guard used by Cloudflare binding detection and by the Artifacts
// side-effect boundary when reading loosely-typed external values.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Reads a non-empty string property from a record, returning undefined when
// absent, empty, or not a string. Used by compose.ts for env var reads.
export function readNonEmptyString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return value;
}

// Singleton logger for the control-plane Worker. HTTP middleware enriches it
// with correlation ID + CF properties per request; background surfaces (Workflow
// and DO) use child() for per-invocation isolation.
export const logger = new Logger({
  serviceName: "gda-control-plane",
  logLevel: "INFO",
  persistentKeys: { system: "gda" },
});
