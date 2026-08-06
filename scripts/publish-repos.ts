import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2).filter((arg) => arg !== "--");

/** Publishes full history to GitLab and a snapshot-only history to the public mirrors. */
function main(): void {
  if (args.includes("--help") || args.includes("-h")) {
    usage();
    return;
  }

  const unknownOption = args.find((arg) => arg !== "--apply");
  if (unknownOption !== undefined) {
    throw new Error(`Unknown option: ${unknownOption}`);
  }

  const apply = args.includes("--apply");
  assertPublicationState();
  refreshRemoteRefs();

  const mainCommit = revParse("refs/heads/main");
  const gitlabMainCommit = revParse("refs/remotes/gitlab/main");
  if (!isAncestor(gitlabMainCommit, mainCommit)) {
    throw new Error("Local main has diverged from gitlab/main; reconcile it before publishing");
  }

  const githubPublicCommit = revParse("refs/remotes/github/main");
  const gitlabPublicCommit = revParse("refs/remotes/gitlab/public-main");
  const localPublicCommit = tryRevParse("refs/heads/public-main");
  const mainTree = revParse(`${mainCommit}^{tree}`);
  const publicBaseCommit = resolvePublicBase(
    githubPublicCommit,
    gitlabPublicCommit,
    localPublicCommit,
    mainTree,
  );
  assertSafePublicHistory(publicBaseCommit, mainCommit);
  const publicTree = revParse(`${publicBaseCommit}^{tree}`);
  const needsInternalPush = mainCommit !== gitlabMainCommit;
  const needsPublicSnapshot = mainTree !== publicTree;
  const needsPublicSync =
    githubPublicCommit !== publicBaseCommit ||
    gitlabPublicCommit !== publicBaseCommit ||
    localPublicCommit !== publicBaseCommit;

  printPlan(mainCommit, publicBaseCommit, needsInternalPush, needsPublicSnapshot, needsPublicSync);
  if (!apply) {
    console.log("\nPreview only. Rerun with --apply to publish.");
    return;
  }

  if (needsInternalPush) {
    runGit(["push", "gitlab", `${mainCommit}:refs/heads/main`]);
  }

  let publicCommit = publicBaseCommit;
  if (needsPublicSnapshot) {
    publicCommit = runGit(
      ["commit-tree", mainTree, "-p", publicBaseCommit],
      "chore: update public snapshot\n",
    );
  }

  if (needsPublicSnapshot || needsPublicSync) {
    updateLocalPublicBranch(publicCommit, localPublicCommit);
    runGit(["push", "github", `${publicCommit}:refs/heads/main`]);
    runGit(["push", "gitlab", `${publicCommit}:refs/heads/public-main`]);
  }

  console.log("\nPublication complete.");
}

/** Rejects states that could publish uncommitted tracked content or the wrong branch. */
function assertPublicationState(): void {
  if (runGit(["branch", "--show-current"]) !== "main") {
    throw new Error("Run this command from the main branch");
  }

  if (runGit(["status", "--porcelain", "--untracked-files=no"]) !== "") {
    throw new Error("Commit or restore tracked worktree and index changes before publishing");
  }

  runGit(["remote", "get-url", "gitlab"]);
  runGit(["remote", "get-url", "github"]);
}

/** Refreshes only the three branches used by the publication workflow. */
function refreshRemoteRefs(): void {
  console.log("Refreshing publication refs...");
  runGit(["fetch", "--quiet", "gitlab", "+refs/heads/main:refs/remotes/gitlab/main"]);
  runGit(["fetch", "--quiet", "gitlab", "+refs/heads/public-main:refs/remotes/gitlab/public-main"]);
  runGit(["fetch", "--quiet", "github", "+refs/heads/main:refs/remotes/github/main"]);
}

/** Selects a common public tip, including recovery after one of two mirror pushes failed. */
function resolvePublicBase(
  githubCommit: string,
  gitlabCommit: string,
  localCommit: string | undefined,
  mainTree: string,
): string {
  if (githubCommit === gitlabCommit) {
    if (
      localCommit === undefined ||
      localCommit === githubCommit ||
      isAncestor(localCommit, githubCommit)
    ) {
      return githubCommit;
    }

    if (isRecoverableSnapshot(githubCommit, localCommit, mainTree)) {
      return localCommit;
    }
  }

  if (
    localCommit !== undefined &&
    (localCommit === githubCommit || localCommit === gitlabCommit) &&
    isAncestor(githubCommit, localCommit) &&
    isAncestor(gitlabCommit, localCommit)
  ) {
    return localCommit;
  }

  throw new Error(
    "Public branches disagree; reconcile github/main, gitlab/public-main, and local public-main first",
  );
}

/** Ensures a retry uses only the direct snapshot commit created before a failed push. */
function isRecoverableSnapshot(
  remoteCommit: string,
  localCommit: string | undefined,
  mainTree: string,
): boolean {
  if (localCommit === undefined) {
    return false;
  }

  return (
    runGit(["rev-list", "--parents", "-n", "1", localCommit]) ===
      `${localCommit} ${remoteCommit}` &&
    revParse(`${localCommit}^{tree}`) === mainTree &&
    runGit(["log", "-1", "--format=%s", localCommit]) === "chore: update public snapshot"
  );
}

/** Prevents a public snapshot commit from making internal main history reachable. */
function assertSafePublicHistory(publicCommit: string, mainCommit: string): void {
  if (runGit(["rev-list", "--min-parents=2", publicCommit]) !== "") {
    throw new Error(
      "Public history contains a merge commit; refusing to risk exposing another history",
    );
  }

  if (hasCommonAncestor(publicCommit, mainCommit)) {
    throw new Error(
      "Public and internal histories share ancestry; refusing to publish private history",
    );
  }
}

/** Prints the commits and tracked files that the explicit apply step would publish. */
function printPlan(
  mainCommit: string,
  publicBaseCommit: string,
  needsInternalPush: boolean,
  needsPublicSnapshot: boolean,
  needsPublicSync: boolean,
): void {
  console.log("\nGitLab main:");
  if (needsInternalPush) {
    console.log(runGit(["log", "--oneline", `refs/remotes/gitlab/main..${mainCommit}`]));
  } else {
    console.log("  already current");
  }

  console.log("\nPublic snapshot:");
  if (needsPublicSnapshot) {
    const summary = runGit(["diff", "--stat", publicBaseCommit, mainCommit]);
    console.log(summary === "" ? "  no tracked file changes" : summary);
  } else {
    console.log("  tracked tree already current");
  }

  if (needsPublicSync) {
    console.log("  public mirror refs will be synchronized");
  }
  if (!needsInternalPush && !needsPublicSnapshot && !needsPublicSync) {
    console.log("\nAll publication refs are current.");
  }
}

/** Moves the local snapshot branch only after all publication checks have passed. */
function updateLocalPublicBranch(publicCommit: string, previousCommit: string | undefined): void {
  const expectedCommit = previousCommit ?? "0".repeat(publicCommit.length);
  const updateArgs = ["update-ref", "refs/heads/public-main", publicCommit, expectedCommit];
  runGit(updateArgs);
}

function revParse(ref: string): string {
  return runGit(["rev-parse", "--verify", ref]);
}

function tryRevParse(ref: string): string | undefined {
  const result = spawnGit(["rev-parse", "--verify", ref]);
  if (result.status === 0) {
    return result.stdout.trim();
  }
  if (result.status === 128) {
    return undefined;
  }
  throw gitFailure(["rev-parse", "--verify", ref], result);
}

function isAncestor(ancestor: string, descendant: string): boolean {
  const gitArgs = ["merge-base", "--is-ancestor", ancestor, descendant];
  const result = spawnGit(gitArgs);
  if (result.status === 0 || result.status === 1) {
    return result.status === 0;
  }
  throw gitFailure(gitArgs, result);
}

function hasCommonAncestor(leftCommit: string, rightCommit: string): boolean {
  const gitArgs = ["merge-base", leftCommit, rightCommit];
  const result = spawnGit(gitArgs);
  if (result.status === 0 || result.status === 1) {
    return result.status === 0;
  }
  throw gitFailure(gitArgs, result);
}

function runGit(gitArgs: string[], input?: string): string {
  const result = spawnGit(gitArgs, input);
  if (result.status !== 0) {
    throw gitFailure(gitArgs, result);
  }

  if (result.stderr.trim() !== "") {
    process.stderr.write(result.stderr);
  }
  return result.stdout.trim();
}

function spawnGit(gitArgs: string[], input?: string): SpawnSyncReturns<string> {
  const result = spawnSync("git", gitArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
    input,
  });

  if (result.error !== undefined) {
    throw result.error;
  }
  return result;
}

function gitFailure(gitArgs: string[], result: SpawnSyncReturns<string>): Error {
  return new Error(
    result.stderr?.trim() || `git ${gitArgs.join(" ")} failed with status ${String(result.status)}`,
  );
}

function usage(): void {
  console.log(`Usage: pnpm run publish:repos [-- --apply]

Without --apply, refreshes refs and previews the internal commits and public
snapshot changes. With --apply, pushes main to GitLab, creates one snapshot
commit from main's tracked tree, and fast-forwards GitHub main plus GitLab
public-main. The command never force-pushes.`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
