/**
 * Identifier helpers for the control-plane prototype.
 *
 * Centralized so every module mints prefixed, non-predictable ids the same way
 * instead of duplicating the Web Crypto call across handlers and services.
 */

// Uses Web Crypto IDs so generated prototype identifiers are not predictable.
export function createId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}
