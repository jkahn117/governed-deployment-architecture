import type { App } from "@gda/contracts";
import {
  createArtifactsRepositoryToken,
  getArtifactsGetBinding,
  readArtifactsRepositoryInfo,
  readArtifactsToken,
  readStringProperty,
} from "../artifacts/artifacts-gateway.js";
import type { BuildSourceSelection } from "../build-runner/build-runner.js";
import { logger } from "../util/logger.js";
import { isRecord } from "../util/records.js";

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
  env: unknown;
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

  const artifacts = getArtifactsGetBinding(input.env);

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

  const repository = await artifacts.get(input.appRecord.sourceRepository.repositoryName);
  const repositoryHandle = repository;
  const repositoryInfo = await readArtifactsRepositoryInfo(repositoryHandle);
  const tokenResult = await createArtifactsReadToken({
    repositoryHandle,
    repositoryName: input.appRecord.sourceRepository.repositoryName,
  });
  const artifactsReadToken = readArtifactsToken(
    tokenResult,
    "Artifacts read token result did not include plaintext token data",
  );
  const remoteUrl = readStringProperty(repositoryInfo, "remote")
    ?? readStringProperty(repository, "remote")
    ?? readStringProperty(repositoryHandle, "remote")
    ?? input.appRecord.sourceRepository.gitRemoteUrl;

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
    remoteUrl,
    beforeCommitSha,
    afterCommitSha: input.afterCommitSha,
    readToken: artifactsReadToken,
    editablePaths: input.editablePaths,
  };
}

function shortSha(commitSha: string): string {
  return commitSha.slice(0, 8);
}

const artifactsReadTokenTtlSeconds = 15 * 60;

// Mints the short-lived read token used to checkout source for a build. Minting
// is a first-class Artifacts binding operation (ArtifactsRepo.createToken), so
// there is intentionally no account-API-token (REST) fallback here — see the
// binding rule in the root AGENTS.md. A binding that cannot mint surfaces as an
// error rather than silently routing through REST and masking the real failure.
async function createArtifactsReadToken(input: {
  repositoryHandle: unknown;
  repositoryName: string;
}): Promise<unknown> {
  return createArtifactsRepositoryToken({
    repositoryHandle: input.repositoryHandle,
    scope: "read",
    ttlSeconds: artifactsReadTokenTtlSeconds,
    missingTokenMessage:
      `Artifacts repository ${input.repositoryName} did not provide a read token`,
  });
}
