/**
 * Diagnostic source/build-output fingerprints for live Artifacts debugging.
 *
 * These log source-tree identity and the source→output relationship WITHOUT
 * exposing repository credentials or file contents, so an operator can tell
 * "right commit, wrong build output" apart from "checkout resolved the wrong
 * source". They are diagnostics only — never gate the build.
 *
 * `type Sandbox` is a type-only import (erased at compile time), so this module
 * carries no runtime dependency on the Workers-only Sandbox SDK.
 */
import type { Sandbox } from "@cloudflare/sandbox";
import { logger } from "../util/logger.js";
import { shellQuote } from "./sandbox-shell.js";

// Scoped sub-logger for build fingerprint diagnostics. Uses DEBUG level so
// these are buffered and only flushed on error (log buffering).
const log = logger.withComponent("build-fingerprints");

// Logs source-tree identity after an Artifacts checkout, for debugging only.
export async function logArtifactsCheckoutFingerprint(input: {
  sandbox: Sandbox;
  workspaceDir: string;
  buildId: string;
  expectedCommitSha: string;
}): Promise<void> {
  const fingerprint = await input.sandbox.exec(artifactsCheckoutFingerprintCommand(), {
    cwd: input.workspaceDir,
  });

  log.debug("artifacts checkout fingerprint", {
    buildId: input.buildId,
    expectedCommitSha: input.expectedCommitSha.slice(0, 8),
    success: fingerprint.success,
    exitCode: fingerprint.exitCode,
    stdout: fingerprint.stdout.trim(),
    stderr: fingerprint.stderr.trim(),
  });
}

// Logs source-tree identity without exposing repository credentials or file
// contents. This distinguishes "right commit, wrong build output" from
// "checkout resolved the wrong source" during live Artifacts debugging.
function artifactsCheckoutFingerprintCommand(): string {
  return [
    "printf 'HEAD='",
    "git rev-parse HEAD",
    "printf 'STATUS\\n'",
    "git status --short",
    "printf 'PAGE_TSX_SHA256='",
    "test -f app/page.tsx && sha256sum app/page.tsx | cut -d ' ' -f 1 || printf 'missing\\n'",
  ].join(" && ");
}

// Logs the built output's identity after `run-build`, for debugging only.
export async function logBuildOutputFingerprint(input: {
  sandbox: Sandbox;
  workspaceDir: string;
  outputDirectory: string;
  buildId: string;
  expectedCommitSha: string;
}): Promise<void> {
  const fingerprint = await input.sandbox.exec(
    buildOutputFingerprintCommand(input.outputDirectory),
    { cwd: input.workspaceDir },
  );

  log.debug("build output fingerprint", {
    buildId: input.buildId,
    expectedCommitSha: input.expectedCommitSha.slice(0, 8),
    outputDirectory: input.outputDirectory,
    success: fingerprint.success,
    exitCode: fingerprint.exitCode,
    stdout: fingerprint.stdout.trim(),
    stderr: fingerprint.stderr.trim(),
  });
}

// Logs the source/build output relationship after `pnpm run build`, without
// exposing source contents. Preview serves this output directory, so these hashes
// and headings identify whether the exporter produced template or tenant HTML.
function buildOutputFingerprintCommand(outputDirectory: string): string {
  const script = [
    "const fs=require('node:fs');",
    "const path=require('node:path');",
    "const crypto=require('node:crypto');",
    "const hash=(path)=>fs.existsSync(path)?crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex'):'missing';",
    `const outputDirectory=${JSON.stringify(outputDirectory)};`,
    "function walk(dir){return fs.existsSync(dir)?fs.readdirSync(dir,{withFileTypes:true}).flatMap((entry)=>{const full=path.join(dir,entry.name);return entry.isDirectory()?walk(full):[full];}):[];}",
    "const htmlFiles=walk(outputDirectory).filter((file)=>file.endsWith('.html')).sort();",
    "const summarize=(file)=>{const html=fs.readFileSync(file,'utf8');const headings=[...html.matchAll(/<h[1-6][^>]*>(.*?)<\\/h[1-6]>/g)].map((match)=>match[1].replace(/<[^>]*>/g,' ').replace(/\\s+/g,' ').trim()).filter(Boolean);return {file,hash:hash(file),headings};};",
    "console.log('SOURCE_PAGE_SHA256='+hash('app/page.tsx'));",
    "console.log('OUTPUT_HTML='+JSON.stringify(htmlFiles.map(summarize)));",
  ].join("");

  return `node -e ${shellQuote(script)}`;
}
