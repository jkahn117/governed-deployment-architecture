import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  getDeploymentValues,
  isConfirmedMissingResource,
  loadDeploymentConfigs,
  prepareDeploymentConfigs,
  probeEndpoint,
  validateDeploymentConfigs,
  type ValidationResult,
  type ResourceKind,
} from "./deployment-lib.js";

type CommandResult = SpawnSyncReturns<string>;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Runs the operator-facing prepare, check, and verify commands for the prototype deployment. */
async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2).filter((arg) => arg !== "--");

  if (command === "prepare") {
    assertOnlyOptions(args, ["--apply"]);
    await prepare(args.includes("--apply"));
    return;
  }

  if (command === "check") {
    assertOnlyOptions(args, ["--local"]);
    await check(args.includes("--local"));
    return;
  }

  if (command === "deploy") {
    assertOnlyOptions(args, []);
    await deploy();
    return;
  }

  if (command === "verify") {
    assertOnlyOptions(args, ["--smoke", "--approve"]);
    const runSmoke = args.includes("--smoke");
    const approve = args.includes("--approve");

    if (approve && !runSmoke) {
      throw new Error("--approve requires --smoke");
    }

    await verify(runSmoke, approve);
    return;
  }

  usage();
  if (command !== undefined && command !== "--help" && command !== "-h") {
    throw new Error(`Unknown deployment command: ${command}`);
  }
}

async function prepare(applyResources: boolean): Promise<void> {
  const prepared = await prepareDeploymentConfigs(repoRoot);

  for (const configPath of prepared.created) {
    console.log(`CREATE ${configPath}`);
  }
  for (const configPath of prepared.existing) {
    console.log(`KEEP   ${configPath}`);
  }

  if (!applyResources) {
    console.log(
      "\nCustomize the ignored Wrangler configs, then rerun with --apply to create missing shared resources.",
    );
    return;
  }

  const configs = await loadDeploymentConfigs(repoRoot);
  assertValid(validateDeploymentConfigs(configs));
  const values = getDeploymentValues(configs);
  const environment = cloudflareEnvironment(values.accountId);

  const identity = runWrangler(["whoami", "--account", values.accountId, "--json"], environment);
  if (identity.status !== 0) {
    throw new Error(
      "Wrangler identity cannot access the configured account; no resources were created",
    );
  }

  ensureResource(
    "R2 artifact bucket",
    "r2-bucket",
    ["r2", "bucket", "info", values.r2BucketName, "--json"],
    ["r2", "bucket", "create", values.r2BucketName],
    environment,
  );
  ensureResource(
    "R2 CI backup bucket",
    "r2-bucket",
    ["r2", "bucket", "info", values.backupR2BucketName, "--json"],
    ["r2", "bucket", "create", values.backupR2BucketName],
    environment,
  );
  ensureResource(
    "WFP dispatch namespace",
    "dispatch-namespace",
    ["dispatch-namespace", "get", values.dispatchNamespace],
    ["dispatch-namespace", "create", values.dispatchNamespace],
    environment,
  );

  console.log(
    "\nShared Cloudflare resources are ready. Set the required Worker secrets before running deployment:check.",
  );
}

async function check(localOnly: boolean): Promise<void> {
  const configs = await loadDeploymentConfigs(repoRoot);
  const localResults = validateDeploymentConfigs(configs);
  printResults(localResults);
  assertValid(localResults);

  if (localOnly) {
    return;
  }

  const values = getDeploymentValues(configs);
  const environment = cloudflareEnvironment(values.accountId);
  const remoteResults: ValidationResult[] = [
    commandCheck(
      "Wrangler identity can access the configured account",
      ["whoami", "--account", values.accountId, "--json"],
      environment,
    ),
    commandCheck(
      "R2 artifact bucket exists",
      ["r2", "bucket", "info", values.r2BucketName, "--json"],
      environment,
    ),
    commandCheck(
      "R2 CI backup bucket exists",
      ["r2", "bucket", "info", values.backupR2BucketName, "--json"],
      environment,
    ),
    commandCheck(
      "WFP dispatch namespace exists",
      ["dispatch-namespace", "get", values.dispatchNamespace],
      environment,
    ),
    secretCheck(
      "control-plane secret is configured",
      path.join(repoRoot, "apps/control-plane/wrangler.jsonc"),
      "CONTROL_PLANE_API_TOKEN",
      environment,
    ),
    secretCheck(
      "CI backup R2 access key is configured",
      path.join(repoRoot, "apps/control-plane/wrangler.jsonc"),
      "R2_ACCESS_KEY_ID",
      environment,
    ),
    secretCheck(
      "CI backup R2 secret key is configured",
      path.join(repoRoot, "apps/control-plane/wrangler.jsonc"),
      "R2_SECRET_ACCESS_KEY",
      environment,
    ),
    secretCheck(
      "dashboard analytics secret is configured",
      path.join(repoRoot, "apps/dashboard/wrangler.jsonc"),
      "CLOUDFLARE_API_TOKEN",
      environment,
    ),
  ];

  printResults(remoteResults);
  assertValid(remoteResults);
}

async function deploy(): Promise<void> {
  const configs = await loadDeploymentConfigs(repoRoot);
  const localResults = validateDeploymentConfigs(configs);
  printResults(localResults);
  assertValid(localResults);
  const values = getDeploymentValues(configs);
  const environment = cloudflareEnvironment(values.accountId);
  const identity = runWrangler(["whoami", "--account", values.accountId, "--json"], environment);

  if (identity.status !== 0) {
    throw new Error("Wrangler identity cannot access the configured deployment account");
  }

  console.log("\nDeploying all Workers to the validated Cloudflare account.");
  const deployResult = run("bash", ["scripts/deploy.sh"], environment);
  if (deployResult.status !== 0) {
    throw new Error("Worker deployment failed");
  }
}

async function verify(runSmoke: boolean, approve: boolean): Promise<void> {
  const configs = await loadDeploymentConfigs(repoRoot);
  const localResults = validateDeploymentConfigs(configs);
  assertValid(localResults);
  const values = getDeploymentValues(configs);
  const endpointResults = await Promise.all([
    probeEndpoint(fetch, `${values.controlPlaneOrigin}/mcp`, "managed-oauth"),
    probeEndpoint(fetch, values.dashboardOrigin, "reachable"),
    probeEndpoint(fetch, values.appRouterOrigin, "reachable"),
  ]);

  printResults(endpointResults);
  assertValid(endpointResults);

  if (!runSmoke) {
    console.log(
      "\nEndpoint verification passed. Add --smoke to run the real Artifacts event path.",
    );
    return;
  }

  const smokeArgs = [
    "run",
    "live:artifacts-event",
    "--",
    "--control-plane-url",
    values.controlPlaneOrigin,
  ];
  if (approve) {
    smokeArgs.push("--approve");
  }

  const smokeResult = run("pnpm", smokeArgs, process.env);
  if (smokeResult.status !== 0) {
    throw new Error("Real Artifacts event smoke failed");
  }
}

function ensureResource(
  label: string,
  kind: ResourceKind,
  inspectArgs: string[],
  createArgs: string[],
  environment: NodeJS.ProcessEnv,
): void {
  const inspection = runWrangler(inspectArgs, environment);
  if (inspection.status === 0) {
    console.log(`KEEP   ${label}`);
    return;
  }

  if (!isConfirmedMissingResource(kind, inspection.stdout, inspection.stderr)) {
    throw new Error(`Unable to confirm whether ${label} exists; no create command was run`);
  }

  console.log(`CREATE ${label}`);
  const creation = runWrangler(createArgs, environment, true);
  if (creation.status !== 0) {
    throw new Error(`Unable to create ${label}`);
  }
}

function commandCheck(
  message: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
): ValidationResult {
  const commandResult = runWrangler(args, environment);
  return { status: commandResult.status === 0 ? "pass" : "fail", message };
}

function secretCheck(
  message: string,
  configPath: string,
  secretName: string,
  environment: NodeJS.ProcessEnv,
): ValidationResult {
  const commandResult = runWrangler(
    ["secret", "list", "--config", configPath, "--format", "json"],
    environment,
  );

  if (commandResult.status !== 0) {
    return { status: "fail", message };
  }

  try {
    const secrets: unknown = JSON.parse(commandResult.stdout);
    const exists =
      Array.isArray(secrets) && secrets.some((secret) => isNamedSecret(secret, secretName));
    return { status: exists ? "pass" : "fail", message };
  } catch {
    return { status: "fail", message: `${message}; Wrangler returned invalid JSON` };
  }
}

function runWrangler(
  args: string[],
  environment: NodeJS.ProcessEnv,
  inheritOutput = false,
): CommandResult {
  return run(
    "pnpm",
    ["--filter", "@gda/control-plane", "exec", "wrangler", ...args],
    environment,
    inheritOutput,
  );
}

function run(
  command: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
  inheritOutput = true,
): CommandResult {
  return spawnSync(command, args, {
    cwd: repoRoot,
    encoding: "utf8",
    env: environment,
    stdio: inheritOutput ? "inherit" : "pipe",
  });
}

function cloudflareEnvironment(accountId: string): NodeJS.ProcessEnv {
  return { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId };
}

function printResults(results: ValidationResult[]): void {
  for (const validationResult of results) {
    console.log(`${validationResult.status.toUpperCase().padEnd(4)} ${validationResult.message}`);
  }
}

function assertValid(results: ValidationResult[]): void {
  const failureCount = results.filter(
    (validationResult) => validationResult.status === "fail",
  ).length;
  if (failureCount > 0) {
    throw new Error(`${failureCount} deployment check${failureCount === 1 ? "" : "s"} failed`);
  }
}

function assertOnlyOptions(args: string[], allowed: string[]): void {
  const unknown = args.find((arg) => !allowed.includes(arg));
  if (unknown !== undefined) {
    throw new Error(`Unknown option: ${unknown}`);
  }
}

function isNamedSecret(value: unknown, secretName: string): boolean {
  return (
    typeof value === "object" && value !== null && "name" in value && value.name === secretName
  );
}

function usage(): void {
  console.log(`Usage: pnpm run deployment:<command> -- [options]

Commands:
  deployment:prepare [--apply]            Copy missing configs; optionally create missing shared resources.
  deployment:check [--local]              Validate config consistency and read-only Cloudflare state.
  deploy                                  Validate and deploy all Workers to the configured account.
  deployment:verify [--smoke] [--approve] Probe endpoints; optionally run the real event and approval flow.

Safety:
  --apply    Explicitly allows creation of the R2 bucket, Queue, and dispatch namespace.
  --smoke    Creates demo source/build state through the live Artifacts event smoke.
  --approve  Approves and publishes the smoke deployment; requires --smoke.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
