import { constants as fsConstants } from "node:fs";
import { copyFile, readFile } from "node:fs/promises";
import { access } from "node:fs/promises";
import path from "node:path";

import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";

type JsonObject = Record<string, unknown>;

export type DeploymentConfigSet = {
  aiGatekeeper: JsonObject;
  appRouter: JsonObject;
  controlPlane: JsonObject;
  dashboard: JsonObject;
  tailWorker: JsonObject;
};

export type DeploymentValues = {
  accountId: string;
  appRouterOrigin: string;
  controlPlaneOrigin: string;
  dashboardOrigin: string;
  dispatchNamespace: string;
  r2BucketName: string;
  backupR2BucketName: string;
};

export type ValidationResult = {
  message: string;
  status: "pass" | "fail";
};

export type ResourceKind = "dispatch-namespace" | "r2-bucket";

export const deploymentConfigFiles = [
  "apps/ai-gatekeeper/wrangler.jsonc",
  "apps/app-router/wrangler.jsonc",
  "apps/control-plane/wrangler.jsonc",
  "apps/dashboard/wrangler.jsonc",
  "apps/tail-worker/wrangler.jsonc",
] as const;

/** Creates missing operator-owned Wrangler configs without replacing existing values. */
export async function prepareDeploymentConfigs(
  repoRoot: string,
): Promise<{ created: string[]; existing: string[] }> {
  const created: string[] = [];
  const existing: string[] = [];

  for (const relativeConfigPath of deploymentConfigFiles) {
    const configPath = path.join(repoRoot, relativeConfigPath);

    if (await fileExists(configPath)) {
      existing.push(relativeConfigPath);
      continue;
    }

    const examplePath = configPath.replace(/wrangler\.jsonc$/, "wrangler.example.jsonc");
    await copyFile(examplePath, configPath, fsConstants.COPYFILE_EXCL);
    created.push(relativeConfigPath);
  }

  return { created, existing };
}

/** Loads the five ignored Wrangler configs that define one live deployment. */
export async function loadDeploymentConfigs(repoRoot: string): Promise<DeploymentConfigSet> {
  const [aiGatekeeper, appRouter, controlPlane, dashboard, tailWorker] = await Promise.all([
    readJsonc(path.join(repoRoot, deploymentConfigFiles[0])),
    readJsonc(path.join(repoRoot, deploymentConfigFiles[1])),
    readJsonc(path.join(repoRoot, deploymentConfigFiles[2])),
    readJsonc(path.join(repoRoot, deploymentConfigFiles[3])),
    readJsonc(path.join(repoRoot, deploymentConfigFiles[4])),
  ] as const);

  return { aiGatekeeper, appRouter, controlPlane, dashboard, tailWorker };
}

/** Validates required values and cross-Worker deployment invariants before cloud operations run. */
export function validateDeploymentConfigs(configs: DeploymentConfigSet): ValidationResult[] {
  const results: ValidationResult[] = [];
  const controlVars = getObject(configs.controlPlane, "vars");
  const dashboardVars = getObject(configs.dashboard, "vars");
  const appRouterVars = getObject(configs.appRouter, "vars");

  const requiredValues = [
    ["control-plane TEAM_DOMAIN", getString(controlVars, "TEAM_DOMAIN")],
    ["control-plane POLICY_AUD", getString(controlVars, "POLICY_AUD")],
    ["control-plane account id", getString(controlVars, "CONTROL_PLANE_ACCOUNT_ID")],
    ["CI account id", getString(controlVars, "CLOUDFLARE_ACCOUNT_ID")],
    ["CI backup bucket name", getString(controlVars, "BACKUP_BUCKET_NAME")],
    ["control-plane public origin", getString(controlVars, "CONTROL_PLANE_PUBLIC_ORIGIN")],
    ["dashboard origin", getString(controlVars, "DASHBOARD_BASE_URL")],
    ["app-router origin", getString(controlVars, "APP_ROUTER_BASE_URL")],
    ["preview hostname", getString(controlVars, "SANDBOX_PREVIEW_HOSTNAME")],
    ["dashboard account id", getString(dashboardVars, "CLOUDFLARE_ACCOUNT_ID")],
    ["dashboard app-router origin", getString(dashboardVars, "APP_ROUTER_BASE_URL")],
    ["app-router host suffix", getString(appRouterVars, "APP_HOST_SUFFIX")],
  ] as const;

  for (const [label, value] of requiredValues) {
    results.push(result(!isPlaceholder(value), `${label} is configured`));
  }

  const controlAccountId = getString(controlVars, "CONTROL_PLANE_ACCOUNT_ID");
  results.push(
    result(
      controlAccountId !== "" &&
        controlAccountId === getString(dashboardVars, "CLOUDFLARE_ACCOUNT_ID"),
      "control-plane and dashboard account ids match",
    ),
  );
  results.push(
    result(
      controlAccountId !== "" &&
        controlAccountId === getString(controlVars, "CLOUDFLARE_ACCOUNT_ID"),
      "control-plane and CI account ids match",
    ),
  );

  const backupR2BucketName = getArrayObjectStringByBinding(
    configs.controlPlane,
    "r2_buckets",
    "BACKUP_BUCKET",
    "bucket_name",
  );
  results.push(
    result(
      backupR2BucketName !== "" &&
        backupR2BucketName === getString(controlVars, "BACKUP_BUCKET_NAME"),
      "CI backup bucket binding matches BACKUP_BUCKET_NAME",
    ),
  );

  const appRouterOrigin = getString(controlVars, "APP_ROUTER_BASE_URL");
  results.push(
    result(
      appRouterOrigin !== "" && appRouterOrigin === getString(dashboardVars, "APP_ROUTER_BASE_URL"),
      "control-plane and dashboard app-router origins match",
    ),
  );

  const controlPlaneHostname = getHttpsHostname(
    getString(controlVars, "CONTROL_PLANE_PUBLIC_ORIGIN"),
  );
  const dashboardHostname = getHttpsHostname(getString(controlVars, "DASHBOARD_BASE_URL"));
  const appRouterHostname = getHttpsHostname(appRouterOrigin);
  const previewHostname = getHostname(getString(controlVars, "SANDBOX_PREVIEW_HOSTNAME"));
  const appHostSuffix = getHostname(getString(appRouterVars, "APP_HOST_SUFFIX"));

  results.push(
    result(controlPlaneHostname !== undefined, "control-plane public origin is a valid HTTPS URL"),
  );
  results.push(result(dashboardHostname !== undefined, "dashboard origin is a valid HTTPS URL"));
  results.push(result(appRouterHostname !== undefined, "app-router origin is a valid HTTPS URL"));
  results.push(result(previewHostname !== undefined, "preview hostname is valid"));
  results.push(result(appHostSuffix !== undefined, "app-router host suffix is valid"));
  results.push(
    result(
      appRouterHostname !== undefined && appRouterHostname === appHostSuffix,
      "app-router origin hostname matches APP_HOST_SUFFIX",
    ),
  );

  const dispatchNamespace = getString(controlVars, "WFP_DISPATCH_NAMESPACE");
  const routerNamespace = getFirstArrayObjectString(
    configs.appRouter,
    "dispatch_namespaces",
    "namespace",
  );
  results.push(
    result(
      dispatchNamespace !== "" && dispatchNamespace === routerNamespace,
      "control-plane and app-router dispatch namespaces match",
    ),
  );

  results.push(
    result(
      getString(controlVars, "WFP_DEPLOY_ENABLED") === "true",
      "live Workers for Platforms publishing is enabled",
    ),
  );

  results.push(
    result(
      controlPlaneHostname !== undefined &&
        hasRoute(configs.controlPlane, controlPlaneHostname, true),
      "control-plane custom-domain route matches its public origin",
    ),
  );
  results.push(
    result(
      previewHostname !== undefined &&
        hasWildcardRoute(configs.controlPlane, `*.${previewHostname}/*`, previewHostname),
      "control-plane preview wildcard route matches its preview hostname and zone",
    ),
  );
  results.push(
    result(
      dashboardHostname !== undefined && hasRoute(configs.dashboard, dashboardHostname, true),
      "dashboard custom-domain route matches its public origin",
    ),
  );
  results.push(
    result(
      appRouterHostname !== undefined && hasRoute(configs.appRouter, appRouterHostname, true),
      "app-router custom-domain route matches its public origin",
    ),
  );
  results.push(
    result(
      appHostSuffix !== undefined &&
        hasWildcardRoute(configs.appRouter, `*.${appHostSuffix}/*`, appHostSuffix),
      "app-router wildcard route matches APP_HOST_SUFFIX and its zone",
    ),
  );
  const previewZone = getRouteZone(
    configs.controlPlane,
    previewHostname === undefined ? "" : `*.${previewHostname}/*`,
  );
  const appRouterZone = getRouteZone(
    configs.appRouter,
    appHostSuffix === undefined ? "" : `*.${appHostSuffix}/*`,
  );
  results.push(
    result(
      previewZone !== undefined && previewZone === appRouterZone,
      "preview and app wildcard routes target the same zone",
    ),
  );

  return results;
}

/** Extracts account resources and public origins from validated deployment configs. */
export function getDeploymentValues(configs: DeploymentConfigSet): DeploymentValues {
  const controlVars = getObject(configs.controlPlane, "vars");

  return {
    accountId: getString(controlVars, "CONTROL_PLANE_ACCOUNT_ID"),
    appRouterOrigin: getString(controlVars, "APP_ROUTER_BASE_URL"),
    controlPlaneOrigin: getString(controlVars, "CONTROL_PLANE_PUBLIC_ORIGIN"),
    dashboardOrigin: getString(controlVars, "DASHBOARD_BASE_URL"),
    dispatchNamespace: getString(controlVars, "WFP_DISPATCH_NAMESPACE"),
    r2BucketName: getArrayObjectStringByBinding(
      configs.controlPlane,
      "r2_buckets",
      "ARTIFACT_ARCHIVES",
      "bucket_name",
    ),
    backupR2BucketName: getArrayObjectStringByBinding(
      configs.controlPlane,
      "r2_buckets",
      "BACKUP_BUCKET",
      "bucket_name",
    ),
  };
}

/** Checks an unauthenticated endpoint without following Access redirects. */
export async function probeEndpoint(
  fetcher: typeof fetch,
  url: string,
  expected: "managed-oauth" | "reachable",
): Promise<ValidationResult> {
  try {
    const response = await fetcher(url, { redirect: "manual" });

    if (expected === "managed-oauth") {
      const hasChallenge = response.headers.has("www-authenticate");
      return result(
        response.status === 401 && hasChallenge,
        `${url} returns the Managed OAuth challenge`,
      );
    }

    return result(response.status < 500, `${url} is reachable over TLS`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { status: "fail", message: `${url} could not be reached: ${detail}` };
  }
}

/** Returns true only for Wrangler responses that explicitly identify an absent resource. */
export function isConfirmedMissingResource(
  kind: ResourceKind,
  stdout: string,
  stderr: string,
): boolean {
  const output = stripAnsi(`${stdout}\n${stderr}`);

  if (kind === "r2-bucket") {
    return output.includes("The specified bucket does not exist. [code: 10006]");
  }

  return output.includes(
    "The specified dispatch namespace does not exist on this account. [code: 100119]",
  );
}

async function readJsonc(filePath: string): Promise<JsonObject> {
  const source = await readFile(filePath, "utf8");
  const errors: ParseError[] = [];
  const parsed: unknown = parse(source, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });

  if (errors.length > 0) {
    const details = errors.map((error) => printParseErrorCode(error.error)).join(", ");
    throw new Error(`Invalid JSONC in ${filePath}: ${details}`);
  }

  if (!isObject(parsed)) {
    throw new Error(`Expected an object in ${filePath}`);
  }

  return parsed;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function result(passed: boolean, message: string): ValidationResult {
  return { status: passed ? "pass" : "fail", message };
}

function isPlaceholder(value: string): boolean {
  return (
    value === "" || value.includes("example.com") || value.includes("<") || value.includes(">")
  );
}

function getHttpsHostname(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname === "/" && url.search === "" && url.hash === ""
      ? url.hostname
      : undefined;
  } catch {
    return undefined;
  }
}

function getHostname(value: string): string | undefined {
  try {
    const url = new URL(`https://${value}`);
    return url.hostname === value && url.pathname === "/" ? value : undefined;
  } catch {
    return undefined;
  }
}

function hasRoute(config: JsonObject, expectedPattern: string, customDomain: boolean): boolean {
  return getArray(config, "routes").some((route) => {
    if (!isObject(route) || getString(route, "pattern") !== expectedPattern) {
      return false;
    }

    return customDomain ? route.custom_domain === true : route.custom_domain !== true;
  });
}

function hasWildcardRoute(config: JsonObject, expectedPattern: string, hostname: string): boolean {
  const route = getRoute(config, expectedPattern);
  if (route === undefined || route.custom_domain === true) {
    return false;
  }

  const zoneName = getString(route, "zone_name");
  if (zoneName !== "") {
    return hostname === zoneName || hostname.endsWith(`.${zoneName}`);
  }

  return !isPlaceholder(getString(route, "zone_id"));
}

function getRouteZone(config: JsonObject, pattern: string): string | undefined {
  const route = getRoute(config, pattern);
  if (route === undefined) {
    return undefined;
  }

  const zoneName = getString(route, "zone_name");
  if (zoneName !== "") {
    return `name:${zoneName}`;
  }

  const zoneId = getString(route, "zone_id");
  return isPlaceholder(zoneId) ? undefined : `id:${zoneId}`;
}

function getRoute(config: JsonObject, expectedPattern: string): JsonObject | undefined {
  const route = getArray(config, "routes").find(
    (candidate) => isObject(candidate) && getString(candidate, "pattern") === expectedPattern,
  );
  return isObject(route) ? route : undefined;
}

function stripAnsi(value: string): string {
  // Intentional: matches ANSI escape sequences (ESC = \u001B).
  // oxlint-disable-next-line no-control-regex
  return value.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getObject(object: JsonObject, key: string): JsonObject {
  const value = object[key];
  return isObject(value) ? value : {};
}

function getArray(object: JsonObject, key: string): unknown[] {
  const value = object[key];
  return Array.isArray(value) ? value : [];
}

function getString(object: JsonObject, key: string): string {
  const value = object[key];
  return typeof value === "string" ? value : "";
}

function getFirstArrayObjectString(object: JsonObject, arrayKey: string, valueKey: string): string {
  const first = getArray(object, arrayKey)[0];
  return isObject(first) ? getString(first, valueKey) : "";
}

function getArrayObjectStringByBinding(
  object: JsonObject,
  arrayKey: string,
  binding: string,
  valueKey: string,
): string {
  const match = getArray(object, arrayKey).find(
    (candidate) => isObject(candidate) && getString(candidate, "binding") === binding,
  );
  return isObject(match) ? getString(match, valueKey) : "";
}
