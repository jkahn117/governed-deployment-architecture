import type { App } from "@gda/contracts";
import { describe, expect, it } from "vitest";

import { resolveAppRoute, resolveAppRouteFetch } from "../src/apps/app-directory.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

describe("app directory", () => {
  it("does not resolve an archived app while retaining its stored slug", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const appRecord: App = {
      id: "app-archived",
      tenantId: "tenant-1",
      slug: "archived-app",
      name: "Archived App",
      projectName: "archived-app-project",
      templateId: "template-1",
      templateVersionId: "template-version-1",
      platformHostname: "archived-app.apps.example.com",
      status: "archived",
      archivedAt: "2026-07-29T00:00:00.000Z",
      capabilityGrants: [],
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-29T00:00:00.000Z",
    };
    await repository.saveApp(appRecord);

    const result = await resolveAppRoute({ repository, slug: appRecord.slug });
    expect(result).toEqual({ status: "not-found", reason: "app-archived" });

    const response = await resolveAppRouteFetch({
      repository,
      request: new Request(`https://directory.example.com/route/${appRecord.slug}`),
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { error: { reason: string } };
    expect(body.error.reason).toBe("app-archived");
    await expect(repository.getAppBySlug(appRecord.slug)).resolves.toEqual(appRecord);
  });

  it("returns missing-repository-name when an active app has no source repository name", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const appRecord: App = {
      id: "app-no-repo",
      tenantId: "tenant-1",
      slug: "no-repo-app",
      name: "No Repo App",
      templateId: "template-1",
      templateVersionId: "template-version-1",
      platformHostname: "no-repo-app.apps.example.com",
      status: "active",
      capabilityGrants: [],
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
    };
    await repository.saveApp(appRecord);

    const result = await resolveAppRoute({ repository, slug: appRecord.slug });
    expect(result).toEqual({ status: "not-found", reason: "missing-repository-name" });
  });
});
