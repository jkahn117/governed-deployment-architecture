/**
 * Platform-owned source setup commands used by governed CI runners.
 *
 * CIWorkflow owns checkout and snapshots. These helpers refresh platform-owned
 * template files and install dependencies only after durable source-policy allow.
 */
import { shellQuote } from "./sandbox-shell.js";

// Root under which the Dockerfile bakes each template baseline (deps installed)
// at its own subdirectory, named by template id. Multiple templates are baked
// so the runner can build whichever template the app selected.
const TEMPLATE_BASELINE_ROOT = "/templates";

// Resolves the baked workspace path for a template id. Each supported template
// is baked at /templates/<templateId>; keep this in sync with the Dockerfile.
function templateBaselineDir(templateId: string): string {
  return `${TEMPLATE_BASELINE_ROOT}/${templateId}`;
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
  return path
    .replace(/^\.?\//, "")
    .replace(/\/.*$/, "")
    .replace(/\/+$/, "");
}

// Installs both runtime and build-tool dependencies; template builds need dev
// dependencies such as Vite/tsx, and pnpm@11 may otherwise reject ignored build
// scripts for native packages in this isolated, non-workspace checkout.
export function installDependenciesCommand(): string {
  return "pnpm install --prod=false --no-frozen-lockfile --config.dangerouslyAllowAllBuilds=true";
}
