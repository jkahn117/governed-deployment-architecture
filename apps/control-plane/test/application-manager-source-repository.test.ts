import { describe, expect, it, vi } from "vitest";
import { workerAppStarterTemplateId } from "@gda/template-registry";

import { prepareSourceRepository } from "../src/apps/application-manager.js";
import { createInMemoryControlPlaneRepository } from "../src/persistence/repository.js";
import type { App } from "@gda/contracts";

// Focuses on sequencing that the HTTP-level tests cannot observe: app source
// coordinates are saved before the account event-subscription wiring runs, and
// the wiring is awaited inline (not deferred to request-tail `waitUntil`) so it
// reliably completes before prepareSourceRepository returns.

describe("prepareSourceRepository sequencing", () => {
  it("saves the prepared repository before ensuring the Artifacts subscription, inline", async () => {
    const originalFetch = globalThis.fetch;
    const repository = createInMemoryControlPlaneRepository();
    const appRecord = makeApp();
    const fetchMock = vi.fn(async () => {
      const savedApp = await repository.getApp(appRecord.id);

      // The wiring must observe the already-saved source coordinates, proving the
      // durable write happens before the subscription side effect runs.
      expect(savedApp?.sourceRepository?.repositoryName).toBe(appRecord.projectName);

      return jsonResponse({
        success: true,
        result: [{ queue_id: "queue-123", queue_name: "gda-artifacts-push-events" }],
      });
    }) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    try {
      await repository.saveApp(appRecord);

      const result = await prepareSourceRepository({
        repository,
        caller: { tenantId: appRecord.tenantId, actorId: "actor-1" },
        request: { appId: appRecord.id },
        env: {
          CONTROL_PLANE_ACCOUNT_ID: "account-123",
          CONTROL_PLANE_API_TOKEN: "token-123",
          ARTIFACTS_PUSH_QUEUE_NAME: "gda-artifacts-push-events",
          ARTIFACTS: {
            async get(_repositoryName: string) {
              return {
                async fork(name: string) {
                  return {
                    name,
                    remote: `https://acct.artifacts.cloudflare.net/git/gda/${name}.git`,
                    defaultBranch: "main",
                    token: { plaintext: "fork-token" },
                  };
                },
                async log() {
                  return { commits: [{ id: "a".repeat(40) }] };
                },
              };
            },
            async create() {
              throw new Error("create() must not be called");
            },
          },
        },
      });

      expect(result.status).toBe(200);
      // The subscription wiring is awaited inline, so by the time prepare returns
      // the account REST calls have already been made (no waitUntil deferral).
      expect(fetchMock).toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

function makeApp(): App {
  return {
    id: "app-sequence-test",
    tenantId: "tenant-1",
    slug: "catalog",
    name: "Catalog",
    projectName: "quiet-river-12345678",
    templateId: workerAppStarterTemplateId,
    templateVersionId: `${workerAppStarterTemplateId}@0.1.0`,
    platformHostname: "catalog.apps.gda.local",
    capabilityGrants: [],
    createdAt: "2026-06-15T00:00:00.000Z",
    updatedAt: "2026-06-15T00:00:00.000Z",
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
