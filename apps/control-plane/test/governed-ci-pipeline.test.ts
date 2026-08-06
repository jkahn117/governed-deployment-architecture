import { describe, expect, it } from "vitest";

import {
  CI_FACTS_MAX_BYTES,
  parseOutputFacts,
  parseSourceInspectionFacts,
  resolveComparisonSha,
} from "../src/builds/ci-facts.js";
import { runGovernedCiSequence } from "../src/builds/ci-pipeline-sequence.js";

describe("governed CI pipeline", () => {
  it("claims before inspection and persists policy before install", async () => {
    const calls: string[] = [];
    await runSequence(calls);
    expect(calls).toEqual(["claim", "inspect", "policy", "install", "build", "output", "review"]);
  });

  it("exits a duplicate without invoking a runner", async () => {
    const calls: string[] = [];
    await runSequence(calls, { duplicate: true });
    expect(calls).toEqual(["claim"]);
  });

  it("does not install or build after a policy denial", async () => {
    const calls: string[] = [];
    await runSequence(calls, { denied: true });
    expect(calls).toEqual(["claim", "inspect", "policy", "deny"]);
  });

  it("passes the final build snapshot to the review boundary", async () => {
    const snapshots: string[] = [];
    await runGovernedCiSequence({
      async claim() {
        return { kind: "claimed", value: "build" };
      },
      async inspect() {
        return { facts: [], runner: { snapshot: "inspection" } };
      },
      async evaluatePolicy() {
        return { allowed: true };
      },
      async deny() {},
      async install() {
        return { snapshot: "install" };
      },
      async build() {
        return { snapshot: "build" };
      },
      async inspectOutput() {
        return { facts: [], runner: { snapshot: "output" } };
      },
      async review(_claim, _facts, runner) {
        snapshots.push(runner.snapshot);
      },
    });
    expect(snapshots).toEqual(["output"]);
  });
});

describe("bounded CI facts", () => {
  const sourceFacts = JSON.stringify({
    version: 1,
    kind: "source-inspection",
    beforeCommitSha: "a".repeat(40),
    afterCommitSha: "b".repeat(40),
    changedPaths: ["src/index.ts"],
  });

  it("parses bounded versioned source and output facts", () => {
    expect(parseSourceInspectionFacts(logs(sourceFacts)).changedPaths).toEqual(["src/index.ts"]);
    expect(
      parseOutputFacts(
        logs(
          JSON.stringify({
            version: 1,
            kind: "build-output",
            manifestHash: "c".repeat(64),
            outputDirectory: "dist",
            outputFiles: ["./index.html"],
          }),
        ),
      ).outputDirectory,
    ).toBe("dist");
  });

  it("rejects stream, oversized, and malformed stdout", () => {
    expect(() =>
      parseSourceInspectionFacts({
        logs: { stdout: new ReadableStream<Uint8Array>(), stderr: "" },
      }),
    ).toThrow("inline string");
    expect(() => parseSourceInspectionFacts(logs("x".repeat(CI_FACTS_MAX_BYTES + 1)))).toThrow(
      "exceeds",
    );
    expect(() => parseSourceInspectionFacts(logs("not-json"))).toThrow("valid JSON");
  });

  it("uses the persisted baseline for all-zero before and otherwise fails closed", () => {
    const baselineCommitSha = "c".repeat(40);
    expect(
      resolveComparisonSha({
        beforeCommitSha: "0".repeat(40),
        baselineCommitSha,
      }),
    ).toBe(baselineCommitSha);
    expect(() =>
      resolveComparisonSha({
        beforeCommitSha: "0".repeat(40),
        baselineCommitSha: undefined,
      }),
    ).toThrow("no persisted baseline");
  });
});

function logs(stdout: string) {
  return { logs: { stdout, stderr: "" } };
}

async function runSequence(
  calls: string[],
  options: { duplicate?: boolean; denied?: boolean } = {},
): Promise<void> {
  await runGovernedCiSequence({
    async claim() {
      calls.push("claim");
      return options.duplicate
        ? { kind: "exit" as const }
        : { kind: "claimed" as const, value: "build" };
    },
    async inspect() {
      calls.push("inspect");
      return { facts: [], runner: "inspection" };
    },
    async evaluatePolicy() {
      calls.push("policy");
      return { allowed: options.denied !== true };
    },
    async deny() {
      calls.push("deny");
    },
    async install() {
      calls.push("install");
      return "install";
    },
    async build() {
      calls.push("build");
      return "build";
    },
    async inspectOutput() {
      calls.push("output");
      return { facts: [], runner: "output" };
    },
    async review() {
      calls.push("review");
    },
  });
}
