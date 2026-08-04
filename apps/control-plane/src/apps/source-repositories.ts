import type {
  App,
  SourceRepository,
  SourceRepositoryCredential,
} from "@gda/contracts";
import { templateVersions } from "@gda/template-registry";
import type { ArtifactsManager } from "../platforms/artifacts/artifacts-manager.js";
import { createId, isRecord, logger } from "../lib.js";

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
  requiresPushEventWiring: boolean;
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
  artifactsManager: ArtifactsManager | undefined;
}): Promise<PreparedSourceRepository> {
  const artifacts = input.artifactsManager;

  if (artifacts === undefined) {
    return createLocalPreparedSourceRepository(input.appRecord);
  }

  return createArtifactsPreparedSourceRepository({
    appRecord: input.appRecord,
    artifacts,
  });
}

// Derives the Artifacts repository name from the app's naming identity.
// New apps use `slug` as the Artifacts repo name; old apps fall back to a stored
// `repositoryName` (already prepared) then `projectName` (legacy generated name).
export function createSourceRepositoryName(appRecord: App): string {
  return appRecord.sourceRepository?.repositoryName
    ?? appRecord.projectName
    ?? appRecord.slug;
}

// Mints a short-lived repo credential for an already-prepared app repository
// without mutating app state or re-running the repository-preparation side effect.
export async function mintSourceRepositoryCredentialForApp(input: {
  sourceRepository: SourceRepository;
  appId: string;
  artifactsManager: ArtifactsManager | undefined;
}): Promise<MintedSourceRepositoryCredential> {
  const artifacts = input.artifactsManager;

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
  artifacts: ArtifactsManager;
  sourceRepository: SourceRepository;
}): Promise<MintedSourceRepositoryCredential> {
  const repositoryName = input.sourceRepository.repositoryName;
  if (repositoryName === undefined) {
    throw new Error("source repository name is required to mint a credential");
  }

  // Only the token is needed from the binding. The ArtifactsRepo handle returned
  // by get() is an RPC stub that exposes methods (createToken, fork, …) but not
  // data properties like remote/defaultBranch at runtime, so the persisted
  // sourceRepository coordinates are returned unchanged.
  const tokenResult = await input.artifacts.createRepositoryToken({
    repositoryName,
    scope: "write",
    ttlSeconds: tokenTtlSeconds,
  });

  return {
    sourceRepository: input.sourceRepository,
    credential: createCredentialFromToken(tokenResult),
  };
}

async function createArtifactsPreparedSourceRepository(input: {
  appRecord: App;
  artifacts: ArtifactsManager;
}): Promise<PreparedSourceRepository> {
  const repositoryName = createSourceRepositoryName(input.appRecord);
  // A brand-new repo is seeded by forking the app's golden template repo so the
  // prepared repo already carries the starter tree (ADR-0004). An already-prepared
  // repo is resolved as-is (idempotent re-prepare just mints a fresh token).
  const isNewRepository = input.appRecord.sourceRepository === undefined;
  let lineage: SourceRepository["lineage"];
  let createdRepository: ArtifactsCreateRepoResult | undefined;
  let existingRepositoryToken: ArtifactsCreateTokenResult | undefined;
  // deployBranch and gitRemoteUrl are read from the fork result for new repos,
  // or from the persisted sourceRepository for existing repos. The ArtifactsRepo
  // RPC stub returned by get() does not expose these data properties at runtime.
  let resolvedDeployBranch: string;
  let resolvedGitRemoteUrl: string;

  if (isNewRepository) {
    const fork = await forkGoldenTemplateRepository({
      artifacts: input.artifacts,
      templateId: input.appRecord.templateId,
      appRepositoryName: repositoryName,
      appId: input.appRecord.id,
    });
    createdRepository = fork.createdRepository;
    lineage = fork.lineage;
    resolvedDeployBranch = createdRepository.defaultBranch;
    resolvedGitRemoteUrl = createdRepository.remote;
  } else {
    const existingSourceRepository = input.appRecord.sourceRepository;
    existingRepositoryToken = await input.artifacts.createRepositoryToken({
      repositoryName,
      scope: "write",
      ttlSeconds: tokenTtlSeconds,
    });
    lineage = existingSourceRepository?.lineage;
    resolvedDeployBranch = existingSourceRepository!.deployBranch;
    resolvedGitRemoteUrl = existingSourceRepository!.gitRemoteUrl;
  }

  const tokenResult = createdRepository !== undefined
    ? {
        plaintext: createdRepository.token,
        expiresAt: createdRepository.tokenExpiresAt,
      }
    : existingRepositoryToken;

  if (tokenResult === undefined) {
    throw new Error("Artifacts repository token was not returned");
  }

  return {
    sourceRepository: {
      artifactsNamespace,
      repositoryName,
      deployBranch: resolvedDeployBranch,
      gitRemoteUrl: resolvedGitRemoteUrl,
      // Only attach lineage when forking produced it; exact optional property
      // types forbid an explicit undefined.
      ...(lineage !== undefined ? { lineage } : {}),
    },
    credential: {
      username: "x",
      password: tokenResult.plaintext,
      expiresAt: tokenResult.expiresAt,
      scopes: ["clone", "pull", "push"],
    },
    // Binding-backed repositories rely on real Artifacts push events for builds.
    requiresPushEventWiring: true,
  };
}

// Repo-level `artifacts.repo:pushed` queue wiring is intentionally sequenced by
// ApplicationManager after these source coordinates are saved. See
// ArtifactsManager composes the management-only Event Subscriptions adapter.

// Forks the platform-owned golden template repository into the per-app repo and
// returns the fork result plus the lineage to persist (ADR-0004). The golden
// repo is produced by the bootstrap tooling; a missing/unforkable golden repo is
// a hard error so the gap is visible rather than silently shipping an empty repo.
async function forkGoldenTemplateRepository(input: {
  artifacts: ArtifactsManager;
  templateId: string;
  appRepositoryName: string;
  appId: string;
}): Promise<{
  createdRepository: ArtifactsCreateRepoResult;
  lineage: SourceRepository["lineage"];
}> {
  const goldenName = goldenTemplateRepositoryName(input.templateId);

  const createdRepository = await input.artifacts.forkRepository({
    sourceRepositoryName: goldenName,
    targetRepositoryName: input.appRepositoryName,
    options: {
      description: `Source repository for ${input.appId} (forked from ${goldenName})`,
      readOnly: false,
      // Only the deploy branch is needed for the tenant working copy.
      defaultBranchOnly: true,
    },
  });

  return {
    createdRepository,
    lineage: {
      templateRepositoryName: goldenName,
      // Best-effort: record the golden HEAD as the baseline commit when the
      // handle exposes a readable log; never fail preparation over it.
      ...(await readGoldenBaselineCommitSha(input.artifacts, goldenName)),
    },
  };
}

// Best-effort read of the golden repo HEAD commit for lineage. Returns an empty
// object (so the spread adds nothing) when the log is unavailable or unparsable.
async function readGoldenBaselineCommitSha(
  artifacts: ArtifactsManager,
  repositoryName: string,
): Promise<{ baselineCommitSha?: string }> {
  try {
    const commitSha = await artifacts.readLatestCommitSha({
      repositoryName,
      branch: deployBranch,
    });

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
    // Local placeholders use the dev-only simulated push path in tests and smoke.
    requiresPushEventWiring: false,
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

function createCredentialFromToken(
  tokenResult: ArtifactsCreateTokenResult,
): SourceRepositoryCredential {
  return {
    username: "x",
    password: tokenResult.plaintext,
    expiresAt: tokenResult.expiresAt,
    scopes: ["clone", "pull", "push"],
  };
}

function readStringProperty(value: unknown, propertyName: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const propertyValue = value[propertyName];
  return typeof propertyValue === "string" && propertyValue.length > 0
    ? propertyValue
    : undefined;
}

function createLocalGitRemoteUrl(repositoryName: string): string {
  return `https://artifacts.local/${artifactsNamespace}/${repositoryName}.git`;
}
