import { type BuildAttempt } from "@gda/contracts";
import { describe, expect, it } from "vitest";
import { authorizeBuildSessionAgentRequest } from "../src/builds/authorize-build-session-agent.js";
import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

const buildAttempt: BuildAttempt = {
  id: "build-attempt-1",
  appId: "app-1",
  tenantId: "tenant-1",
  sourceIdentity: {
    artifactsNamespace: "gda",
    repositoryName: "app-1",
    ref: "refs/heads/main",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
    deployBranch: "main",
  },
  status: "running",
  createdAt: "2026-07-20T00:00:00.000Z",
};

describe("build-session Agent authorization", () => {
  it("allows the tenant that owns the build attempt", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveBuildAttempt(buildAttempt);

    const response = await authorizeBuildSessionAgentRequest({
      request: createAgentRequest(buildAttempt.id, "tenant-1"),
      env: { ENABLE_DEV_IDENTITY: "true" },
      repository,
      agentRoute: createAgentRoute(buildAttempt.id),
    });

    expect(response).toBeUndefined();
  });

  it("conceals cross-tenant and unknown build attempts identically", async () => {
    const repository = createInMemoryControlPlaneRepository();
    await repository.saveBuildAttempt(buildAttempt);

    const crossTenantResponse = await authorizeBuildSessionAgentRequest({
      request: createAgentRequest(buildAttempt.id, "tenant-2"),
      env: { ENABLE_DEV_IDENTITY: "true" },
      repository,
      agentRoute: createAgentRoute(buildAttempt.id),
    });
    const unknownResponse = await authorizeBuildSessionAgentRequest({
      request: createAgentRequest("build-attempt-unknown", "tenant-1"),
      env: { ENABLE_DEV_IDENTITY: "true" },
      repository,
      agentRoute: createAgentRoute("build-attempt-unknown"),
    });

    expect(crossTenantResponse?.status).toBe(404);
    expect(unknownResponse?.status).toBe(404);
    await expect(crossTenantResponse?.json()).resolves.toEqual(
      await unknownResponse?.json(),
    );
  });

  it("rejects Agent routes outside the build-session boundary", async () => {
    const repository = createInMemoryControlPlaneRepository();

    const response = await authorizeBuildSessionAgentRequest({
      request: new Request("https://control-plane.example.com/agents/other/session-1", {
        headers: createDevIdentityHeaders("tenant-1"),
      }),
      env: { ENABLE_DEV_IDENTITY: "true" },
      repository,
      agentRoute: { className: "OTHER", name: "session-1" },
    });

    expect(response?.status).toBe(404);
  });
});

function createAgentRequest(buildAttemptId: string, tenantId: string): Request {
  return new Request(
    `https://control-plane.example.com/agents/build-sessions/${buildAttemptId}`,
    { headers: createDevIdentityHeaders(tenantId) },
  );
}

function createAgentRoute(buildAttemptId: string): { className: string; name: string } {
  return { className: "BUILD_SESSIONS", name: buildAttemptId };
}

function createDevIdentityHeaders(tenantId: string): HeadersInit {
  return {
    "x-gda-tenant-id": tenantId,
    "x-gda-actor-id": `actor-${tenantId}`,
  };
}
