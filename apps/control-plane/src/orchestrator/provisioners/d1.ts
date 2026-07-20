import { getWfpDeployConfig } from "../../bindings.js";
import { isRecord } from "../../util/records.js";

/**
 * Database provisioning seam for worker-app deployments.
 *
 * worker-app templates (e.g. worker-app-starter) declare a D1 binding
 * (`DB`). The platform — not the tenant — owns the database: at first deploy the
 * control plane provisions an isolated D1 database for the app and binds it to
 * the deployed User Worker. This port keeps that side effect behind an interface
 * so the promotion path can provision deterministically in tests/smoke/dev and
 * call the real Cloudflare API only in approved live environments.
 *
 * Like the Deployer port, this module is side-effect-free at load.
 */

// What the provisioner needs to create/resolve one app's isolated database.
export type ProvisionDatabaseInput = {
  appId: string;
  tenantId: string;
  // App slug: used to derive a human-readable database name.
  appSlug: string;
};

export type ProvisionDatabaseResult = {
  // Cloudflare D1 database id to bind on the deployed Worker (as `DB`).
  databaseId: string;
};

// The promotion path depends on this port, not on any concrete provider.
export interface DatabaseProvisioner {
  provision(input: ProvisionDatabaseInput): Promise<ProvisionDatabaseResult>;
}

/**
 * Deterministic in-process provisioner.
 *
 * SHIM(deploy-d1): used for Node tests, the in-process smoke runner, and local
 * dev without live WFP config. It performs no account mutation; it derives a
 * stable, clearly-fake database id from the app id so the worker-app deploy seam
 * (provision -> bind `DB` -> deploy) is exercised end to end without touching a
 * Cloudflare account.
 */
export function createStubDatabaseProvisioner(): DatabaseProvisioner {
  return {
    async provision(input: ProvisionDatabaseInput): Promise<ProvisionDatabaseResult> {
      // Deterministic and obviously-fake so it is never mistaken for a real id.
      return { databaseId: `d1-local-${input.appId}` };
    },
  };
}

type Fetcher = typeof fetch;

export type CloudflareD1ProvisionerOptions = {
  accountId: string;
  apiToken: string;
  fetcher?: Fetcher;
};

/**
 * Live Cloudflare D1 provisioner.
 *
 * Creates one isolated database per app via the D1 create-database REST API
 * (POST /accounts/{accountId}/d1/database) and returns the new database UUID,
 * which the promotion path persists on the App and binds onto the deployed
 * Worker as `DB`. Account-mutating, so it is selected only when live WFP config
 * + `CONTROL_PLANE_API_TOKEN` are present (see resolveDatabaseProvisioner).
 *
 * NOTE(live-verify): not yet smoked against a live account. NOTE(d1-migrations):
 * this creates an EMPTY database — it does not apply the template's
 * `migrations/` schema, because the migration SQL lives in the template baseline,
 * not in the built `dist` artifact this seam can reach. Until a migration
 * pipeline exists, a deployed worker-app serves its SPA but its data API queries
 * an empty schema. Tracked as the next step for the worker-app path.
 */
export function createCloudflareD1Provisioner(
  options: CloudflareD1ProvisionerOptions,
): DatabaseProvisioner {
  const fetcher = options.fetcher ?? fetch;
  const url = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/d1/database`;

  return {
    async provision(input: ProvisionDatabaseInput): Promise<ProvisionDatabaseResult> {
      // Human-readable, per-app database name. App slugs are globally unique in
      // the prototype, so this is a stable, collision-free name per app.
      const databaseName = `gda-${input.appSlug}`;
      const response = await fetcher(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: databaseName }),
      });
      const body = (await response.json().catch(() => undefined)) as unknown;

      if (!response.ok || !isRecord(body) || body["success"] !== true) {
        throw new Error(
          `Cloudflare D1 create-database failed for ${databaseName}${describeFailure(body)}`,
        );
      }

      const result = body["result"];
      const databaseId = isRecord(result) && typeof result["uuid"] === "string"
        ? result["uuid"]
        : undefined;

      if (databaseId === undefined || databaseId.length === 0) {
        throw new Error(`Cloudflare D1 create-database response missing result.uuid`);
      }

      return { databaseId };
    },
  };
}

/**
 * Selects the database provisioner for the current environment.
 *
 * Mirrors {@link import("../resolve-deployer.js").resolveDeployer}: with live WFP
 * config + token present (deployed, approved environment) it returns the real
 * Cloudflare D1 provisioner; otherwise — Node tests/smoke and unconfigured local
 * dev — it returns the deterministic stub so the provision -> bind -> deploy seam
 * runs end to end without account mutation.
 */
export function resolveDatabaseProvisioner(env: unknown): DatabaseProvisioner {
  const wfpDeployConfig = getWfpDeployConfig(env);

  if (wfpDeployConfig !== undefined) {
    return createCloudflareD1Provisioner({
      accountId: wfpDeployConfig.accountId,
      apiToken: wfpDeployConfig.apiToken,
    });
  }

  return createStubDatabaseProvisioner();
}

// Surfaces Cloudflare API error/message detail so a live provisioning failure
// identifies the real account/permission/quota issue without leaking the token.
function describeFailure(body: unknown): string {
  if (!isRecord(body)) {
    return "";
  }

  const detail = [body["errors"], body["messages"]]
    .filter(Array.isArray)
    .flat()
    .map((entry) => {
      if (!isRecord(entry)) {
        return "";
      }

      const code = typeof entry["code"] === "number" ? `${entry["code"]}: ` : "";
      const message = typeof entry["message"] === "string" ? entry["message"] : "";

      return `${code}${message}`.trim();
    })
    .filter((message) => message.length > 0)
    .join(", ");

  return detail.length === 0 ? "" : `: ${detail}`;
}
