import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  deploymentConfigFiles,
  getDeploymentValues,
  isConfirmedMissingResource,
  prepareDeploymentConfigs,
  probeEndpoint,
  validateDeploymentConfigs,
  type DeploymentConfigSet,
} from "../scripts/deployment-lib.js";

test("prepareDeploymentConfigs creates missing files and preserves existing operator config", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gda-deployment-"));

  try {
    for (const relativeConfigPath of deploymentConfigFiles) {
      const configDirectory = path.dirname(path.join(repoRoot, relativeConfigPath));
      await mkdir(configDirectory, { recursive: true });
      await writeFile(
        path.join(configDirectory, "wrangler.example.jsonc"),
        `{ "name": "example" }\n`,
      );
    }

    const preservedPath = path.join(repoRoot, deploymentConfigFiles[0]);
    await writeFile(preservedPath, `{ "name": "operator" }\n`);

    const prepared = await prepareDeploymentConfigs(repoRoot);

    assert.deepEqual(prepared.existing, [deploymentConfigFiles[0]]);
    assert.equal(prepared.created.length, deploymentConfigFiles.length - 1);
    assert.equal(await readFile(preservedPath, "utf8"), `{ "name": "operator" }\n`);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("validateDeploymentConfigs accepts consistent live configuration", () => {
  const results = validateDeploymentConfigs(validConfigs());
  assert.equal(results.filter((result) => result.status === "fail").length, 0);
});

test("validateDeploymentConfigs reports cross-Worker drift and disabled publishing", () => {
  const configs = validConfigs();
  const controlVars = configs.controlPlane.vars as Record<string, string>;
  controlVars.WFP_DEPLOY_ENABLED = "false";
  controlVars.WFP_DISPATCH_NAMESPACE = "different-namespace";

  const failures = validateDeploymentConfigs(configs)
    .filter((result) => result.status === "fail")
    .map((result) => result.message);

  assert.deepEqual(failures, [
    "control-plane and app-router dispatch namespaces match",
    "live Workers for Platforms publishing is enabled",
  ]);
});

test("validateDeploymentConfigs rejects CI account and backup bucket drift", () => {
  const configs = validConfigs();
  const controlVars = configs.controlPlane.vars as Record<string, string>;
  controlVars.CLOUDFLARE_ACCOUNT_ID = "other-account";
  controlVars.BACKUP_BUCKET_NAME = "other-backups";

  const failures = validateDeploymentConfigs(configs)
    .filter((result) => result.status === "fail")
    .map((result) => result.message);

  assert.ok(failures.includes("control-plane and CI account ids match"));
  assert.ok(failures.includes("CI backup bucket binding matches BACKUP_BUCKET_NAME"));
});

test("getDeploymentValues extracts both R2 buckets by binding name", () => {
  const values = getDeploymentValues(validConfigs());

  assert.equal(values.r2BucketName, "gda-artifact-archives");
  assert.equal(values.backupR2BucketName, "gda-ci-workspace-backups");
});

test("validateDeploymentConfigs rejects missing wildcard routes and host suffix drift", () => {
  const configs = validConfigs();
  configs.appRouter.routes = [{ pattern: "apps.acme.test", custom_domain: true }];
  configs.appRouter.vars = { APP_HOST_SUFFIX: "other.acme.test" };

  const failures = validateDeploymentConfigs(configs)
    .filter((result) => result.status === "fail")
    .map((result) => result.message);

  assert.ok(failures.includes("app-router origin hostname matches APP_HOST_SUFFIX"));
  assert.ok(failures.includes("app-router wildcard route matches APP_HOST_SUFFIX and its zone"));
});

test("validateDeploymentConfigs rejects wildcard routes assigned to the wrong zone", () => {
  const configs = validConfigs();
  configs.controlPlane.routes = [
    { pattern: "control.acme.test", custom_domain: true },
    { pattern: "*.preview.acme.test/*", zone_name: "other.test" },
  ];

  const failures = validateDeploymentConfigs(configs)
    .filter((result) => result.status === "fail")
    .map((result) => result.message);

  assert.ok(
    failures.includes("control-plane preview wildcard route matches its preview hostname and zone"),
  );
  assert.ok(failures.includes("preview and app wildcard routes target the same zone"));
});

test("isConfirmedMissingResource rejects ambiguous failures", () => {
  assert.equal(
    isConfirmedMissingResource(
      "r2-bucket",
      "",
      "The specified bucket does not exist. [code: 10006]",
    ),
    true,
  );
  assert.equal(
    isConfirmedMissingResource("dispatch-namespace", "", "Network host not found"),
    false,
  );
});

test("probeEndpoint requires a 401 Managed OAuth challenge", async () => {
  const passingFetcher = async () =>
    new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  const redirectingFetcher = async () => new Response(null, { status: 302 });

  assert.equal(
    (
      await probeEndpoint(
        passingFetcher as typeof fetch,
        "https://control.test/mcp",
        "managed-oauth",
      )
    ).status,
    "pass",
  );
  assert.equal(
    (
      await probeEndpoint(
        redirectingFetcher as typeof fetch,
        "https://control.test/mcp",
        "managed-oauth",
      )
    ).status,
    "fail",
  );
});

function validConfigs(): DeploymentConfigSet {
  return {
    aiGatekeeper: {},
    appRouter: {
      vars: { APP_HOST_SUFFIX: "apps.acme.test" },
      routes: [
        { pattern: "apps.acme.test", custom_domain: true },
        { pattern: "*.apps.acme.test/*", zone_name: "acme.test" },
      ],
      dispatch_namespaces: [{ namespace: "gda-production" }],
    },
    controlPlane: {
      vars: {
        TEAM_DOMAIN: "https://acme.cloudflareaccess.com",
        POLICY_AUD: "audience",
        CONTROL_PLANE_ACCOUNT_ID: "account-id",
        CLOUDFLARE_ACCOUNT_ID: "account-id",
        BACKUP_BUCKET_NAME: "gda-ci-workspace-backups",
        CONTROL_PLANE_PUBLIC_ORIGIN: "https://control.acme.test",
        DASHBOARD_BASE_URL: "https://dashboard.acme.test",
        APP_ROUTER_BASE_URL: "https://apps.acme.test",
        SANDBOX_PREVIEW_HOSTNAME: "preview.acme.test",
        WFP_DEPLOY_ENABLED: "true",
        WFP_DISPATCH_NAMESPACE: "gda-production",
      },
      routes: [
        { pattern: "control.acme.test", custom_domain: true },
        { pattern: "*.preview.acme.test/*", zone_name: "acme.test" },
      ],
      r2_buckets: [
        { binding: "BACKUP_BUCKET", bucket_name: "gda-ci-workspace-backups" },
        { binding: "ARTIFACT_ARCHIVES", bucket_name: "gda-artifact-archives" },
      ],
    },
    dashboard: {
      vars: {
        CLOUDFLARE_ACCOUNT_ID: "account-id",
        APP_ROUTER_BASE_URL: "https://apps.acme.test",
      },
      routes: [{ pattern: "dashboard.acme.test", custom_domain: true }],
    },
    tailWorker: {},
  };
}
