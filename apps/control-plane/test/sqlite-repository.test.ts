import { createQueuedBuildLifecycle, createSourceIdentity } from "@gda/build-lifecycle";
import { describe, expect, it } from "vitest";

import {
  createSqliteControlPlaneRepository,
  parseStoredAppRecord,
} from "../src/platforms/repository/sqlite-repository.js";

describe("sqlite repository persisted app compatibility", () => {
  it("normalizes legacy app records that predate capability grants", () => {
    const appRecord = parseStoredAppRecord(
      JSON.stringify({
        id: "app_legacy",
        tenantId: "tenant_legacy",
        slug: "legacy-app",
        name: "Legacy App",
        templateId: "template_worker",
        templateVersionId: "template_version_worker",
        platformHostname: "legacy-app.apps.example.com",
        d1DatabaseId: "database_legacy",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-02T00:00:00.000Z",
      }),
    );

    expect(appRecord).toEqual({
      id: "app_legacy",
      tenantId: "tenant_legacy",
      slug: "legacy-app",
      name: "Legacy App",
      templateId: "template_worker",
      templateVersionId: "template_version_worker",
      platformHostname: "legacy-app.apps.example.com",
      status: "active",
      capabilityGrants: [
        {
          capability: "d1",
          resourceRef: "database_legacy",
          status: "enabled",
          grantedAt: "2026-06-02T00:00:00.000Z",
        },
      ],
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-02T00:00:00.000Z",
    });
  });

  it("defaults missing legacy capability grants to an empty array", () => {
    const appRecord = parseStoredAppRecord(
      JSON.stringify({
        id: "app_static_legacy",
        tenantId: "tenant_legacy",
        slug: "static-legacy",
        name: "Static Legacy",
        templateId: "template_static",
        templateVersionId: "template_version_static",
        platformHostname: "static-legacy.apps.example.com",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
      }),
    );

    expect(appRecord.capabilityGrants).toEqual([]);
    expect(appRecord.status).toBe("active");
  });

  it("preserves archived lifecycle and cleanup state", () => {
    const appRecord = parseStoredAppRecord(
      JSON.stringify({
        id: "app_archived",
        tenantId: "tenant_legacy",
        slug: "archived-app",
        name: "Archived App",
        templateId: "template_static",
        templateVersionId: "template_version_static",
        platformHostname: "archived-app.apps.example.com",
        status: "archived",
        archivedAt: "2026-07-29T00:00:00.000Z",
        archiveCleanup: {
          status: "complete",
          workflowInstanceId: "archive-app-app_archived",
          lastCompletedStage: "mark-complete",
          updatedAt: "2026-07-29T00:10:00.000Z",
        },
        capabilityGrants: [],
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-07-29T00:10:00.000Z",
      }),
    );

    expect(appRecord).toMatchObject({
      status: "archived",
      archivedAt: "2026-07-29T00:00:00.000Z",
      archiveCleanup: {
        status: "complete",
        lastCompletedStage: "mark-complete",
      },
    });
  });
});

describe("sqlite repository canonical claim", () => {
  it("uses the Durable Object transaction API instead of raw transaction SQL", async () => {
    const statements: string[] = [];
    const sql = {
      exec(statement: string) {
        statements.push(statement);
        return { toArray: () => [] };
      },
    } as unknown as SqlStorage;
    let transactionCalls = 0;
    const repository = createSqliteControlPlaneRepository(sql, <T>(closure: () => T): T => {
      transactionCalls += 1;
      return closure();
    });
    const sourceIdentity = createSourceIdentity({
      sourceRepository: {
        artifactsNamespace: "gda",
        repositoryName: "transaction-test",
        gitRemoteUrl: "https://artifacts.example/gda/transaction-test.git",
        deployBranch: "main",
        preparationReadyAt: "2026-08-05T00:00:00.000Z",
        lineage: {
          templateRepositoryName: "template-static",
          baselineCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
      },
      pushedRef: "refs/heads/main",
      commitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    const lifecycle = createQueuedBuildLifecycle({
      appId: "app_transaction",
      tenantId: "tenant_transaction",
      sourceIdentity,
      buildAttemptId: "build_transaction",
      buildSessionId: "session_transaction",
      workflowInstanceId: "workflow_transaction",
      eventId: "event_transaction",
      now: "2026-08-05T00:00:00.000Z",
      sessionExpiresAt: "2026-08-05T00:15:00.000Z",
    });

    const claim = await repository.claimCanonicalBuildSource({
      buildAttempt: lifecycle.buildAttempt,
      buildSession: lifecycle.buildSession,
      buildEvents: lifecycle.buildEvents,
    });

    expect(claim.created).toBe(true);
    expect(transactionCalls).toBe(1);
    expect(
      statements.some((statement) => /\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/.test(statement)),
    ).toBe(false);
  });
});
