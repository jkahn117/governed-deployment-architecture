/**
 * Low-level shell/encoding helpers shared by the Sandbox build-runner modules.
 *
 * These are pure string utilities (no Sandbox SDK import), so they are safe to
 * pull into any build-runner module without dragging in the Workers-only SDK.
 */

// Shape of a Cloudflare Sandbox `exec` result, used across the runner modules.
export type ExecResult = { exitCode: number; stdout: string; stderr: string; success: boolean };

// Encodes arbitrary paths safely for the shell command that creates the archive.
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// Decodes the base64 tar stream returned over sandbox stdout without Buffer.
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}
