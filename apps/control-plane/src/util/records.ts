/**
 * Small structural helpers for the control-plane prototype.
 *
 * `isRecord` is the shared guard used by Cloudflare binding detection and by the
 * Artifacts side-effect boundary when reading loosely-typed external values.
 */

// Narrows an unknown value to a plain object so property access stays type-safe.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
