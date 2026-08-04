import { describe, expect, it } from "vitest";
import { createStubBuildRunner } from "../src/platforms/build-runner/stub-build-runner.js";

const baselineInput = {
  buildId: "build-stub",
  sandboxName: "stub-sandbox",
  source: {
    kind: "template-baseline" as const,
    templateId: "static-app-starter",
    templateVersionId: "static-app-starter@0.1.0",
  },
  buildCommand: "pnpm build",
  outputDirectory: "dist/client",
};

describe("StubBuildRunner hybrid methods", () => {
  it("checkoutAndInstall, build, and publishArtifact report stages and typed outputs", async () => {
    const runner = createStubBuildRunner();
    const stages: string[] = [];
    const onStage = (event: { stage: string; status: string }) => {
      stages.push(`${event.stage}:${event.status}`);
    };

    const checkout = await runner.checkoutAndInstall(baselineInput, { onStage });
    expect(checkout).toMatchObject({
      status: "succeeded",
      sandboxName: "stub-sandbox",
      workspaceDir: "/templates/static-app-starter",
    });

    const built = await runner.build(baselineInput, { onStage });
    expect(built.status).toBe("succeeded");

    const published = await runner.publishArtifact(baselineInput, { onStage });
    expect(published).toMatchObject({
      status: "succeeded",
      manifestHash: "stub-manifest-static-app-starter@0.1.0",
      outputDirectory: "dist/client",
    });
    if (published.status === "succeeded") {
      expect(published.outputFiles).toContain("index.html");
    }

    expect(stages).toEqual([
      "checkout-source:running",
      "checkout-source:completed",
      "validate-template:running",
      "validate-template:completed",
      "install-dependencies:running",
      "install-dependencies:completed",
      "run-build:running",
      "run-build:completed",
      "publish-artifact:running",
      "publish-artifact:completed",
    ]);
  });

  it("run() composes hybrid methods for expand-phase callers", async () => {
    const runner = createStubBuildRunner();
    const stages: string[] = [];

    const result = await runner.run(baselineInput, {
      onStage: (event) => {
        stages.push(`${event.stage}:${event.status}`);
      },
    });

    expect(result).toMatchObject({
      status: "succeeded",
      manifestHash: "stub-manifest-static-app-starter@0.1.0",
      outputDirectory: "dist/client",
    });
    expect(stages).toContain("checkout-source:completed");
    expect(stages).toContain("run-build:completed");
    expect(stages).toContain("publish-artifact:completed");
    expect(stages).not.toContain("serve-preview:completed");
  });
});
