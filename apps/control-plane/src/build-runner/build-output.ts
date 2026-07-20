/**
 * Commands and parsers for inspecting the built output tree inside the sandbox:
 * the deterministic artifact manifest hash and the produced-file listing the
 * orchestrator checks against the template's artifact contract.
 *
 * Pure string builders/parsers (no Sandbox SDK), so they stay unit-testable.
 */

// Hashes the output tree deterministically: sort file paths, hash each file's
// contents, then hash the combined per-file digests into a single manifest hash.
export function buildManifestHashCommand(outputDirectory: string): string {
  return (
    `cd ${outputDirectory} && ` +
    "find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-64"
  );
}

// Lists every file in the output tree as newline-separated relative paths, so
// the orchestrator can check them against the template's artifact contract.
export function buildOutputListingCommand(outputDirectory: string): string {
  return `cd ${outputDirectory} && find . -type f`;
}

// Parses `find . -type f` stdout into trimmed, non-empty relative paths.
export function parseOutputListing(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}
