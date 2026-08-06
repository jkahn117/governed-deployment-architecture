import {
  type App,
  type CapabilityGrant,
  type CapabilityKind,
  type QueryAppDatabaseRequest,
  queryAppDatabaseResponseSchema,
} from "@gda/contracts";
import { evaluateQueryAppDatabasePolicy } from "@gda/policy";

import {
  badRequest,
  conflict,
  type JsonResult,
  forbidden,
  notFound,
  serviceUnavailable,
} from "../api/json.js";
import type { Services } from "../compose.js";
import type { CallerContext } from "../identity.js";
import { createId } from "../lib.js";
import { runD1Query } from "../platforms/d1-rest.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

/**
 * Governed SQL access to a worker-app's platform-provisioned D1 database.
 *
 * The control plane is the only credentialed path to these per-app, isolated
 * databases (ADR-0003), so this operation is how an end user (dashboard SQL
 * console) or an agent (MCP tool) reads and modifies app data without ever
 * holding platform account credentials.
 *
 * Tenancy is the policy boundary: a tenant may only query its own app's
 * database, which is naturally isolated, so the blast radius is the tenant's own
 * data. POLICY(d1-sql): the prototype has a small statement-level guard for
 * obviously dangerous console actions (dropping/altering schema, attaching DBs,
 * or broad deletes). This is not a full SQL parser; it is a conservative safety
 * rail before a future richer statement policy attaches here.
 */

// Shared lookup for `App.capabilityGrants` (ADR-0005). Every capability (D1
// today, more later) is tracked as a `CapabilityGrant` in a flat array rather
// than a dedicated per-capability field. Inlined here because this is the only
// HTTP-operation caller; the promotion path does its own inline lookup.
function findCapabilityGrant(app: App, capability: CapabilityKind): CapabilityGrant | undefined {
  return app.capabilityGrants.find((grant) => grant.capability === capability);
}

export async function queryAppDatabase(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: QueryAppDatabaseRequest;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request, services } = input;
  const appRecord = await repository.getApp(request.appId);
  const policyDecision = evaluateQueryAppDatabasePolicy({
    context: {
      decisionId: createId("policy"),
      tenantId: caller.tenantId,
      actorId: caller.actorId,
      operation: "queryAppDatabase",
      appId: request.appId,
      createdAt: new Date().toISOString(),
    },
    app: appRecord,
  });

  await repository.savePolicyDecision(policyDecision);

  // Ownership check: not found OR not the caller's tenant both read as 404 so we
  // never disclose the existence of another tenant's app.
  if (
    policyDecision.reasons.includes("app was not found") ||
    policyDecision.reasons.includes("app does not belong to tenant")
  ) {
    return notFound("app was not found");
  }

  // The database is provisioned at first deploy. No id means either a static-app
  // (no database) or a worker-app that has not been deployed yet.
  if (policyDecision.reasons.includes("app has no provisioned database")) {
    return conflict(
      "app has no provisioned database; deploy the worker-app at least once before querying",
    );
  }

  if (policyDecision.decision === "deny") {
    return forbidden("policy denied queryAppDatabase", { policyDecision });
  }

  const d1Grant = appRecord === undefined ? undefined : findCapabilityGrant(appRecord, "d1");

  if (appRecord === undefined || d1Grant === undefined) {
    throw new Error("queryAppDatabase policy allowed without an app database");
  }

  const unsafeSqlReason = findUnsafeConsoleSqlReason(request.sql);

  if (unsafeSqlReason !== undefined) {
    return forbidden(`SQL console blocked this statement: ${unsafeSqlReason}`);
  }

  // Querying a real database requires the live account credentials the control
  // plane holds only in approved deployed environments. Local dev / stub
  // deployments have a placeholder database id and no live D1 to reach.
  const wfpDeployConfig = services.wfpDeployConfig;

  if (wfpDeployConfig === undefined) {
    return serviceUnavailable(
      "querying an app database requires live deployment configuration (WFP_DEPLOY_ENABLED)",
    );
  }

  try {
    const statements = await runD1Query({
      accountId: wfpDeployConfig.accountId,
      apiToken: wfpDeployConfig.apiToken,
      databaseId: d1Grant.resourceRef,
      sql: request.sql,
      ...(request.params !== undefined ? { params: request.params } : {}),
    });

    return {
      status: 200,
      body: queryAppDatabaseResponseSchema.parse({ statements }),
    };
  } catch (error: unknown) {
    // Surface the D1 error (SQL/permission/quota) so the console/agent can act.
    return badRequest(error instanceof Error ? error.message : "database query failed");
  }
}

function findUnsafeConsoleSqlReason(sql: string): string | undefined {
  const normalizedStatements = stripSqlComments(sql)
    .split(";")
    .map((statement) => statement.trim().replaceAll(/\s+/g, " ").toLowerCase())
    .filter((statement) => statement.length > 0);

  for (const statement of normalizedStatements) {
    const [firstKeyword, secondKeyword] = statement.split(" ");

    if (firstKeyword === "drop") {
      return "DROP statements can remove tables or indexes needed by the app";
    }

    if (firstKeyword === "alter") {
      return "ALTER statements can break the app schema managed by the platform";
    }

    if (firstKeyword === "truncate") {
      return "TRUNCATE statements can erase app data";
    }

    if (firstKeyword === "attach" || firstKeyword === "detach") {
      return "ATTACH and DETACH are not allowed from the governed app console";
    }

    if (firstKeyword === "vacuum" || firstKeyword === "reindex") {
      return "maintenance statements are not allowed from the governed app console";
    }

    if (firstKeyword === "pragma" && secondKeyword === "writable_schema") {
      return "PRAGMA writable_schema is not allowed";
    }

    if (firstKeyword === "delete" && !/\bwhere\b/.test(statement)) {
      return "DELETE statements must include a WHERE clause";
    }
  }

  return undefined;
}

function stripSqlComments(sql: string): string {
  return sql.replaceAll(/--.*$/gm, "").replaceAll(/\/\*[\s\S]*?\*\//g, "");
}
