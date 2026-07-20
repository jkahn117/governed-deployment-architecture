import type { ArtifactContract } from "@gda/contracts";
import {
  evaluateArtifactContract,
  staticAppStarterTemplateVersion,
} from "@gda/template-registry";
import { describe, expect, it } from "vitest";

/**
 * Pure artifact-contract evaluator.
 *
 * These cover the built-output contract rules the control plane enforces after a
 * build: required files must exist, forbidden paths/prefixes must not, and path
 * normalization is consistent with the runner's `find .` output.
 */
describe("evaluateArtifactContract", () => {
  // The shipped static-app contract: Vinext Worker runtime plus client assets.
  const contract: ArtifactContract = staticAppStarterTemplateVersion.artifactContract;

  it("accepts a valid Vinext runtime output (find-style ./ prefixes)", () => {
    const result = evaluateArtifactContract(contract, [
      "./server/index.js",
      "./client/.assetsignore",
      "./client/_next/static/chunk.js",
      "./client/favicon.ico",
    ]);
    expect(result).toEqual({ ok: true });
  });

  it("rejects output missing a required file", () => {
    const result = evaluateArtifactContract(contract, ["./client/_next/static/chunk.js"]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.violations).toContain("missing required file: server/index.js");
      expect(result.violations).toContain("missing required file: client/.assetsignore");
    }
  });

  it("rejects old assets-only output", () => {
    const result = evaluateArtifactContract(contract, [
      "./index.html",
      "./_next/static/chunk.js",
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.violations).toContain("missing required file: server/index.js");
      expect(result.violations).toContain("missing required file: client/.assetsignore");
    }
  });

  it("normalizes leading slash and bare paths equivalently", () => {
    expect(evaluateArtifactContract(contract, ["/server/index.js", "/client/.assetsignore"])).toEqual({ ok: true });
    expect(evaluateArtifactContract(contract, ["server/index.js", "client/.assetsignore"])).toEqual({ ok: true });
  });

  it("treats a non-slash forbidden entry as an exact file match, not a prefix", () => {
    const exactFileContract: ArtifactContract = {
      deployTarget: "wfp-assets",
      requiredFiles: [],
      forbiddenPaths: ["config"],
    };
    // "config" must not match "configuration.json" (exact-file semantics).
    expect(evaluateArtifactContract(exactFileContract, ["./configuration.json"])).toEqual({
      ok: true,
    });
    expect(evaluateArtifactContract(exactFileContract, ["./config"]).ok).toBe(false);
  });
});
