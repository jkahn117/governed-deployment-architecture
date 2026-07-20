import { describe, expect, it, vi } from "vitest";
import { createArtifactsRepositoryToken } from "../src/artifacts/artifacts-gateway.js";

// Regression coverage for the Artifacts token-mint chokepoint. The real
// Artifacts get() returns a callable RPC stub (typeof handle === "function"),
// which the previous isRecord()-based guard wrongly rejected — surfacing as
// "did not provide a repo token". See commit 77ee9af and the binding rule in
// the root AGENTS.md (do not duck-type bindings; trust the typed contract).
describe("createArtifactsRepositoryToken", () => {
  it("mints a token from a callable RPC-stub handle (typeof 'function')", async () => {
    const createToken = vi.fn(async (scope: string, ttlSeconds: number) => ({
      plaintext: "repo-token",
      expiresAt: "2026-06-12T19:15:00.000Z",
      scope,
      ttlSeconds,
    }));
    // Emulate the callable stub: a function value carrying a createToken method.
    const handle = Object.assign(function repoStub() {}, { createToken });

    const token = await createArtifactsRepositoryToken({
      repositoryHandle: handle,
      scope: "write",
      ttlSeconds: 900,
      missingTokenMessage: "Artifacts repository did not provide a repo token",
    });

    expect(createToken).toHaveBeenCalledWith("write", 900);
    expect(token).toMatchObject({ plaintext: "repo-token" });
  });

  it("throws the caller message and logs the handle shape when createToken is absent", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        createArtifactsRepositoryToken({
          repositoryHandle: { name: "no-token-repo" },
          scope: "write",
          ttlSeconds: 900,
          missingTokenMessage: "Artifacts repository did not provide a repo token",
        }),
      ).rejects.toThrow("Artifacts repository did not provide a repo token");
      expect(consoleError).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});
