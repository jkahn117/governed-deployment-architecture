import type {
  App,
  SourceRepository,
  SourceRepositoryCredential,
} from "@gda/contracts";
import { templateVersions } from "@gda/template-registry";
import {
  type ArtifactsCreateBinding,
  createArtifactsRepositoryToken,
  describeArtifactsBindingValue,
  getArtifactsCreateBinding,
  readArtifactsRepositoryInfo,
  readArtifactsToken,
  readArtifactsTokenCandidate,
  readArtifactsTokenExpiresAt,
  readStringProperty,
} from "../artifacts/artifacts-gateway.js";
import { createId } from "../util/ids.js";
import { logger } from "../util/logger.js";
import { isRecord } from "../util/records.js";

/**
 * Source repository side-effect boundary for the Application Manager.
 *
 * The Worker uses Cloudflare Artifacts for real source repositories. Unit tests
 * and in-process smoke checks can omit the binding to use deterministic local
 * placeholders, but a configured binding must either succeed or surface its real
 * Artifacts error.
 *
 * A new app repository is seeded by forking the platform-owned golden template
 * repository for the app's template (ADR-0004), so the prepared repo already
 * contains the starter tree a model/developer edits. The fork also gives the
 * tenant's first push a real `before` commit for the build runner's path diff.
 *
 * SHIM(artifacts-test-double): the local-placeholder fallback below is scoped
 * to runs with no ARTIFACTS binding (Node tests / in-process smoke). The real
 * Worker path forks via the binding and does not fall back on binding failures.
 */
export type PreparedSourceRepository = {
  sourceRepository: SourceRepository;
  credential: SourceRepositoryCredential;
};

export type MintedSourceRepositoryCredential = {
  sourceRepository: SourceRepository;
  credential: SourceRepositoryCredential;
};

const artifactsNamespace = "gda";
const deployBranch = "main";
const tokenTtlSeconds = 15 * 60;

// Scoped sub-logger for source repository side-effect operations.
const log = logger.withComponent("source-repositories");

// Naming rule for the platform-owned golden template repositories that app
// repos are forked from. Must match the names the bootstrap tooling pushes to
// (see scripts/bootstrap-template-repos.ts and ADR-0004).
export function goldenTemplateRepositoryName(templateId: string): string {
  return `template-${templateId}`;
}

// Prepares or resolves the app repository and returns only transient credentials.
export async function prepareSourceRepositoryForApp(input: {
  appRecord: App;
  env: unknown;
}): Promise<PreparedSourceRepository> {
  const artifacts = getArtifactsCreateBinding(input.env);

  if (artifacts === undefined) {
    return createLocalPreparedSourceRepository(input.appRecord);
  }

  return createArtifactsPreparedSourceRepository({
    appRecord: input.appRecord,
    artifacts,
  });
}

// Stable repo names use the persisted project name so Artifacts repos are readable
// while retries remain idempotent and independent of mutable slugs.
export function createSourceRepositoryName(appRecord: App): string {
  if (!appRecord.projectName) {
    throw new Error(
      `App ${appRecord.id} is missing required projectName field. This app was created before projectName was added and cannot be used for source repository operations.`,
    );
  }

  return appRecord.projectName;
}

// Mints a short-lived repo credential for an already-prepared app repository
// without mutating app state or re-running the repository-preparation side effect.
export async function mintSourceRepositoryCredentialForApp(input: {
  sourceRepository: SourceRepository;
  appId: string;
  env: unknown;
}): Promise<MintedSourceRepositoryCredential> {
  const artifacts = getArtifactsCreateBinding(input.env);

  if (artifacts === undefined) {
    return createLocalMintedSourceRepositoryCredential(
      input.sourceRepository,
      input.appId,
    );
  }

  try {
    return await mintViaArtifactsBinding({
      artifacts,
      sourceRepository: input.sourceRepository,
    });
  } catch (error: unknown) {
    // Minting a write token is a first-class Artifacts binding operation
    // (ArtifactsRepo.createToken), so there is intentionally no account-API-token
    // (REST) fallback here: routing through the REST API would add an unrelated
    // auth dependency for something the binding already performs and would mask
    // the real binding failure behind a misleading 401. Log the underlying error
    // (e.g. an ArtifactsError code) and rethrow so the actual cause is visible.
    log.error(
      `Artifacts binding failed to mint a write token for repository ` +
        `${input.sourceRepository.repositoryName}: ${describeArtifactsError(error)}`,
    );

    throw error;
  }
}

// Renders an Artifacts binding failure for logs, surfacing the ArtifactsError
// `code`/`numericCode` discriminators when present so the real cause (for example
// NOT_FOUND or INTERNAL_ERROR) is visible rather than a bare message.
function describeArtifactsError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);

  if (isRecord(error)) {
    const code = readStringProperty(error, "code");
    const numericCode =
      typeof error["numericCode"] === "number"
        ? error["numericCode"]
        : undefined;

    if (code !== undefined || numericCode !== undefined) {
      return `${message} (code=${code ?? "?"}, numericCode=${numericCode ?? "?"})`;
    }
  }

  return message;
}

async function mintViaArtifactsBinding(input: {
  artifacts: ArtifactsCreateBinding;
  sourceRepository: SourceRepository;
}): Promise<MintedSourceRepositoryCredential> {
  const createdRepository = await getExistingArtifactsRepository(
    input.artifacts,
    input.sourceRepository.repositoryName,
  );
  const repositoryHandle = createdRepository;
  const repositoryInfo = await readArtifactsRepositoryInfo(repositoryHandle);
  const tokenResult = await createArtifactsRepositoryToken({
    repositoryHandle,
    scope: "write",
    ttlSeconds: tokenTtlSeconds,
    missingTokenMessage: "Artifacts repository did not provide a repo token",
  });
  const gitRemoteUrl =
    readStringProperty(repositoryInfo, "remote") ??
    readStringProperty(createdRepository, "remote") ??
    readStringProperty(repositoryHandle, "remote") ??
    input.sourceRepository.gitRemoteUrl;

  return {
    sourceRepository: {
      ...input.sourceRepository,
      gitRemoteUrl,
      deployBranch:
        readStringProperty(repositoryInfo, "defaultBranch") ??
        readStringProperty(repositoryInfo, "default_branch") ??
        input.sourceRepository.deployBranch,
    },
    credential: createCredentialFromToken(tokenResult),
  };
}

async function createArtifactsPreparedSourceRepository(input: {
  appRecord: App;
  artifacts: ArtifactsCreateBinding;
}): Promise<PreparedSourceRepository> {
  const repositoryName =
    input.appRecord.sourceRepository?.repositoryName ??
    createSourceRepositoryName(input.appRecord);
  // A brand-new repo is seeded by forking the app's golden template repo so the
  // prepared repo already carries the starter tree (ADR-0004). An already-prepared
  // repo is resolved as-is (idempotent re-prepare just mints a fresh token).
  const isNewRepository = input.appRecord.sourceRepository === undefined;
  let lineage: SourceRepository["lineage"];
  let createdRepository: unknown;

  if (isNewRepository) {
    const fork = await forkGoldenTemplateRepository({
      artifacts: input.artifacts,
      templateId: input.appRecord.templateId,
      appRepositoryName: repositoryName,
      appId: input.appRecord.id,
    });
    createdRepository = fork.createdRepository;
    lineage = fork.lineage;
  } else {
    createdRepository = await getArtifactsRepository(
      input.artifacts,
      repositoryName,
    );
    lineage = input.appRecord.sourceRepository?.lineage;
  }

  const repositoryHandle = createdRepository;
  const repositoryInfo = await readArtifactsRepositoryInfo(repositoryHandle);
  const tokenResult =
    readArtifactsTokenCandidate(createdRepository) ??
    (await createArtifactsRepositoryToken({
      repositoryHandle,
      scope: "write",
      ttlSeconds: tokenTtlSeconds,
      missingTokenMessage: "Artifacts repository did not provide a repo token",
    }));
  const token = readArtifactsToken(
    tokenResult,
    "Artifacts token result did not include plaintext token data",
  );
  const gitRemoteUrl =
    readStringProperty(repositoryInfo, "remote") ??
    readStringProperty(createdRepository, "remote") ??
    readStringProperty(repositoryHandle, "remote") ??
    createLocalGitRemoteUrl(repositoryName);

  return {
    sourceRepository: {
      artifactsNamespace,
      repositoryName,
      deployBranch:
        readStringProperty(repositoryInfo, "defaultBranch") ??
        readStringProperty(repositoryInfo, "default_branch") ??
        input.appRecord.sourceRepository?.deployBranch ??
        deployBranch,
      gitRemoteUrl,
      // Only attach lineage when forking produced it; exact optional property
      // types forbid an explicit undefined.
      ...(lineage !== undefined ? { lineage } : {}),
    },
    credential: {
      username: "x",
      password: token,
      expiresAt: readArtifactsTokenExpiresAt(tokenResult, tokenTtlSeconds),
      scopes: ["clone", "pull", "push"],
    },
  };
}

// Repo-level `artifacts.repo:pushed` queue wiring is intentionally sequenced by
// ApplicationManager after these source coordinates are saved. See
// artifacts-event-subscriptions.ts for the account REST SHIM used until a binding
// can manage event subscriptions directly.

// Forks the platform-owned golden template repository into the per-app repo and
// returns the fork result plus the lineage to persist (ADR-0004). The golden
// repo is produced by the bootstrap tooling; a missing/unforkable golden repo is
// a hard error so the gap is visible rather than silently shipping an empty repo.
async function forkGoldenTemplateRepository(input: {
  artifacts: ArtifactsCreateBinding;
  templateId: string;
  appRepositoryName: string;
  appId: string;
}): Promise<{
  createdRepository: unknown;
  lineage: SourceRepository["lineage"];
}> {
  const goldenName = goldenTemplateRepositoryName(input.templateId);

  if (typeof input.artifacts.get !== "function") {
    throw new Error(
      "Artifacts binding does not support get(); cannot fork golden template repo",
    );
  }

  const goldenHandle = await input.artifacts.get(goldenName);

  if (typeof goldenHandle.fork !== "function") {
    log.error(
      `Artifacts golden template repo was not forkable: ${JSON.stringify({
        namespace: artifactsNamespace,
        goldenName,
        appRepositoryName: input.appRepositoryName,
        handle: describeArtifactsBindingValue(goldenHandle),
      })}`,
    );

    throw new Error(
      `golden template repository ${goldenName} was not found or is not forkable`,
    );
  }

  const createdRepository = await goldenHandle.fork(input.appRepositoryName, {
    description: `Source repository for ${input.appId} (forked from ${goldenName})`,
    readOnly: false,
    // Only the deploy branch is needed for the tenant working copy.
    defaultBranchOnly: true,
  });

  return {
    createdRepository,
    lineage: {
      templateRepositoryName: goldenName,
      // Best-effort: record the golden HEAD as the baseline commit when the
      // handle exposes a readable log; never fail preparation over it.
      ...(await readGoldenBaselineCommitSha(goldenHandle)),
    },
  };
}

// Best-effort read of the golden repo HEAD commit for lineage. Returns an empty
// object (so the spread adds nothing) when the log is unavailable or unparsable.
async function readGoldenBaselineCommitSha(
  goldenHandle: unknown,
): Promise<{ baselineCommitSha?: string }> {
  const isAccessibleHandle = goldenHandle !== null &&
    (typeof goldenHandle === "object" || typeof goldenHandle === "function");

  if (!isAccessibleHandle) {
    return {};
  }

  const logMethod = (goldenHandle as { log?: unknown })["log"];

  if (typeof logMethod !== "function") {
    return {};
  }

  try {
    const log = await (goldenHandle as {
      log(options: { ref: string; limit: number }): Promise<unknown>;
    }).log({ ref: deployBranch, limit: 1 });
    const commits = isRecord(log) ? log["commits"] : undefined;
    const head = Array.isArray(commits) ? commits[0] : undefined;
    const commitSha =
      readStringProperty(head, "id") ?? readStringProperty(head, "hash");

    return commitSha !== undefined ? { baselineCommitSha: commitSha } : {};
  } catch {
    return {};
  }
}

// SHIM(artifacts-test-double): deterministic placeholder used only when tests or
// in-process smoke checks intentionally omit the ARTIFACTS binding.
function createLocalPreparedSourceRepository(
  appRecord: App,
): PreparedSourceRepository {
  const templateVersion = templateVersions.find(
    (candidate) => candidate.id === appRecord.templateVersionId,
  );
  const sourceRepository = appRecord.sourceRepository ?? {
    artifactsNamespace,
    repositoryName: createSourceRepositoryName(appRecord),
    deployBranch,
    gitRemoteUrl: createLocalGitRemoteUrl(
      createSourceRepositoryName(appRecord),
    ),
    lineage: {
      templateRepositoryName: goldenTemplateRepositoryName(
        appRecord.templateId,
      ),
      ...(templateVersion !== undefined
        ? { baselineCommitSha: templateVersion.baselineCommitSha }
        : {}),
    },
  };

  return {
    sourceRepository,
    credential: {
      username: `gda-${appRecord.id}`,
      password: createId("credential"),
      expiresAt: new Date(Date.now() + tokenTtlSeconds * 1000).toISOString(),
      scopes: ["clone", "pull", "push"],
    },
  };
}

// SHIM(artifacts-test-double): local/test credential for already-prepared
// placeholder repos.
function createLocalMintedSourceRepositoryCredential(
  sourceRepository: SourceRepository,
  appId: string,
): MintedSourceRepositoryCredential {
  return {
    sourceRepository,
    credential: {
      username: `gda-${appId}`,
      password: createId("credential"),
      expiresAt: new Date(Date.now() + tokenTtlSeconds * 1000).toISOString(),
      scopes: ["clone", "pull", "push"],
    },
  };
}

async function getArtifactsRepository(
  artifacts: ArtifactsCreateBinding,
  repositoryName: string,
): Promise<unknown> {
  if (typeof artifacts.get === "function") {
    return artifacts.get(repositoryName);
  }

  return artifacts.create(repositoryName, {
    description: `Source repository ${repositoryName}`,
    readOnly: false,
    setDefaultBranch: deployBranch,
  });
}

async function getExistingArtifactsRepository(
  artifacts: ArtifactsCreateBinding,
  repositoryName: string,
): Promise<unknown> {
  if (typeof artifacts.get !== "function") {
    throw new Error(
      "Artifacts binding does not support get(); cannot mint source repository token",
    );
  }

  return artifacts.get(repositoryName);
}

function createCredentialFromToken(
  tokenResult: unknown,
): SourceRepositoryCredential {
  return {
    username: "x",
    password: readArtifactsToken(
      tokenResult,
      "Artifacts token result did not include plaintext token data",
    ),
    expiresAt: readArtifactsTokenExpiresAt(tokenResult, tokenTtlSeconds),
    scopes: ["clone", "pull", "push"],
  };
}

function createLocalGitRemoteUrl(repositoryName: string): string {
  return `https://artifacts.local/${artifactsNamespace}/${repositoryName}.git`;
}
