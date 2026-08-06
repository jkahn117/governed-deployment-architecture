/**
 * CI runner manager facade (ADR-0009 migration, tickets 03–04).
 *
 * Domain and Workflow orchestration never import `@cloudflare/ci` or CI binding
 * types. This port exposes the CI-oriented operations the governed path needs:
 * platform-overlay composition, before..after changed-path inspection, install,
 * and bounded output-fact commands.
 *
 * Custody boundary (ADR-0002 / ADR-0009):
 * - Runner snapshots and review-sandbox workspace state are **execution state**
 *   only — handoff, caching, and preview hosting. They are not durable artifact
 *   identity and must not receive deployment or ArtifactStore authority.
 * - `ArtifactStore` is the sole durable custody for built archives. Control-
 *   plane orchestration reads archive bytes from the review sandbox and calls
 *   `artifactStore.put` before transitioning the BuildAttempt to preview-ready.
 *
 * Live execution is CanonicalBuildWorkflow's `CIWorkflow` runner chain. This
 * manager remains the pure platform command-builder surface so domain helpers
 * do not receive CI bindings or execution authority.
 */

import { shellQuote } from "./sandbox-shell.js";
import {
  installDependenciesCommand,
  platformOwnedTemplateOverlayCommand,
} from "./source-commands.js";

export type CiChangedPathsDiffInput = {
  beforeCommitSha: string;
  afterCommitSha: string;
};

export type CiSourceInspectionInput = CiChangedPathsDiffInput & {
  templateId: string;
  editablePaths: string[];
};

/** Inputs for computing deterministic output facts from a built tree. */
export type CiOutputFactsInput = {
  /** Absolute or workspace-relative path to the template output directory. */
  outputDirectory: string;
};

/**
 * Narrow CI runner surface for governed checkout, source inspection, and
 * static-preview execution commands. Domain code builds these shells and
 * hands them to runners; it never receives ArtifactStore or deployer handles.
 */
export type CiRunnerManager = {
  /** Emits one bounded versioned JSON object after comparison fetch and overlay. */
  buildSourceInspectionCommand(input: CiSourceInspectionInput): string;
  /**
   * Overlay-only shell fragment for refreshing platform-owned files onto a
   * checked-out workspace (complement of tenant editable paths).
   */
  buildPlatformOverlayCommand(input: {
    templateId: string;
    workspaceDir: string;
    editablePaths: string[];
  }): string;
  /**
   * Dependency install shell. Must run only after durable source-policy allow
   * (ADR-0004 / ADR-0009). CI runners never receive durable-storage credentials.
   */
  buildInstallDependenciesCommand(): string;
  /** Emits one bounded versioned JSON object containing manifest and file facts. */
  buildOutputFactsCommand(
    input: CiOutputFactsInput & {
      templateId: string;
      editablePaths: string[];
    },
  ): string;
};

/**
 * Pure CI runner manager: builds shell commands without a live CI binding.
 * compose.ts attaches this so domain code can depend on Services.ciRunnerManager.
 */
export function createCiRunnerManager(): CiRunnerManager {
  return {
    buildSourceInspectionCommand(input) {
      const factsScript = [
        "const fs=require('node:fs')",
        "const paths=fs.readFileSync(process.argv[1],'utf8').split('\\n').map(v=>v.trim()).filter(Boolean)",
        "if(paths.length>2000||paths.some(v=>v.length>1024))throw new Error('source facts exceed path limits')",
        "const value={version:1,kind:'source-inspection',beforeCommitSha:process.env.BEFORE_SHA,afterCommitSha:process.env.AFTER_SHA,changedPaths:paths}",
        "const json=JSON.stringify(value)",
        "if(Buffer.byteLength(json)>65536)throw new Error('source facts exceed output limit')",
        "process.stdout.write(json)",
      ].join(";");
      return [
        "comparison_dir=$(mktemp -d)",
        "trap 'rm -rf \"$comparison_dir\"' EXIT",
        'git init -q "$comparison_dir"',
        'git -C "$comparison_dir" remote add origin "$ARTIFACTS_REMOTE"',
        'git -c http.extraHeader="Authorization: Bearer $ARTIFACTS_TOKEN" -C "$comparison_dir" fetch -q --depth=1 origin "$BEFORE_SHA"',
        'before_object=$(git -C "$comparison_dir" rev-parse FETCH_HEAD)',
        'git -c http.extraHeader="Authorization: Bearer $ARTIFACTS_TOKEN" -C "$comparison_dir" fetch -q --depth=1 origin "$AFTER_SHA"',
        'after_object=$(git -C "$comparison_dir" rev-parse FETCH_HEAD)',
        'git -C "$comparison_dir" diff --name-only "$before_object" "$after_object" > "$comparison_dir/paths"',
        platformOwnedTemplateOverlayCommand(input.templateId, "/workspace", input.editablePaths),
        `node -e ${shellQuote(factsScript)} "$comparison_dir/paths"`,
      ].join(" && ");
    },
    buildPlatformOverlayCommand(input) {
      return platformOwnedTemplateOverlayCommand(
        input.templateId,
        input.workspaceDir,
        input.editablePaths,
      );
    },
    buildInstallDependenciesCommand() {
      return installDependenciesCommand();
    },
    buildOutputFactsCommand(input) {
      const factsScript = [
        "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')",
        "const root=process.argv[1]",
        "const walk=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)])",
        "const files=walk(root).map(v=>path.relative(root,v).split(path.sep).join('/')).sort()",
        "if(files.length>2000||files.some(v=>v.length>1024))throw new Error('output facts exceed path limits')",
        "const lines=files.map(v=>crypto.createHash('sha256').update(fs.readFileSync(path.join(root,v))).digest('hex')+'  ./'+v+'\\n').join('')",
        "const manifestHash=crypto.createHash('sha256').update(lines).digest('hex')",
        "const value={version:1,kind:'build-output',manifestHash,outputDirectory:process.argv[2],outputFiles:files.map(v=>'./'+v)}",
        "const json=JSON.stringify(value)",
        "if(Buffer.byteLength(json)>65536)throw new Error('output facts exceed output limit')",
        "process.stdout.write(json)",
      ].join(";");
      return [
        platformOwnedTemplateOverlayCommand(input.templateId, "/workspace", input.editablePaths),
        `node -e ${shellQuote(factsScript)} ${shellQuote(`/workspace/${input.outputDirectory}`)} ${shellQuote(input.outputDirectory)}`,
      ].join(" && ");
    },
  };
}

/** Test double that records command-builder calls for contract tests. */
export function createRecordingCiRunnerManager(): CiRunnerManager & {
  diffs: CiChangedPathsDiffInput[];
  overlays: Array<{ templateId: string; workspaceDir: string; editablePaths: string[] }>;
  outputFacts: CiOutputFactsInput[];
  installCalls: number;
} {
  const diffs: CiChangedPathsDiffInput[] = [];
  const overlays: Array<{ templateId: string; workspaceDir: string; editablePaths: string[] }> = [];
  const outputFacts: CiOutputFactsInput[] = [];
  let installCalls = 0;
  const inner = createCiRunnerManager();

  return {
    diffs,
    overlays,
    outputFacts,
    get installCalls() {
      return installCalls;
    },
    buildSourceInspectionCommand(input) {
      diffs.push(input);
      overlays.push({
        templateId: input.templateId,
        workspaceDir: "/workspace",
        editablePaths: input.editablePaths,
      });
      return inner.buildSourceInspectionCommand(input);
    },
    buildPlatformOverlayCommand(input) {
      overlays.push(input);
      return inner.buildPlatformOverlayCommand(input);
    },
    buildInstallDependenciesCommand() {
      installCalls += 1;
      return inner.buildInstallDependenciesCommand();
    },
    buildOutputFactsCommand(input) {
      outputFacts.push(input);
      overlays.push({
        templateId: input.templateId,
        workspaceDir: "/workspace",
        editablePaths: input.editablePaths,
      });
      return inner.buildOutputFactsCommand(input);
    },
  };
}
