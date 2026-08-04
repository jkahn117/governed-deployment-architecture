import type { App } from "@gda/contracts";
import type { ArtifactsManager } from "../platforms/artifacts/artifacts-manager.js";
import type { BuildSourceSelection } from "../platforms/build-runner/build-runner.js";
import { logger } from "../lib.js";

/**
 * Resolves the source checkout mode for a canonical build.
 *
 * Apps without a prepared source repo build from the template baseline. Once an
 * app is Artifacts-backed, builds must checkout the pushed commit; silently
 * falling back to the baseline would deploy stale source.
 */

// Scoped sub-logger for build source selection diagnostics.
const log = logger.withComponent("source-selection");
export async function createBuildSourceSelection(input: {
  appRecord: App;
  templateId: string;
  templateVersionId: string;
  beforeCommitSha: string | undefined;
  afterCommitSha: string;
  // Tenant-editable path roots the platform-owned overlay must preserve (template
  // editablePaths + the always-editable docs allowlist). Only used on the
  // artifacts-checkout path; template-baseline builds need no overlay.
  editablePaths: string[];
  artifactsManager?: ArtifactsManager;
}): Promise<BuildSourceSelection> {
  const baselineSource: BuildSourceSelection = {
    kind: "template-baseline",
    templateId: input.templateId,
    templateVersionId: input.templateVersionId,
  };

  if (input.appRecord.sourceRepository === undefined) {
    log.info("build source selection", {
      appId: input.appRecord.id,
      selectedSourceKind: "template-baseline",
      reason: "app has no source repository",
      afterCommitSha: shortSha(input.afterCommitSha),
    });
    return baselineSource;
  }

  const artifacts = input.artifactsManager;

  if (artifacts === undefined) {
    log.error("build source selection cannot checkout Artifacts source", {
      appId: input.appRecord.id,
      repositoryName: input.appRecord.sourceRepository.repositoryName,
      artifactsNamespace: input.appRecord.sourceRepository.artifactsNamespace,
      reason: "ARTIFACTS binding unavailable",
      afterCommitSha: shortSha(input.afterCommitSha),
    });
    throw new Error(
      `artifacts checkout requires ARTIFACTS binding for source repository app: ${input.appRecord.id}`,
    );
  }

  const beforeCommitSha = input.beforeCommitSha
    ?? input.appRecord.sourceRepository.lineage?.baselineCommitSha;

  if (beforeCommitSha === undefined) {
    throw new Error(
      `artifacts checkout requires source repository lineage baselineCommitSha: ${input.appRecord.id}`,
    );
  }

  const repositoryName = input.appRecord.sourceRepository.repositoryName ?? input.appRecord.slug;
  // Only the read token is needed from the binding. The remote URL is already
  // persisted on the app's sourceRepository (saved when the repo was forked);
  // the ArtifactsRepo RPC stub does not expose data properties at runtime.
  const tokenResult = await artifacts.createRepositoryToken({
    repositoryName,
    scope: "read",
    ttlSeconds: artifactsReadTokenTtlSeconds,
  });

  log.info("build source selection", {
    appId: input.appRecord.id,
    repositoryName: input.appRecord.sourceRepository.repositoryName,
    artifactsNamespace: input.appRecord.sourceRepository.artifactsNamespace,
    selectedSourceKind: "artifacts-checkout",
    beforeCommitSha: shortSha(beforeCommitSha),
    afterCommitSha: shortSha(input.afterCommitSha),
  });

  return {
    kind: "artifacts-checkout",
    templateId: input.templateId,
    templateVersionId: input.templateVersionId,
    remoteUrl: input.appRecord.sourceRepository.gitRemoteUrl,
    beforeCommitSha,
    afterCommitSha: input.afterCommitSha,
    readToken: tokenResult.plaintext,
    editablePaths: input.editablePaths,
  };
}

function shortSha(commitSha: string): string {
  return commitSha.slice(0, 8);
}

const artifactsReadTokenTtlSeconds = 15 * 60;
