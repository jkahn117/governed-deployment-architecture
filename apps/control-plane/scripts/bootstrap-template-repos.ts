/**
 * Bootstrap the platform-owned golden template repositories in Artifacts.
 *
 * Each supported template (`templates/<id>`) is pushed into an Artifacts repo
 * named `template-<id>`. `prepareSourceRepository` later forks these golden repos
 * to seed each per-app source repository (ADR-0004).
 *
 * The script intentionally uses the Artifacts REST API instead of Wrangler's
 * remote binding proxy. It runs outside the Worker/dev runtime, and the REST
 * create response is the source of truth for the Git remote and initial token.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "jsonc-parser";

// Template ids MUST match @gda/template-registry and the directory names under
// templates/. Keep this list in sync when a new template is added.
const TEMPLATE_IDS = ["static-app-starter", "worker-app-starter"] as const;

const DEPLOY_BRANCH = "main";
// Paths that must never enter the golden baseline (installed deps / local state).
const EXCLUDED_ENTRIES = new Set(["node_modules", "dist", ".vinext", ".wrangler", ".git"]);

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const force = process.argv.includes("--force");
const selectedTemplateId = readArgValue("--template");

// Minimal duck-typed view of the Artifacts binding methods this script uses.
type ArtifactsCreateResult = { name: string; remote: string; token: string };
type ArtifactsRepoInfo = { name?: string; remote?: string };
type ArtifactsTokenResult =
  | { token?: string; value?: string; plaintext?: string; password?: string }
  | string;
type ArtifactsClient = {
  create(name: string, opts?: Record<string, unknown>): Promise<ArtifactsCreateResult>;
  get(name: string): Promise<ArtifactsRepoInfo>;
  createToken(
    name: string,
    scope: "read" | "write",
    ttlSeconds: number,
  ): Promise<ArtifactsTokenResult>;
};
type RestEnvelope<T> = { success: boolean; result: T; errors?: Array<{ message: string }> };

async function main(): Promise<void> {
  await bootstrapGoldenRepos(createRestArtifactsClient());
}

async function bootstrapGoldenRepos(artifacts: ArtifactsClient): Promise<void> {
  for (const templateId of TEMPLATE_IDS.filter(
    (id) => selectedTemplateId === undefined || id === selectedTemplateId,
  )) {
    const repoName = goldenRepoName(templateId);
    const templateDir = join(repoRoot, "templates", templateId);

    const existing = await tryGetRepo(artifacts, repoName);

    if (existing !== undefined && !force) {
      console.log(`skip ${repoName}: already exists (use --force to re-push)`);
      continue;
    }

    const created =
      existing === undefined
        ? await createGoldenRepo(artifacts, repoName, templateId)
        : await resolveExistingGoldenRepoForPush(artifacts, repoName);

    pushTemplateTree({
      templateDir,
      remote: created.remote,
      token: created.token,
      force: existing !== undefined,
    });

    console.log(
      `${existing === undefined ? "bootstrapped" : "updated"} ${repoName} <- templates/${templateId}`,
    );
  }
}

function readArgValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);

  if (index === -1) {
    return undefined;
  }

  return process.argv[index + 1];
}

async function createGoldenRepo(
  artifacts: ArtifactsClient,
  repoName: string,
  templateId: string,
): Promise<ArtifactsCreateResult> {
  console.log(`creating golden repo ${repoName} ...`);
  return artifacts.create(repoName, {
    description: `Golden template baseline for ${templateId}`,
    readOnly: false,
    setDefaultBranch: DEPLOY_BRANCH,
  });
}

async function resolveExistingGoldenRepoForPush(
  artifacts: ArtifactsClient,
  repoName: string,
): Promise<ArtifactsCreateResult> {
  console.log(`updating existing golden repo ${repoName} ...`);
  const repo = await artifacts.get(repoName);
  const token = readArtifactsToken(
    await artifacts.createToken(repoName, "write", 15 * 60),
    `Artifacts REST write token response for ${repoName} did not include a token`,
  );

  if (typeof repo.remote !== "string" || repo.remote.length === 0) {
    throw new Error(`Artifacts repo ${repoName} did not include a git remote`);
  }

  return { name: repoName, remote: repo.remote, token };
}

function goldenRepoName(templateId: string): string {
  return `template-${templateId}`;
}

// Resolves a repo handle, returning undefined when it does not exist yet. get()
// throws for a missing repo, which we treat as "not bootstrapped".
async function tryGetRepo(
  artifacts: ArtifactsClient,
  repoName: string,
): Promise<unknown | undefined> {
  try {
    return await artifacts.get(repoName);
  } catch {
    return undefined;
  }
}

function createRestArtifactsClient(): ArtifactsClient {
  const accountId = resolveAccountId();
  const apiToken = resolveApiToken();
  const namespace = process.env["ARTIFACTS_NAMESPACE"] ?? "gda";

  const baseUrl =
    `https://api.cloudflare.com/client/v4/accounts/${accountId}` +
    `/artifacts/namespaces/${namespace}`;

  return {
    async get(name) {
      return requestRestArtifact<unknown>({
        apiToken,
        url: `${baseUrl}/repos/${encodeURIComponent(name)}`,
        method: "GET",
      });
    },
    async create(name, options) {
      const result = await requestRestArtifact<ArtifactsCreateResult>({
        apiToken,
        url: `${baseUrl}/repos`,
        method: "POST",
        body: {
          name,
          description: readStringOption(options, "description"),
          default_branch: readStringOption(options, "setDefaultBranch") ?? DEPLOY_BRANCH,
          read_only: readBooleanOption(options, "readOnly") ?? false,
        },
      });

      if (typeof result.remote !== "string" || typeof result.token !== "string") {
        throw new Error("Artifacts REST create response did not include remote and token");
      }

      return result;
    },
    async createToken(name, scope, ttlSeconds) {
      return requestRestArtifact<ArtifactsTokenResult>({
        apiToken,
        url: `${baseUrl}/tokens`,
        method: "POST",
        body: {
          repo: name,
          scope,
          ttl: ttlSeconds,
        },
      });
    },
  };
}

// Local operators can reuse Wrangler login without placing account or token
// values on the command line. Explicit environment values still win for CI.
function resolveAccountId(): string {
  const environmentAccountId = process.env["CLOUDFLARE_ACCOUNT_ID"];

  if (environmentAccountId !== undefined && environmentAccountId.length > 0) {
    return environmentAccountId;
  }

  const configuredAccountId = readConfiguredControlPlaneAccountId();

  if (configuredAccountId !== undefined) {
    return configuredAccountId;
  }

  const identity = readWranglerJson(["whoami", "--json"]);
  const accounts =
    isRecord(identity) && Array.isArray(identity["accounts"])
      ? identity["accounts"].filter(isRecord)
      : [];

  if (accounts.length === 1) {
    const accountId = accounts[0]?.["id"];
    if (typeof accountId === "string" && accountId.length > 0) {
      return accountId;
    }
  }

  throw new Error(
    "Artifacts bootstrap could not choose an account. Configure vars.CONTROL_PLANE_ACCOUNT_ID in apps/control-plane/wrangler.jsonc or set CLOUDFLARE_ACCOUNT_ID.",
  );
}

function resolveApiToken(): string {
  const environmentToken = process.env["CLOUDFLARE_API_TOKEN"];

  if (environmentToken !== undefined && environmentToken.length > 0) {
    return environmentToken;
  }

  const credentials = readWranglerJson(["auth", "token", "--json"]);
  const token = isRecord(credentials) ? credentials["token"] : undefined;

  if (typeof token !== "string" || token.length === 0) {
    throw new Error(
      "Artifacts bootstrap requires a Wrangler login or CLOUDFLARE_API_TOKEN with Artifacts permissions.",
    );
  }

  return token;
}

function readConfiguredControlPlaneAccountId(): string | undefined {
  const configPath = join(repoRoot, "apps", "control-plane", "wrangler.jsonc");
  let config: unknown;

  try {
    config = parse(readFileSync(configPath, "utf8")) as unknown;
  } catch (error: unknown) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  const vars = isRecord(config) && isRecord(config["vars"]) ? config["vars"] : undefined;
  const accountId = vars?.["CONTROL_PLANE_ACCOUNT_ID"];

  return typeof accountId === "string" && accountId.length > 0 ? accountId : undefined;
}

function readWranglerJson(args: string[]): unknown {
  const output = execFileSync(
    "pnpm",
    ["--filter", "@gda/control-plane", "exec", "wrangler", ...args],
    { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );

  return JSON.parse(output) as unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function requestRestArtifact<T>(input: {
  apiToken: string;
  url: string;
  method: "GET" | "POST";
  body?: unknown;
}): Promise<T> {
  const response = await fetch(input.url, {
    method: input.method,
    headers: {
      authorization: `Bearer ${input.apiToken}`,
      "content-type": "application/json",
    },
    body: input.body === undefined ? undefined : JSON.stringify(input.body),
  });
  const envelope = (await response.json()) as RestEnvelope<T>;

  if (!response.ok || !envelope.success) {
    const message =
      envelope.errors?.map((error) => error.message).join("; ") ||
      `${input.method} ${input.url} failed with ${response.status}`;
    throw new Error(message);
  }

  return envelope.result;
}

function readStringOption(
  options: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = options?.[key];

  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readBooleanOption(
  options: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const value = options?.[key];

  return typeof value === "boolean" ? value : undefined;
}

function readArtifactsToken(value: ArtifactsTokenResult, missingTokenMessage: string): string {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }

  const token = value.token ?? value.value ?? value.plaintext ?? value.password;

  if (typeof token !== "string" || token.length === 0) {
    throw new Error(missingTokenMessage);
  }

  return token;
}

// Stages the template tree into a throwaway git repo and pushes it to the golden
// remote on the deploy branch, authenticating with the repo-scoped write token
// via http.extraHeader (never written into the remote URL or git config).
function pushTemplateTree(input: {
  templateDir: string;
  remote: string;
  token: string;
  force: boolean;
}): void {
  const workDir = mkdtempSync(join(tmpdir(), "gda-golden-"));

  try {
    cpSync(input.templateDir, workDir, {
      recursive: true,
      filter: (source) => {
        const base = source.split("/").pop() ?? "";
        return !EXCLUDED_ENTRIES.has(base);
      },
    });

    const authHeader = `Authorization: Bearer ${input.token}`;
    const git = (...args: string[]): void => {
      execFileSync("git", args, { cwd: workDir, stdio: "inherit" });
    };

    git("init", "-q", "-b", DEPLOY_BRANCH);
    git("add", "-A");
    git(
      "-c",
      "user.email=platform@gda.local",
      "-c",
      "user.name=GDA Platform",
      "commit",
      "-q",
      "-m",
      "chore(template): golden baseline",
    );
    git(
      "-c",
      `http.extraHeader=${authHeader}`,
      "push",
      ...(input.force ? ["--force"] : []),
      input.remote,
      `${DEPLOY_BRANCH}:${DEPLOY_BRANCH}`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error("bootstrap-template-repos failed:", error);
  process.exitCode = 1;
});
