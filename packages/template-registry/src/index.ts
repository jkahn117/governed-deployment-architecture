import {
  type ArtifactContract,
  type ListTemplatesResponse,
  type Template,
  type TemplateVersion,
  templateSchema,
  templateVersionSchema,
} from "@gda/contracts";

/**
 * Platform-owned template catalog for the prototype.
 *
 * This package is the first place that turns the generic contract schemas into
 * supported app choices. Runtime services should consume this registry rather
 * than hard-coding starter details in HTTP handlers, MCP tools, or build logic.
 */

export const staticAppStarterTemplateId = "static-app-starter";
export const staticAppStarterTemplateVersionId = "static-app-starter@0.1.0";

// The first catalog entry intentionally matches the narrow prototype boundary.
export const staticAppStarterTemplate: Template = templateSchema.parse({
  id: staticAppStarterTemplateId,
  kind: "static-app",
  name: "Static Site Starter",
  description: "A platform-owned starter for simple static or content-led sites.",
  latestVersionId: staticAppStarterTemplateVersionId,
});

export const staticAppStarterTemplateVersion: TemplateVersion =
  templateVersionSchema.parse({
    id: staticAppStarterTemplateVersionId,
    templateId: staticAppStarterTemplateId,
    version: "0.1.0",
    // This is the prototype repo checkpoint until Artifacts baselines exist.
    baselineCommitSha: "c54c0633868da1f6b30b82c7de63a81638769fd8",
    buildCommand: "pnpm run build",
    // The starter build leaves Vinext's Cloudflare Worker runtime and client
    // assets in `dist`; the WFP worker deployer publishes that same runtime so
    // preview and production execute the same artifact.
    outputDirectory: "dist",
    // Tenants can edit app code and assets, but not dependency or deploy shape.
    editablePaths: [
      { path: "app/", kind: "directory" },
      { path: "components/", kind: "directory" },
      { path: "public/", kind: "directory" },
    ],
    // The built `dist` must carry Vinext's Worker runtime (`server/index.js`) and
    // browser assets (`client/`). This keeps the functional output a static site
    // for tenants while avoiding a platform-owned pseudo-static exporter.
    artifactContract: {
      deployTarget: "wfp-worker",
      requiredFiles: ["server/index.js", "client/.assetsignore"],
      forbiddenPaths: [],
    },
    // The static starter uses no platform-provisioned runtime binding (ADR-0005).
    capabilities: [],
    createdAt: "2026-06-08T00:00:00.000Z",
  });

export const workerAppStarterTemplateId = "worker-app-starter";
export const workerAppStarterTemplateVersionId = "worker-app-starter@0.1.0";

// Second catalog entry: a worker-app that ships a runnable module (a Hono API)
// plus a Vite React single-page UI, backed by a platform-provisioned D1
    // database. Unlike the Vinext static starter, it exposes tenant-authored API
    // code and platform-provisioned bindings. The description is LLM-instructive: it
// names the binding, the editable areas, and that the platform owns the D1
// database, so an agent choosing a template has enough to act without guessing.
export const workerAppStarterTemplate: Template = templateSchema.parse({
  id: workerAppStarterTemplateId,
  kind: "worker-app",
  name: "Worker App Starter",
  description:
    "A platform-owned worker-app starter: a Hono API (GET /api/products) backed " +
    "by a platform-provisioned D1 database, served alongside a Vite React " +
    "single-page UI. The platform creates an isolated D1 database at first " +
    "deploy and binds it as DB; only the tenant Worker can reach it. Edit src/ " +
    "for API and UI code and migrations/ for the database schema. To change the " +
    "schema, add a new numbered migration file (migrations/NNNN_name.sql); never " +
    "edit a migration that has already deployed. The platform applies all " +
    "migrations in filename order against the database at deploy and runs each " +
    "exactly once, so seed/demo data placed in a migration loads once on a fresh " +
    "database. To read or modify the data afterwards, use the query_app_database " +
    "operation rather than another migration. Governed AI can be requested as an " +
    "optional capability when the app has a real AI feature; it is quota-limited " +
    "daily and tenant code must use the platform AI binding rather than direct " +
    "Workers AI.",
  latestVersionId: workerAppStarterTemplateVersionId,
});

export const workerAppStarterTemplateVersion: TemplateVersion =
  templateVersionSchema.parse({
    id: workerAppStarterTemplateVersionId,
    templateId: workerAppStarterTemplateId,
    version: "0.1.0",
    // Prototype baseline checkpoint until Artifacts baselines exist (SHIM).
    baselineCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    // Same platform-owned build command as the static starter; the worker-app
    // build (Vite + @cloudflare/vite-plugin) plus a shaping step emit the
    // platform contract output. Policy requires this exact command.
    buildCommand: "pnpm run build",
    // Platform-owned output directory; policy requires "dist".
    outputDirectory: "dist",
    // Tenants edit application code (API + UI) and the database schema, but not
    // dependency, build, or deploy shape.
    editablePaths: [
      { path: "src/", kind: "directory" },
      { path: "migrations/", kind: "directory" },
    ],
    // The built `dist` must carry a runnable Worker module (`_worker.js`) and a
    // SPA entry (`index.html`) for the wfp-worker deployer. The build's shaping
    // step flattens the Vite plugin's client output to the dist root, so a
    // leftover `client/` subtree means the shaping step did not run and the
    // output is not deployable in the expected shape.
    artifactContract: {
      deployTarget: "wfp-worker",
      // `migrations/0001_init.sql` is required so a worker-app never deploys
      // without its schema: the build must carry the migrations/ directory into
      // the artifact (shape-dist), where the control plane reads it to migrate
      // the platform-provisioned D1 database before deploy (ADR-0003). A build
      // that drops the init migration fails the contract rather than shipping a
      // Worker that queries an empty database.
      requiredFiles: ["_worker.js", "index.html", "migrations/0001_init.sql"],
      forbiddenPaths: ["client/"],
    },
    // Declares platform-provisioned bindings available to worker-apps; the
    // promotion path provisions and grants exactly this list (ADR-0005). Tenant
    // code should still use optional capabilities like AI only when the app needs
    // them.
    capabilities: ["d1", "ai"],
    createdAt: "2026-06-15T00:00:00.000Z",
  });

export const templates: Template[] = [
  staticAppStarterTemplate,
  workerAppStarterTemplate,
];
export const templateVersions: TemplateVersion[] = [
  staticAppStarterTemplateVersion,
  workerAppStarterTemplateVersion,
];

// API adapters can return this directly for listTemplates in the first pass.
export function listTemplates(): ListTemplatesResponse {
  return {
    templates: [...templates],
    templateVersions: [...templateVersions],
  };
}

// Result of checking built output against a template's artifact contract.
export type ArtifactContractEvaluation =
  | { ok: true }
  | { ok: false; violations: string[] };

// Normalizes a build output path for contract comparison: strips a leading
// "./" or "/" so "./index.html", "/index.html", and "index.html" all match. The
// runner reports paths from `find .`, hence the "./" prefix.
function normalizeOutputPath(outputPath: string): string {
  return outputPath.replace(/^\.?\//, "");
}

/**
 * Pure evaluator for a template's built-output (artifact) contract.
 *
 * Given the contract declared on the TemplateVersion and the list of files the
 * build produced (relative to the output directory), returns the set of
 * contract violations. The control plane runs this after a successful build and
 * fails the build on any violation, so a wrong-shaped output (missing entry
 * file, or SSR-only output for an assets-only deployer) never reaches deploy.
 * Side-effect-free so it is unit-testable without a build runner.
 */
export function evaluateArtifactContract(
  contract: ArtifactContract,
  outputFiles: string[],
): ArtifactContractEvaluation {
  const normalizedFiles = outputFiles.map(normalizeOutputPath);
  const violations: string[] = [];

  // Every required file must be present as an exact file in the output.
  for (const requiredFile of contract.requiredFiles) {
    const normalizedRequired = normalizeOutputPath(requiredFile);
    if (!normalizedFiles.includes(normalizedRequired)) {
      violations.push(`missing required file: ${normalizedRequired}`);
    }
  }

  // No output file may match a forbidden path. A trailing "/" is a directory
  // prefix (rejects the whole subtree); otherwise it is an exact file match.
  for (const forbiddenPath of contract.forbiddenPaths) {
    const normalizedForbidden = normalizeOutputPath(forbiddenPath);
    const isDirectoryPrefix = normalizedForbidden.endsWith("/");
    const matched = normalizedFiles.some((file) =>
      isDirectoryPrefix ? file.startsWith(normalizedForbidden) : file === normalizedForbidden,
    );
    if (matched) {
      violations.push(`forbidden output path present: ${normalizedForbidden}`);
    }
  }

  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}
