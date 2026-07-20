import { spawnSync } from "node:child_process";

/**
 * Operator helper for the current Artifacts event-subscription gap.
 *
 * Artifacts push events are repository-level (`artifacts.repo`) and require a
 * namespace + repo_name subscription. Until the control plane provisions that
 * subscription as part of source repository preparation, an operator can run
 * this script for the app repo returned by `prepareSourceRepository`.
 */

type Options = {
  namespace: string;
  repositoryName: string;
  queueName: string;
  subscriptionName: string | undefined;
  dryRun: boolean;
  requireWranglerSupport: boolean;
};

const defaultNamespace = "gda";
const defaultQueueName = "gda-artifacts-push-events";

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const command = [
    "queues",
    "subscription",
    "create",
    options.queueName,
    "--source",
    "artifacts.repo",
    "--events",
    "pushed",
    "--namespace",
    options.namespace,
    "--repo-name",
    options.repositoryName,
  ];

  if (options.subscriptionName !== undefined) {
    command.push("--name", options.subscriptionName);
  }

  if (options.dryRun) {
    console.log(`wrangler ${command.map(shellQuote).join(" ")}`);
    return;
  }

  const support = spawnSync("wrangler", ["queues", "subscription", "create", "--help"], {
    encoding: "utf8",
  });
  const helpText = `${support.stdout}\n${support.stderr}`;

  if (support.status !== 0) {
    throw new Error(
      "Unable to run wrangler. Run this script with the control-plane package context, " +
        "for example `pnpm --filter @gda/control-plane run ensure:artifacts-push-subscription -- ...`.",
    );
  }

  if (!helpText.includes("artifacts.repo")) {
    printDashboardFallback(options);
    if (options.requireWranglerSupport) {
      process.exitCode = 2;
    }
    return;
  }

  const result = spawnSync("wrangler", command, { stdio: "inherit" });

  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
  }
}

function parseArgs(args: string[]): Options {
  let namespace = process.env.ARTIFACTS_NAMESPACE ?? defaultNamespace;
  let repositoryName = process.env.ARTIFACTS_REPOSITORY_NAME ?? "";
  let queueName = process.env.ARTIFACTS_PUSH_QUEUE ?? defaultQueueName;
  let subscriptionName = process.env.ARTIFACTS_PUSH_SUBSCRIPTION_NAME;
  let dryRun = false;
  let requireWranglerSupport = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--") {
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(0);
    }

    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }

    if (arg === "--require-wrangler-support") {
      requireWranglerSupport = true;
      continue;
    }

    const value = args[index + 1];

    if (value === undefined) {
      throw new Error(`Missing value for ${arg}`);
    }

    if (arg === "--namespace") {
      namespace = value;
      index += 1;
      continue;
    }

    if (arg === "--repository-name") {
      repositoryName = value;
      index += 1;
      continue;
    }

    if (arg === "--queue-name") {
      queueName = value;
      index += 1;
      continue;
    }

    if (arg === "--subscription-name") {
      subscriptionName = value;
      index += 1;
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  if (repositoryName.length === 0) {
    usage();
    throw new Error("--repository-name is required");
  }

  return { namespace, repositoryName, queueName, subscriptionName, dryRun, requireWranglerSupport };
}

function usage(): void {
  console.log(`Usage: pnpm --filter @gda/control-plane run ensure:artifacts-push-subscription -- --repository-name REPO [options]

Creates the repo-level Artifacts push subscription needed for real Git push builds.

Options:
  --repository-name NAME       App Artifacts repo name returned by prepareSourceRepository.
  --namespace NAME             Artifacts namespace. Default: ${defaultNamespace}.
  --queue-name NAME            Queue name. Default: ${defaultQueueName}.
  --subscription-name NAME     Optional explicit subscription name.
  --dry-run                    Print the Wrangler command without executing it.
  --require-wrangler-support   Exit non-zero if Wrangler cannot create it yet.
  -h, --help                   Show this help.

Environment variables can also set ARTIFACTS_NAMESPACE, ARTIFACTS_REPOSITORY_NAME,
ARTIFACTS_PUSH_QUEUE, and ARTIFACTS_PUSH_SUBSCRIPTION_NAME.`);
}

function printDashboardFallback(options: Options): void {
  console.error("This Wrangler version does not expose artifacts.repo subscriptions yet.");
  console.error("Create the subscription in the Cloudflare dashboard instead:");
  console.error("");
  console.error(`Queue: ${options.queueName}`);
  console.error("Source: artifacts.repo");
  console.error("Event: pushed");
  console.error(`Namespace: ${options.namespace}`);
  console.error(`Repository: ${options.repositoryName}`);
  if (options.subscriptionName !== undefined) {
    console.error(`Subscription name: ${options.subscriptionName}`);
  }
  console.error("");
  console.error("After creating it, push a new commit and rerun the real Artifacts event smoke.");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) {
    return value;
  }

  return `'${value.replaceAll("'", "'\\''")}'`;
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
