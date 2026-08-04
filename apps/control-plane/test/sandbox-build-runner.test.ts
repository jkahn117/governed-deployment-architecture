import { execFileSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSandbox, type Sandbox } from "@cloudflare/sandbox";

const sandboxMocks = vi.hoisted(() => ({
  destroy: vi.fn(),
  exec: vi.fn(),
  exposePort: vi.fn(),
}));

vi.mock("@cloudflare/sandbox", () => ({
  getSandbox: vi.fn(() => sandboxMocks),
}));

import {
  createSandboxBuildRunner,
  platformOwnedTemplateOverlayCommand,
  previewServeInnerScript,
  workerAppPreviewAssetsIgnore,
  workerAppPreviewWranglerConfig,
} from "../src/platforms/build-runner/sandbox-build-runner.js";

describe("platformOwnedTemplateOverlayCommand", () => {
  // The overlay refreshes platform-owned files from the golden baseline onto a
  // tenant checkout. It must (1) be valid shell, (2) skip the tenant-editable
  // roots so tenant edits survive, and (3) copy everything else.
  const overlay = platformOwnedTemplateOverlayCommand(
    "worker-app-starter",
    "/workspace/source",
    ["src/", "migrations/", "README.md", "docs/"],
  );

  it("produces a syntactically valid POSIX shell command", () => {
    expect(() =>
      execFileSync("sh", ["-n"], { input: overlay, stdio: ["pipe", "ignore", "pipe"] }),
    ).not.toThrow();
  });

  it("copies from the golden baseline into the checkout, replacing each entry", () => {
    expect(overlay).toContain("/templates/worker-app-starter");
    expect(overlay).toContain("/workspace/source");
    // rm-then-cp to the exact path so platform directories merge cleanly instead
    // of nesting (cp -R into an existing dir).
    expect(overlay).toContain("rm -rf");
    expect(overlay).toContain("cp -R");
  });

  it("skips tenant-editable roots and VCS/build caches", () => {
    // Editable roots (normalized to bare names) appear in the skip set so they
    // are preserved from the checkout, not overwritten by the baseline.
    expect(overlay).toContain(" src ");
    expect(overlay).toContain(" migrations ");
    expect(overlay).toContain(" docs ");
    expect(overlay).toContain(" .git ");
    expect(overlay).toContain(" node_modules ");
  });
});

describe("previewServeInnerScript", () => {
  // Fast guard against shell quoting/joining regressions in the serve-preview
  // script. `sh -n` parses without executing, so this surfaces bugs like an
  // unterminated for/do/done loop in milliseconds rather than via a sandbox build.
  it("produces a syntactically valid POSIX shell script", () => {
    const script = previewServeInnerScript("dist", 8080);

    expect(() =>
      execFileSync("sh", ["-n"], { input: script, stdio: ["pipe", "ignore", "pipe"] }),
    ).not.toThrow();
  });

  // The worker-app branch is the deploy gate for tenant-authored server code:
  // detect the built Worker, seed a local D1 from the artifact migrations, boot
  // it under wrangler dev, and assert readiness before approval.
  it("includes a worker-app branch that boots wrangler dev and asserts readiness", () => {
    const script = previewServeInnerScript("dist", 8080);

    // Detects the built Worker entry and previews a staged copy (keeps dist/
    // pristine for the content-addressed archive).
    expect(script).toContain("test -f 'dist/_worker.js'");
    expect(script).toContain("cp -r 'dist' 'dist-preview'");
    // Seeds the local D1 from the artifact migrations, then boots the built
    // Worker locally and asserts readiness via /api/health.
    expect(script).toContain("wrangler d1 execute DB");
    expect(script).toContain("wrangler dev -c 'wrangler.preview.json'");
    expect(script).toContain("/api/health");
    // d1 execute and dev must share the same local-persistence dir.
    expect(script).toContain("--persist-to '.wrangler-preview-state'");
  });
});

describe("workerAppPreviewWranglerConfig", () => {
  it("points main at the built worker and binds local assets + D1 under the platform contract", () => {
    const config = JSON.parse(workerAppPreviewWranglerConfig("dist-preview")) as {
      main: string;
      compatibility_date: string;
      assets: { directory: string; binding: string; not_found_handling: string };
      d1_databases: Array<{ binding: string }>;
    };

    expect(config.main).toBe("dist-preview/_worker.js");
    expect(config.assets).toMatchObject({
      directory: "dist-preview",
      binding: "ASSETS",
      not_found_handling: "single-page-application",
    });
    expect(config.d1_databases[0]?.binding).toBe("DB");
    expect(config.compatibility_date).toBe("2026-06-15");
  });
});

describe("workerAppPreviewAssetsIgnore", () => {
  it("root-anchors exclusions so worker code and migrations are not served but nested assets are", () => {
    const lines = workerAppPreviewAssetsIgnore.split("\n").filter((line) => line.length > 0);

    // Hides the runnable Worker module(s) and the migration SQL from served assets.
    expect(lines).toContain("/_worker.js");
    expect(lines).toContain("/migrations/");
    // Every pattern is root-anchored; a bare "*.js" would wrongly exclude nested
    // client assets under assets/ and break the SPA.
    expect(lines.every((line) => line.startsWith("/"))).toBe(true);
  });
});

describe("SandboxBuildRunner", () => {
  beforeEach(() => {
    vi.mocked(getSandbox).mockClear();
    sandboxMocks.destroy.mockReset();
    sandboxMocks.exec.mockReset();
    sandboxMocks.exposePort.mockReset();
  });

  it("includes sandbox stderr in failed stage events and build failure messages", async () => {
    const stageEvents: Array<{ stage: string; status: string; message?: string }> = [];
    const runner = createSandboxBuildRunner(
      {} as DurableObjectNamespace<Sandbox>,
    );

    sandboxMocks.exec
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({
        success: false,
        exitCode: 1,
        stdout: "build stdout detail",
        stderr: "missing static export script",
      });

    const result = await runner.run(
      {
        buildId: "build-test",
        sandboxName: "build-test",
        source: {
          kind: "template-baseline",
          templateId: "static-app-starter",
          templateVersionId: "static-app-starter@0.1.0",
        },
        buildCommand: "pnpm build",
        outputDirectory: "dist",
      },
      {
        onStage: (event) => {
          stageEvents.push(event);
        },
      },
    );

    expect(result).toMatchObject({
      status: "failed",
      failedStage: "run-build",
      message: "build failed during run-build (exit 1): missing static export script",
    });
    expect(stageEvents.at(-1)).toMatchObject({
      stage: "run-build",
      status: "failed",
      message: "run-build exited 1: missing static export script",
    });
  });

  it("checks out Artifacts source and evaluates changed paths before building", async () => {
    const stageEvents: Array<{ stage: string; status: string; message?: string }> = [];
    const runner = createSandboxBuildRunner({} as DurableObjectNamespace<Sandbox>);

    sandboxMocks.exec
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({
        success: true,
        exitCode: 0,
        stdout: "HEAD=2222222222222222222222222222222222222222\nSTATUS\nPAGE_TSX_SHA256=abc123",
        stderr: "",
      })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "app/page.tsx\n", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "built", stderr: "" })
      .mockResolvedValueOnce({
        success: true,
        exitCode: 0,
        stdout: "SOURCE_PAGE_SHA256=abc123\nOUTPUT_INDEX_SHA256=def456\nOUTPUT_HEADINGS=[\"New heading\"]",
        stderr: "",
      })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "abc123", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "./index.html\n", stderr: "" });

    const result = await runner.run(
      {
        buildId: "build-artifacts",
        sandboxName: "build-artifacts",
        source: {
          kind: "artifacts-checkout",
          templateId: "static-app-starter",
          templateVersionId: "static-app-starter@0.1.0",
          remoteUrl: "https://artifacts.example/gda/app.git",
          beforeCommitSha: "1111111111111111111111111111111111111111",
          afterCommitSha: "2222222222222222222222222222222222222222",
          readToken: "read-token",
          editablePaths: ["app/", "components/", "public/", "README.md", "docs/"],
        },
        buildCommand: "pnpm build",
        outputDirectory: "dist",
      },
      {
        onStage: (event) => {
          stageEvents.push(event);
        },
        async onSourceChangePolicy(input) {
          expect(input.changedPaths).toEqual(["app/page.tsx"]);
          return { allowed: true };
        },
      },
    );

    expect(result.status).toBe("succeeded");
    expect(sandboxMocks.exec.mock.calls[0]?.[0]).toContain("clone --no-checkout");
    // The platform-owned overlay copies the golden baseline into the checkout,
    // skipping the tenant-editable roots (and VCS/build caches) so tenant edits
    // are preserved while platform files are refreshed.
    expect(sandboxMocks.exec.mock.calls[0]?.[0]).toContain("/templates/static-app-starter");
    expect(sandboxMocks.exec.mock.calls[0]?.[0]).toContain("cp -R");
    expect(sandboxMocks.exec.mock.calls[0]?.[0]).toContain(" app ");
    expect(sandboxMocks.exec.mock.calls[0]?.[0]).not.toContain("worker/index.ts");
    expect(sandboxMocks.exec.mock.calls[1]?.[0]).toContain("git rev-parse HEAD");
    expect(sandboxMocks.exec.mock.calls[2]?.[0]).toContain("git diff --name-only");
    expect(stageEvents.map((event) => `${event.stage}:${event.status}`)).toContain(
      "source-change-policy:completed",
    );
    // run() stops at publish-artifact; serve-preview is a separate call so the
    // orchestrator can evaluate the artifact contract before preview starts.
    expect(stageEvents.map((event) => `${event.stage}:${event.status}`)).not.toContain(
      "serve-preview:completed",
    );
  });

  it("uses a DNS-safe sandbox name for the build sandbox", async () => {
    const runner = createSandboxBuildRunner(
      {} as DurableObjectNamespace<Sandbox>,
      "preview.example.com",
    );
    const buildId = "build-c686b458-593b-4f27-9277-ec5302c99000-vkxosyveilf40jbf";

    sandboxMocks.exec
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "built", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "abc123", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "./index.html\n", stderr: "" });

    const result = await runner.run({
      buildId,
      sandboxName: "crimson-badger-0fe642f1-fba302e",
      source: {
        kind: "template-baseline",
        templateId: "static-app-starter",
        templateVersionId: "static-app-starter@0.1.0",
      },
      buildCommand: "pnpm build",
      outputDirectory: "dist",
    });

    expect(result.status).toBe("succeeded");
    const sandboxName = vi.mocked(getSandbox).mock.calls[0]?.[1];
    const sandboxOptions = vi.mocked(getSandbox).mock.calls[0]?.[2];

    expect(sandboxName).toEqual(expect.any(String));
    expect(sandboxOptions).toMatchObject({ normalizeId: true });
    expect(sandboxName).not.toContain("_");
    expect(sandboxName).toBe("crimson-badger-0fe642f1-fba302e");
    expect(`8080-${sandboxName}`.length).toBeLessThanOrEqual(63);
    // run() no longer exposes the preview port; that moved to servePreview().
    expect(sandboxMocks.exposePort).not.toHaveBeenCalled();
  });

  it("servePreview starts the preview server and exposes the port on the same sandbox", async () => {
    const stageEvents: Array<{ stage: string; status: string; message?: string }> = [];
    const runner = createSandboxBuildRunner(
      {} as DurableObjectNamespace<Sandbox>,
      "preview.example.com",
    );

    sandboxMocks.exec
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "preview-started", stderr: "" });
    sandboxMocks.exposePort.mockResolvedValueOnce({
      port: 8080,
      url: "https://preview.example.com",
    });

    const result = await runner.servePreview(
      {
        buildId: "build-preview",
        sandboxName: "crimson-badger-0fe642f1-fba302e",
        source: {
          kind: "template-baseline",
          templateId: "static-app-starter",
          templateVersionId: "static-app-starter@0.1.0",
        },
        outputDirectory: "dist",
      },
      {
        onStage: (event) => {
          stageEvents.push(event);
        },
      },
    );

    expect(result).toMatchObject({ status: "succeeded", previewUrl: "https://preview.example.com" });
    // servePreview re-attaches to the sandbox created by run() by sandboxName.
    expect(vi.mocked(getSandbox).mock.calls[0]?.[1]).toBe("crimson-badger-0fe642f1-fba302e");
    expect(stageEvents.map((event) => `${event.stage}:${event.status}`)).toEqual([
      "serve-preview:running",
      "serve-preview:completed",
    ]);
    expect(sandboxMocks.exposePort).toHaveBeenCalledWith(8080, {
      hostname: "preview.example.com",
    });
  });

  it("servePreview runs the worker-app runtime gate even without a preview hostname", async () => {
    const stageEvents: Array<{ stage: string; status: string; message?: string }> = [];
    const runner = createSandboxBuildRunner({} as DurableObjectNamespace<Sandbox>);

    sandboxMocks.exec
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "preview-started", stderr: "" });

    const result = await runner.servePreview(
      {
        buildId: "build-preview-no-host",
        sandboxName: "build-preview-no-host",
        source: {
          kind: "template-baseline",
          templateId: "worker-app-starter",
          templateVersionId: "worker-app-starter@0.1.0",
        },
        outputDirectory: "dist",
      },
      {
        onStage: (event) => {
          stageEvents.push(event);
        },
      },
    );

    // serve-preview runs regardless of previewHostname (it is the worker-app
    // runtime/data-path gate); only exposePort is gated on the hostname.
    expect(result).toMatchObject({ status: "succeeded", previewUrl: undefined });
    expect(sandboxMocks.exposePort).not.toHaveBeenCalled();
    expect(stageEvents.map((event) => `${event.stage}:${event.status}`)).toContain(
      "serve-preview:completed",
    );
  });

  it("servePreview fails the build when the preview server does not become ready", async () => {
    const stageEvents: Array<{ stage: string; status: string; message?: string }> = [];
    const runner = createSandboxBuildRunner({} as DurableObjectNamespace<Sandbox>);

    sandboxMocks.exec
      .mockResolvedValueOnce({
        success: false,
        exitCode: 1,
        stdout: "",
        stderr: "preview did not become ready",
      });

    const result = await runner.servePreview(
      {
        buildId: "build-preview-fail",
        sandboxName: "build-preview-fail",
        source: {
          kind: "template-baseline",
          templateId: "static-app-starter",
          templateVersionId: "static-app-starter@0.1.0",
        },
        outputDirectory: "dist",
      },
      {
        onStage: (event) => {
          stageEvents.push(event);
        },
      },
    );

    expect(result).toMatchObject({
      status: "failed",
      failedStage: "serve-preview",
    });
    expect(stageEvents.at(-1)).toMatchObject({
      stage: "serve-preview",
      status: "failed",
    });
  });

  it("hybrid methods re-attach by sandbox name and do not destroy on stage failure", async () => {
    const stageEvents: Array<{ stage: string; status: string; message?: string }> = [];
    const runner = createSandboxBuildRunner({} as DurableObjectNamespace<Sandbox>);
    const input = {
      buildId: "build-hybrid",
      sandboxName: "hybrid-sandbox",
      source: {
        kind: "template-baseline" as const,
        templateId: "static-app-starter",
        templateVersionId: "static-app-starter@0.1.0",
      },
      buildCommand: "pnpm build",
      outputDirectory: "dist",
    };

    sandboxMocks.exec
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({
        success: false,
        exitCode: 1,
        stdout: "",
        stderr: "build blew up",
      });

    const checkout = await runner.checkoutAndInstall(input, {
      onStage: (event) => {
        stageEvents.push(event);
      },
    });
    expect(checkout).toMatchObject({
      status: "succeeded",
      sandboxName: "hybrid-sandbox",
      workspaceDir: "/templates/static-app-starter",
    });

    const built = await runner.build(input, {
      onStage: (event) => {
        stageEvents.push(event);
      },
    });
    expect(built).toMatchObject({
      status: "failed",
      failedStage: "run-build",
      message: expect.stringContaining("build blew up"),
    });

    // Mid-method failure must leave the sandbox for Workflow retry.
    expect(sandboxMocks.destroy).not.toHaveBeenCalled();
    expect(vi.mocked(getSandbox).mock.calls.map((call) => call[1])).toEqual([
      "hybrid-sandbox",
      "hybrid-sandbox",
    ]);
    expect(vi.mocked(getSandbox).mock.calls.every((call) =>
      call[2] && typeof call[2] === "object" && "normalizeId" in call[2] && call[2].normalizeId === true
      && "sleepAfter" in call[2] && call[2].sleepAfter === "2h",
    )).toBe(true);
    expect(stageEvents.map((event) => `${event.stage}:${event.status}`)).toEqual([
      "checkout-source:running",
      "checkout-source:completed",
      "validate-template:running",
      "validate-template:completed",
      "install-dependencies:running",
      "install-dependencies:completed",
      "run-build:running",
      "run-build:failed",
    ]);
  });

  it("publishArtifact returns manifest hash and output files without destroying the sandbox", async () => {
    const runner = createSandboxBuildRunner({} as DurableObjectNamespace<Sandbox>);

    sandboxMocks.exec
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "manifest-abc", stderr: "" })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "./index.html\n", stderr: "" });

    const result = await runner.publishArtifact({
      buildId: "build-publish",
      sandboxName: "publish-sandbox",
      source: {
        kind: "template-baseline",
        templateId: "static-app-starter",
        templateVersionId: "static-app-starter@0.1.0",
      },
      buildCommand: "pnpm build",
      outputDirectory: "dist",
    });

    expect(result).toMatchObject({
      status: "succeeded",
      manifestHash: "manifest-abc",
      outputDirectory: "dist",
      outputFiles: ["./index.html"],
    });
    expect(sandboxMocks.destroy).not.toHaveBeenCalled();
  });

  it("fails before validation when source-change policy denies an Artifacts diff", async () => {
    const stageEvents: Array<{ stage: string; status: string; message?: string }> = [];
    const runner = createSandboxBuildRunner({} as DurableObjectNamespace<Sandbox>);

    sandboxMocks.exec
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({
        success: true,
        exitCode: 0,
        stdout: "HEAD=2222222222222222222222222222222222222222\nSTATUS\nPAGE_TSX_SHA256=abc123",
        stderr: "",
      })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "package.json\n", stderr: "" });

    const result = await runner.run(
      {
        buildId: "build-denied",
        sandboxName: "build-denied",
        source: {
          kind: "artifacts-checkout",
          templateId: "static-app-starter",
          templateVersionId: "static-app-starter@0.1.0",
          remoteUrl: "https://artifacts.example/gda/app.git",
          beforeCommitSha: "1111111111111111111111111111111111111111",
          afterCommitSha: "2222222222222222222222222222222222222222",
          readToken: "read-token",
          editablePaths: ["app/", "components/", "public/", "README.md", "docs/"],
        },
        buildCommand: "pnpm build",
        outputDirectory: "dist",
      },
      {
        onStage: (event) => {
          stageEvents.push(event);
        },
        async onSourceChangePolicy() {
          return { allowed: false, message: "policy denied source change: package.json is platform-owned" };
        },
      },
    );

    expect(result).toMatchObject({
      status: "failed",
      failedStage: "source-change-policy",
      message: "build failed during source-change-policy (exit 1): policy denied source change: package.json is platform-owned",
    });
    expect(sandboxMocks.exec).toHaveBeenCalledTimes(3);
    expect(stageEvents.at(-1)).toMatchObject({
      stage: "source-change-policy",
      status: "failed",
      message: "policy denied source change: package.json is platform-owned",
    });
  });
});
