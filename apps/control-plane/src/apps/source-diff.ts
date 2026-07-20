import {
  type DiffAppSourceRequest,
  type SourceDiffFile,
  type SourceDiffFileStatus,
  diffAppSourceResponseSchema,
  gitCommitShaSchema,
} from "@gda/contracts";
import {
  asArtifactsContentRepo,
  decodeArtifactsBlob,
  type ArtifactsContentRepo,
  type ArtifactsTreeEntry,
} from "../artifacts/artifacts-content.js";
import { getArtifactsGetBinding } from "../artifacts/artifacts-gateway.js";
import type { CallerContext } from "../identity.js";
import {
  type JsonResult,
  badRequest,
  notFound,
  serverError,
  serviceUnavailable,
} from "../http/json.js";
import type { ControlPlaneRepository } from "../persistence/repository.js";
import { logger } from "../util/logger.js";

/**
 * Diff tab: compare source trees of two retained AppVersions via Artifacts
 * binding content reads (readCommit / readTree / readBlob). No Sandbox, no git
 * clone, no REST/account-token fallback — binding-only.
 *
 * Generated wrangler types omit these methods; the live RPC stub implements them
 * (see artifacts-content.ts). We cast through asArtifactsContentRepo and call
 * methods directly.
 */

const log = logger.withComponent("source-diff");

// Prototype caps keep the dashboard payload and Artifacts work bounded.
const MAX_FILES = 20;
const MAX_FILE_BYTES = 64 * 1024;
// Bound recursive tree walks so a pathological repo cannot explode CPU/memory.
const MAX_TREE_ENTRIES = 5_000;

export async function diffAppSource(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: DiffAppSourceRequest;
  env: unknown;
}): Promise<JsonResult> {
  const { repository, caller, request, env } = input;
  const appRecord = await repository.getApp(request.appId);

  if (appRecord === undefined || appRecord.tenantId !== caller.tenantId) {
    return notFound("app was not found");
  }

  if (appRecord.sourceRepository === undefined) {
    return badRequest("app has no prepared source repository");
  }

  if (request.baseAppVersionId === request.headAppVersionId) {
    return badRequest("base and head app versions must differ");
  }

  const baseVersion = await repository.getAppVersion(request.baseAppVersionId);
  const headVersion = await repository.getAppVersion(request.headAppVersionId);

  if (
    baseVersion === undefined
    || baseVersion.appId !== request.appId
    || baseVersion.tenantId !== caller.tenantId
  ) {
    return notFound("base app version was not found");
  }

  if (
    headVersion === undefined
    || headVersion.appId !== request.appId
    || headVersion.tenantId !== caller.tenantId
  ) {
    return notFound("head app version was not found");
  }

  const baseCommitSha = gitCommitShaSchema.parse(baseVersion.sourceIdentity.commitSha);
  const headCommitSha = gitCommitShaSchema.parse(headVersion.sourceIdentity.commitSha);

  // Same commit: no content work; return empty file list for a clean empty state.
  if (baseCommitSha === headCommitSha) {
    return {
      status: 200,
      body: diffAppSourceResponseSchema.parse({
        base: {
          appVersionId: baseVersion.id,
          sourceIdentity: baseVersion.sourceIdentity,
        },
        head: {
          appVersionId: headVersion.id,
          sourceIdentity: headVersion.sourceIdentity,
        },
        filesChanged: 0,
        files: [],
      }),
    };
  }

  const artifacts = getArtifactsGetBinding(env);
  if (artifacts === undefined) {
    return serviceUnavailable("ARTIFACTS binding was not available");
  }

  const repositoryName = appRecord.sourceRepository.repositoryName;

  try {
    const repoHandle = await artifacts.get(repositoryName);
    const contentRepo = asArtifactsContentRepo(repoHandle);
    const { filesChanged, files } = await diffSourceViaArtifacts({
      contentRepo,
      baseCommitSha,
      headCommitSha,
    });

    return {
      status: 200,
      body: diffAppSourceResponseSchema.parse({
        base: {
          appVersionId: baseVersion.id,
          sourceIdentity: baseVersion.sourceIdentity,
        },
        head: {
          appVersionId: headVersion.id,
          sourceIdentity: headVersion.sourceIdentity,
        },
        filesChanged,
        files,
      }),
    };
  } catch (error) {
    log.error("source diff failed", {
      appId: appRecord.id,
      repositoryName,
      baseCommitSha: baseCommitSha.slice(0, 8),
      headCommitSha: headCommitSha.slice(0, 8),
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return serverError(
      error instanceof Error ? error.message : "source diff failed",
    );
  }
}

// Path-keyed blob map for one commit tree (flat: "src/index.ts" → blob hash).
type PathBlobMap = Map<string, string>;

async function diffSourceViaArtifacts(input: {
  contentRepo: ArtifactsContentRepo;
  baseCommitSha: string;
  headCommitSha: string;
}): Promise<{ filesChanged: number; files: SourceDiffFile[] }> {
  const baseCommit = await input.contentRepo.readCommit(input.baseCommitSha);
  const headCommit = await input.contentRepo.readCommit(input.headCommitSha);

  if (typeof baseCommit.treeHash !== "string" || baseCommit.treeHash.length === 0) {
    throw new Error(`readCommit(${input.baseCommitSha.slice(0, 8)}) returned no treeHash`);
  }
  if (typeof headCommit.treeHash !== "string" || headCommit.treeHash.length === 0) {
    throw new Error(`readCommit(${input.headCommitSha.slice(0, 8)}) returned no treeHash`);
  }

  const basePaths = await flattenTree(input.contentRepo, baseCommit.treeHash);
  const headPaths = await flattenTree(input.contentRepo, headCommit.treeHash);

  const changes = listPathChanges(basePaths, headPaths);
  const filesChanged = changes.length;
  const selected = changes.slice(0, MAX_FILES);

  const files: SourceDiffFile[] = [];
  for (const change of selected) {
    files.push(await loadChangedFile(input.contentRepo, change));
  }

  return { filesChanged, files };
}

// Walks a tree recursively into a flat path → blob-hash map.
async function flattenTree(
  contentRepo: ArtifactsContentRepo,
  rootTreeHash: string,
): Promise<PathBlobMap> {
  const paths: PathBlobMap = new Map();
  let entriesSeen = 0;

  async function walk(treeHash: string, prefix: string): Promise<void> {
    const entries = await contentRepo.readTree(treeHash);
    if (!Array.isArray(entries)) {
      throw new Error(`readTree(${treeHash.slice(0, 8)}) did not return an array`);
    }

    for (const entry of entries) {
      entriesSeen += 1;
      if (entriesSeen > MAX_TREE_ENTRIES) {
        throw new Error(`source tree exceeded ${MAX_TREE_ENTRIES} entries`);
      }

      const name = entry.name;
      if (typeof name !== "string" || name.length === 0) {
        continue;
      }
      const path = prefix.length === 0 ? name : `${prefix}/${name}`;
      const entryType = normalizeTreeEntryType(entry);

      if (entryType === "tree") {
        await walk(entry.hash, path);
      } else if (entryType === "blob") {
        if (typeof entry.hash === "string" && entry.hash.length > 0) {
          paths.set(path, entry.hash);
        }
      }
    }
  }

  await walk(rootTreeHash, "");
  return paths;
}

function normalizeTreeEntryType(entry: ArtifactsTreeEntry): "blob" | "tree" | "other" {
  if (entry.type === "blob" || entry.type === "tree") {
    return entry.type;
  }
  // Mode fallback when type is omitted: git tree modes 040000 = tree, 100644/100755 = blob.
  if (typeof entry.mode === "string" && entry.mode.startsWith("04")) {
    return "tree";
  }
  if (typeof entry.mode === "string" && entry.mode.startsWith("10")) {
    return "blob";
  }
  return "other";
}

type PathChange = {
  path: string;
  status: SourceDiffFileStatus;
  baseBlobHash?: string;
  headBlobHash?: string;
};

function listPathChanges(base: PathBlobMap, head: PathBlobMap): PathChange[] {
  const changes: PathChange[] = [];
  const allPaths = new Set<string>([...base.keys(), ...head.keys()]);
  const sorted = [...allPaths].sort();

  for (const path of sorted) {
    const baseHash = base.get(path);
    const headHash = head.get(path);

    if (baseHash === undefined && headHash !== undefined) {
      changes.push({ path, status: "added", headBlobHash: headHash });
    } else if (baseHash !== undefined && headHash === undefined) {
      changes.push({ path, status: "deleted", baseBlobHash: baseHash });
    } else if (
      baseHash !== undefined
      && headHash !== undefined
      && baseHash !== headHash
    ) {
      changes.push({
        path,
        status: "modified",
        baseBlobHash: baseHash,
        headBlobHash: headHash,
      });
    }
  }

  return changes;
}

async function loadChangedFile(
  contentRepo: ArtifactsContentRepo,
  change: PathChange,
): Promise<SourceDiffFile> {
  let before: string | undefined;
  let after: string | undefined;
  let truncated = false;
  let binary = false;

  if (change.baseBlobHash !== undefined) {
    const blob = await decodeArtifactsBlob(
      await contentRepo.readBlob(change.baseBlobHash),
      MAX_FILE_BYTES,
    );
    if (blob.kind === "binary") {
      binary = true;
    } else if (blob.kind === "text") {
      before = blob.contents;
      truncated = truncated || blob.truncated;
    }
  }

  if (change.headBlobHash !== undefined) {
    const blob = await decodeArtifactsBlob(
      await contentRepo.readBlob(change.headBlobHash),
      MAX_FILE_BYTES,
    );
    if (blob.kind === "binary") {
      binary = true;
    } else if (blob.kind === "text") {
      after = blob.contents;
      truncated = truncated || blob.truncated;
    }
  }

  return {
    path: change.path,
    status: change.status,
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(binary ? { binary: true } : {}),
  };
}
