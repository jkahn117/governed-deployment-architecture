/**
 * Source-checkout seam for the Sandbox build runner.
 *
 * Resolves the workspace path for either the baked template baseline or a real
 * Artifacts checkout, builds the checkout/overlay/install shell commands, and
 * runs the post-checkout source-change policy stage (diff before..after, then
 * defer the allow/deny decision to the orchestrator's hook).
 *
 * `type Sandbox` is a type-only import (erased at compile time), so this module
 * carries no runtime dependency on the Workers-only Sandbox SDK.
 */
import type { Sandbox } from "@cloudflare/sandbox";
import type { BuildRunHooks, BuildRunInput, BuildStageFailure } from "./build-runner.js";
import { describeFailedCommand, failure } from "./build-failure.js";
import { shellQuote } from "./sandbox-shell.js";

// Root under which the Dockerfile bakes each template baseline (deps installed)
// at its own subdirectory, named by template id. Multiple templates are baked
// so the runner can build whichever template the app selected.
const TEMPLATE_BASELINE_ROOT = "/templates";
const ARTIFACTS_WORKSPACE_ROOT = "/workspace/source";

// Resolves the baked workspace path for a template id. Each supported template
// is baked at /templates/<templateId>; keep this in sync with the Dockerfile.
function templateBaselineDir(templateId: string): string {
  return `${TEMPLATE_BASELINE_ROOT}/${templateId}`;
}

// Resolves the source workspace for the template baseline or checked-out repo.
export function sourceWorkspaceDir(source: BuildRunInput["source"]): string {
  return source.kind === "template-baseline"
    ? templateBaselineDir(source.templateId)
    : ARTIFACTS_WORKSPACE_ROOT;
}

// Builds the checkout command for the selected source: verify the baked baseline
// exists, or clone the Artifacts repo at the pushed commit and overlay platform
// files. Returned as a single `&&`-joined shell line.
export function checkoutSourceCommand(source: BuildRunInput["source"], workspaceDir: string): string {
  if (source.kind === "template-baseline") {
    return `test -f ${shellQuote(workspaceDir)}/package.json`;
  }

  const authHeader = `Authorization: Bearer ${source.readToken}`;

  return [
    `rm -rf ${shellQuote(workspaceDir)}`,
    `mkdir -p ${shellQuote(workspaceDir)}`,
    `git -c ${shellQuote(`http.extraHeader=${authHeader}`)} clone --no-checkout ${shellQuote(source.remoteUrl)} ${shellQuote(workspaceDir)}`,
    `git -C ${shellQuote(workspaceDir)} checkout --detach ${shellQuote(source.afterCommitSha)}`,
    platformOwnedTemplateOverlayCommand(source.templateId, workspaceDir, source.editablePaths),
  ].join(" && ");
}

// VCS metadata and build/local caches are never carried from the golden baseline
// into the checkout: they are environment state, not platform-owned source.
const NON_OVERLAID_BASELINE_ENTRIES = [
  ".git",
  "node_modules",
  "dist",
  ".vinext",
  ".wrangler",
  ".next",
];

/**
 * Overlays the platform-owned template surface onto a checked-out tenant fork.
 *
 * Tenant repos are long-lived forks seeded from the golden template baseline.
 * Tenants may only edit `editablePaths` (policy denies pushes elsewhere), so the
 * fork's platform files (build config, shaping scripts, wrangler.jsonc, etc.) are
 * frozen at fork time. This overlay refreshes every platform-owned file from the
 * CURRENT baked baseline at build time, so a platform fix (e.g. to shape-dist.ts)
 * reaches existing forks without rewriting their source repositories.
 *
 * The platform-owned set is derived as the COMPLEMENT of the tenant-editable
 * surface — there is no separate hand-maintained file list to drift. It copies
 * each top-level baseline entry whose name is not a tenant-editable root and not
 * a VCS/build cache, replacing the checked-out copy (rm + cp to the exact path so
 * directories merge cleanly rather than nest). Editable roots (e.g. `src/`,
 * `migrations/`, docs) are skipped, preserving the tenant's pushed edits.
 *
 * Guarded on the baked baseline existing so tests/dev without the runner image
 * no-op instead of failing the checkout. Returned as a single shell line so it
 * composes with the `&&`-joined checkout command.
 */
export function platformOwnedTemplateOverlayCommand(
  templateId: string,
  workspaceDir: string,
  editablePaths: string[],
): string {
  const baselineDir = templateBaselineDir(templateId);
  // Skip set = VCS/build caches + every tenant-editable root (normalized to a
  // bare top-level name so it matches `ls -A` output). Space-padded so the
  // `case` test matches whole names, never substrings.
  const skipEntries = [
    ...NON_OVERLAID_BASELINE_ENTRIES,
    ...editablePaths.map(normalizeOverlayExcludeEntry),
  ];
  const skipSet = ` ${skipEntries.join(" ")} `;
  const baselineEntry = `${shellQuote(`${baselineDir}/`)}"$entry"`;
  const workspaceEntry = `${shellQuote(`${workspaceDir}/`)}"$entry"`;

  return (
    `if test -d ${shellQuote(baselineDir)}; then ` +
    `for entry in $(ls -A ${shellQuote(baselineDir)} 2>/dev/null); do ` +
    `case ${shellQuote(skipSet)} in ` +
    `*" $entry "*) ;; ` +
    `*) rm -rf ${workspaceEntry}; cp -R ${baselineEntry} ${workspaceEntry} ;; ` +
    `esac; done; fi`
  );
}

// Normalizes an editablePath (e.g. "src/", "./app", "docs/") to the bare
// top-level entry name (`src`, `app`, `docs`) used for overlay exclusion.
function normalizeOverlayExcludeEntry(path: string): string {
  return path.replace(/^\.?\//, "").replace(/\/.*$/, "").replace(/\/+$/, "");
}

// Runs the post-checkout source-change policy stage: diff before..after, then
// defer the allow/deny decision to the orchestrator's onSourceChangePolicy hook
// (evaluated after checkout, per the source-change policy boundary).
export async function runSourceChangePolicyStage(input: {
  source: Extract<BuildRunInput["source"], { kind: "artifacts-checkout" }>;
  workspaceDir: string;
  sandbox: Sandbox;
  hooks: BuildRunHooks | undefined;
  startedAt: number;
}): Promise<{ status: "succeeded" } | { status: "failed"; result: BuildStageFailure }> {
  await input.hooks?.onStage?.({ stage: "source-change-policy", status: "running" });
  const diff = await input.sandbox.exec(
    `git diff --name-only ${shellQuote(input.source.beforeCommitSha)}..${shellQuote(input.source.afterCommitSha)}`,
    { cwd: input.workspaceDir },
  );

  if (!diff.success) {
    await input.hooks?.onStage?.({
      stage: "source-change-policy",
      status: "failed",
      message: describeFailedCommand("source-change-policy", diff),
    });
    return { status: "failed", result: failure("source-change-policy", diff, input.startedAt) };
  }

  const changedPaths = parseChangedPaths(diff.stdout);
  if (input.hooks?.onSourceChangePolicy === undefined) {
    const message = "source-change policy hook was not provided for Artifacts checkout";
    const missingHook = { exitCode: 1, stdout: diff.stdout, stderr: message };
    await input.hooks?.onStage?.({ stage: "source-change-policy", status: "failed", message });
    return { status: "failed", result: failure("source-change-policy", missingHook, input.startedAt) };
  }

  const evaluation = await input.hooks.onSourceChangePolicy({
    changedPaths,
    beforeCommitSha: input.source.beforeCommitSha,
    afterCommitSha: input.source.afterCommitSha,
  });

  if (evaluation?.allowed === false) {
    const message = evaluation.message ?? "source-change policy denied the pushed commit";
    const denied = { exitCode: 1, stdout: diff.stdout, stderr: message };
    await input.hooks?.onStage?.({ stage: "source-change-policy", status: "failed", message });
    return { status: "failed", result: failure("source-change-policy", denied, input.startedAt) };
  }

  await input.hooks?.onStage?.({ stage: "source-change-policy", status: "completed" });
  return { status: "succeeded" };
}

// Installs both runtime and build-tool dependencies; template builds need dev
// dependencies such as Vite/tsx, and pnpm@11 may otherwise reject ignored build
// scripts for native packages in this isolated, non-workspace checkout.
export function installDependenciesCommand(): string {
  return "pnpm install --prod=false --no-frozen-lockfile --config.dangerouslyAllowAllBuilds=true";
}

// Parses the before..after diff into repository-relative paths for policy.
function parseChangedPaths(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}
