import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { mkdir, writeFile } from "node:fs/promises";

// Bundles the project skill files and opencode.json into a single zip archive
// that extracts as a ready-to-use `gda-app/` project folder. The folder
// contains opencode.json (MCP server config) plus the correct
// `gda-app/.opencode/skills/<name>/...` structure. Run automatically before
// dev/build via package scripts.
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..", "..");
const outputDir = join(__dirname, "..", "public", "skills");
const outputPath = join(outputDir, "gda-skills.zip");

// Root folder name that the zip extracts into — matches the download UX copy.
const ZIP_ROOT = "gda-app";

const skills = [
  {
    name: "static-app-building",
    sourcePath: join(repoRoot, "skills", "static-app-building"),
  },
  {
    name: "static-app-hosting",
    sourcePath: join(repoRoot, "skills", "static-app-hosting"),
  },
  {
    name: "worker-app-building",
    sourcePath: join(repoRoot, "skills", "worker-app-building"),
  },
  {
    name: "worker-app-hosting",
    sourcePath: join(repoRoot, "skills", "worker-app-hosting"),
  },
];

const projectInstructions = `# Governed Deployment App Workspace

This folder is a governed deployment workspace for building GDA apps with the bundled skills and MCP configuration.

## Mandatory First Step

Before creating or editing app files, confirm the GDA MCP server is authenticated and available.

- If MCP auth is missing or GDA tools are unavailable, stop and ask the user to run \`opencode mcp auth gda\`.
- Use \`list_templates\` to choose a supported starter before creating an app.
- For new apps, create/reuse the remote app, prepare its source repository, and clone that repository. The prepared repository is already seeded from the platform-owned starter.
- Do not scaffold a new Worker, Vite, Wrangler, D1, or deployment setup in this wrapper folder.
- Do not run \`npm install\`, \`pnpm install\`, or other package-manager commands inside \`.opencode/\`; that directory is only for agent configuration and skills.
- Do not add npm dependencies, edit \`package.json\` or lockfiles, or create \`pnpm-workspace.yaml\` in an app repository. Dependency changes require a platform/template update.
- Before committing or pushing app changes, run \`git diff --name-only\` and confirm only tenant-editable files changed. Unsupported platform-owned paths will be denied by source-change policy.

## Worker App Rules

For database-backed apps, load and follow the \`worker-app-building\` skill.

- Preserve the starter-owned \`package.json\`, \`wrangler.jsonc\`, \`vite.config.ts\`, \`scripts/\`, and build output contract.
- Edit \`src/\` and \`migrations/\` only.
- Keep the D1 binding name as \`DB\`; the platform provisions the real database at deploy.
- Do not hardcode a real D1 database id or add direct Workers AI bindings.

## Deployment Rules

When the user asks to deploy or publish, load the matching hosting skill and use the GDA MCP tools. The control plane owns canonical builds, resource provisioning, policy checks, and deployment.
`;

// The source bundle uses a non-routable endpoint so operators must select their
// own control plane rather than accidentally sending data to another deployment.
const opencodeConfig = {
  $schema: "https://opencode.ai/config.json",
  mcp: {
    gda: {
      type: "remote",
      url: "https://control-plane.example.com/mcp?codemode=search_and_execute",
    },
  },
};

async function main() {
  const zip = new JSZip();

  // Add the MCP server config so users have everything on first extract.
  zip.file(
    `${ZIP_ROOT}/opencode.json`,
    JSON.stringify(opencodeConfig, null, 2) + "\n",
  );

  // Project-level instructions are loaded by coding agents before optional
  // skills, so they make starter selection the default behavior for users.
  zip.file(`${ZIP_ROOT}/AGENTS.md`, projectInstructions);

  // Add each skill directory under the standard .opencode/skills/ path so
  // referenced materials next to SKILL.md are available after extraction.
  for (const skill of skills) {
    await addDirectoryToZip({
      zip,
      sourceDirectory: skill.sourcePath,
      outputPrefix: `${ZIP_ROOT}/.opencode/skills/${skill.name}`,
    });
  }

  const buffer = await zip.generateAsync({ type: "nodebuffer" });
  await mkdir(outputDir, { recursive: true });
  await writeFile(outputPath, buffer);

  console.log(
    `Bundled ${skills.length} skills + opencode.json into ${outputPath} (root: ${ZIP_ROOT}/)`,
  );
}

async function addDirectoryToZip(input) {
  const entries = await readdir(input.sourceDirectory, { withFileTypes: true });

  for (const entry of entries) {
    const sourcePath = join(input.sourceDirectory, entry.name);
    const outputPath = `${input.outputPrefix}/${relative(input.sourceDirectory, sourcePath)}`;

    if (entry.isDirectory()) {
      await addDirectoryToZip({
        zip: input.zip,
        sourceDirectory: sourcePath,
        outputPrefix: outputPath,
      });
      continue;
    }

    if (entry.isFile()) {
      input.zip.file(outputPath, await readFile(sourcePath, "utf-8"));
    }
  }
}

main().catch((error) => {
  console.error("Failed to bundle skills:", error);
  process.exit(1);
});
