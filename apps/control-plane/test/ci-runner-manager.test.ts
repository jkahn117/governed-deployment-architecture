import { describe, expect, it } from "vitest";

import { compose } from "../src/compose.js";
import {
  createCiRunnerManager,
  createRecordingCiRunnerManager,
} from "../src/platforms/ci/ci-runner-manager.js";

/** Pins the command surface used directly by CanonicalBuildWorkflow. */
describe("CiRunnerManager", () => {
  const afterSha = "2222222222222222222222222222222222222222";
  const beforeSha = "1111111111111111111111111111111111111111";

  it("builds bounded source inspection without tenant commands", () => {
    const command = createCiRunnerManager().buildSourceInspectionCommand({
      beforeCommitSha: beforeSha,
      afterCommitSha: afterSha,
      templateId: "static-app-starter",
      editablePaths: ["src/"],
    });

    expect(command).toContain("$ARTIFACTS_REMOTE");
    expect(command).toContain("$ARTIFACTS_TOKEN");
    expect(command).toContain('fetch -q --depth=1 origin "$BEFORE_SHA"');
    expect(command).toContain('fetch -q --depth=1 origin "$AFTER_SHA"');
    expect(command).toContain("source-inspection");
    expect(command).toContain("65536");
    expect(command).toContain("/templates/static-app-starter");
    expect(command).not.toContain("pnpm install");
  });

  it("builds install, overlay, and bounded output-fact commands", () => {
    const manager = createCiRunnerManager();
    expect(manager.buildInstallDependenciesCommand()).toContain("pnpm install");
    expect(
      manager.buildPlatformOverlayCommand({
        templateId: "static-app-starter",
        workspaceDir: "/workspace",
        editablePaths: ["src/"],
      }),
    ).toContain("/templates/static-app-starter");

    const output = manager.buildOutputFactsCommand({
      outputDirectory: "dist",
      templateId: "static-app-starter",
      editablePaths: ["src/"],
    });
    expect(output).toContain("build-output");
    expect(output).toContain("65536");
    expect(output).not.toContain("deploy");
  });

  it("recording double captures the retained command inputs", () => {
    const manager = createRecordingCiRunnerManager();
    manager.buildSourceInspectionCommand({
      beforeCommitSha: beforeSha,
      afterCommitSha: afterSha,
      templateId: "static-app-starter",
      editablePaths: ["src/"],
    });
    manager.buildInstallDependenciesCommand();
    manager.buildOutputFactsCommand({
      outputDirectory: "dist",
      templateId: "static-app-starter",
      editablePaths: ["src/"],
    });

    expect(manager.diffs).toEqual([
      expect.objectContaining({ beforeCommitSha: beforeSha, afterCommitSha: afterSha }),
    ]);
    expect(manager.installCalls).toBe(1);
    expect(manager.outputFacts).toEqual([expect.objectContaining({ outputDirectory: "dist" })]);
  });

  it("compose attaches CI and review managers without the retired runner seam", async () => {
    const services = await compose({});
    expect(services?.ciRunnerManager).toBeDefined();
    expect(services?.reviewSandboxManager).toBeDefined();
    expect(services).not.toHaveProperty("buildRunner");
  });
});
