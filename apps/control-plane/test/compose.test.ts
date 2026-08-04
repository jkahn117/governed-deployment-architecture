import { describe, expect, it } from "vitest";

import { compose, resolveBuildSession, type Services } from "../src/compose.js";
import type {
  BuildSessionNamespaceBinding,
  BuildSessionObjectStub,
  CanonicalBuildWorkflowBinding,
} from "../src/bindings.js";

// Minimal mock for the build-session DO namespace. The stub only needs the
// four methods the BuildSessionObjectStub type picks from the real DO.
function createMockSession(): BuildSessionObjectStub {
  return {
    setBuildAttempt: async () => {},
    setSession: async () => {},
    appendEvents: async () => {},
    getSnapshot: async () => ({
      buildAttempt: undefined,
      buildSession: undefined,
      buildEvents: [],
    }),
  };
}

function createMockNamespace(
  session: BuildSessionObjectStub = createMockSession(),
): BuildSessionNamespaceBinding {
  return {
    getByName: () => session,
  };
}

const mockWorkflow: CanonicalBuildWorkflowBinding = {
  create: async () => ({ id: "instance-1" }),
  get: async () => ({
    sendEvent: async () => {},
    status: async () => ({ status: "running" }),
    terminate: async () => {},
  }),
};

describe("compose", () => {
  it("returns undefined when env is not a record", async () => {
    expect(await compose(null)).toBeUndefined();
    expect(await compose(undefined)).toBeUndefined();
    expect(await compose("env")).toBeUndefined();
  });

  it("returns Services with fallback implementations when env is empty", async () => {
    const services = await compose({});

    expect(services).toBeDefined();
    // Core ports are always resolved (each resolver has a stub/fallback).
    expect(services!.repository).toBeDefined();
    expect(services!.buildRunner).toBeDefined();
    expect(services!.artifactStore).toBeDefined();
    expect(services!.deployerForTarget).toBeDefined();
    expect(services!.appCapabilities).toBeDefined();
  });

  it("omits optional fields when bindings are absent", async () => {
    const services = await compose({});

    expect(services).toBeDefined();
    expect(services!.buildSessionNamespace).toBeUndefined();
    expect(services!.appRouteCacheInvalidator).toBeUndefined();
    expect(services!.canonicalBuildWorkflow).toBeUndefined();
  });

  it("populates buildSessionNamespace when binding is present", async () => {
    const namespace = createMockNamespace();
    const services = await compose({ BUILD_SESSIONS: namespace });

    expect(services?.buildSessionNamespace).toBe(namespace);
  });

  it("populates appRouteCacheInvalidator when binding is present", async () => {
    const mockAppDirectory = { purgeAppRoute: async () => {} };
    const services = await compose({ APP_DIRECTORY: mockAppDirectory });

    expect(services?.appRouteCacheInvalidator).toBeDefined();
    expect(services?.appRouteCacheInvalidator?.purgeAppRoute).toBeTypeOf("function");
  });

  it("populates canonicalBuildWorkflow when binding is present", async () => {
    const services = await compose({ CANONICAL_BUILD_WORKFLOW: mockWorkflow });

    expect(services?.canonicalBuildWorkflow).toBe(mockWorkflow);
  });

  it("populates controlPlanePublicOrigin when binding is present", async () => {
    const services = await compose({ CONTROL_PLANE_PUBLIC_ORIGIN: "https://gda.example.com" });

    expect(services?.controlPlanePublicOrigin).toEqual({ publicOrigin: "https://gda.example.com" });
  });

  it("returns a consistent Services object with all fields populated", async () => {
    const namespace = createMockNamespace();
    const mockAppDirectory = { purgeAppRoute: async () => {} };
    const services = await compose({
      BUILD_SESSIONS: namespace,
      APP_DIRECTORY: mockAppDirectory,
      CANONICAL_BUILD_WORKFLOW: mockWorkflow,
    });

    expect(services).toBeDefined();
    expect(services!.repository).toBeDefined();
    expect(services!.buildRunner).toBeDefined();
    expect(services!.artifactStore).toBeDefined();
    expect(services!.deployerForTarget).toBeDefined();
    expect(services!.appCapabilities).toBeDefined();
    expect(services!.buildSessionNamespace).toBe(namespace);
    expect(services!.appRouteCacheInvalidator).toBeDefined();
    expect(services!.canonicalBuildWorkflow).toBe(mockWorkflow);
  });
});

describe("resolveBuildSession", () => {
  it("returns the session stub from the namespace", async () => {
    const session = createMockSession();
    let capturedName: string | undefined;
    const namespace: BuildSessionNamespaceBinding = {
      getByName: (name: string) => {
        capturedName = name;
        return session;
      },
    };
    const services = await compose({ BUILD_SESSIONS: namespace });
    expect(services).toBeDefined();

    const result = resolveBuildSession(services!, { buildAttemptId: "build-1" });

    expect(capturedName).toBe("build-1");
    expect(result).toBe(session);
  });

  it("returns undefined when namespace is missing", async () => {
    const services = await compose({});
    expect(services).toBeDefined();

    const result = resolveBuildSession(services!, { buildAttemptId: "build-1" });

    expect(result).toBeUndefined();
  });

  it("returns undefined when services is undefined (non-record env)", async () => {
    // compose returns undefined when env is not a record — resolveBuildSession
    // must handle that without throwing.
    const services = await compose(null);
    expect(services).toBeUndefined();

    const result = resolveBuildSession(services, { buildAttemptId: "build-1" });

    expect(result).toBeUndefined();
  });
});
