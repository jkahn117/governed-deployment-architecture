import type { CiSandbox, DirectoryBackup } from "@cloudflare/ci/worker";
import { describe, expect, it, vi } from "vitest";

import { createStubReviewSandboxManager } from "../src/platforms/ci/review-sandbox-manager.js";
import { createRecordingReviewSandboxManager } from "./support/review-sandbox-manager.js";

const sandbox = vi.hoisted(() => ({
  restoreBackup: vi.fn(),
  exec: vi.fn(),
  exposePort: vi.fn(),
  destroy: vi.fn(),
}));
const getSandbox = vi.hoisted(() => vi.fn(() => sandbox));

vi.mock("@cloudflare/sandbox", () => ({ getSandbox }));

import { createSandboxReviewSandboxManager } from "../src/platforms/ci/sandbox-review-sandbox-manager.js";

describe("ReviewSandboxManager", () => {
  const commitSha = "abcdef0123456789abcdef0123456789abcdef01";

  it("allocates a deterministic DNS-safe stable name", () => {
    const manager = createStubReviewSandboxManager();
    expect(
      manager.allocateName({
        buildAttemptId: "build_attempt_1",
        baseName: "Steps App",
        commitSha,
      }),
    ).toBe("steps-app-abcdef0");
  });

  it("restores, serves, exposes, and reads the archive from the named sandbox", async () => {
    sandbox.restoreBackup.mockResolvedValue({ success: true, id: "backup-1", dir: "/workspace" });
    sandbox.exec
      .mockResolvedValueOnce({ success: true, stdout: "preview-started\n", stderr: "" })
      .mockResolvedValueOnce({
        success: true,
        stdout: Buffer.from("archive bytes").toString("base64"),
        stderr: "",
      });
    sandbox.exposePort.mockResolvedValue({
      url: "https://preview.example.com",
      port: 8080,
      name: undefined,
    });
    const manager = createSandboxReviewSandboxManager({
      sandboxNamespace: {} as DurableObjectNamespace<CiSandbox>,
      previewHostname: "preview.example.com",
    });
    const snapshot: DirectoryBackup = { id: "backup-1", dir: "/workspace" };

    await manager.restore({ sandboxName: "steps-app-abcdef0", snapshot });
    const served = await manager.serve({
      sandboxName: "steps-app-abcdef0",
      workspaceDir: "/workspace/repo",
      outputDirectory: "dist",
    });
    const archive = await manager.readArchive({
      sandboxName: "steps-app-abcdef0",
      workspaceDir: "/workspace/repo",
      outputDirectory: "dist",
    });

    expect(sandbox.restoreBackup).toHaveBeenCalledWith(snapshot);
    expect(sandbox.exec.mock.calls[0]?.[1]).toEqual({ cwd: "/workspace/repo" });
    expect(sandbox.exposePort).toHaveBeenCalledWith(8080, {
      hostname: "preview.example.com",
    });
    expect(served).toEqual({ previewUrl: "https://preview.example.com" });
    expect(new TextDecoder().decode(archive)).toBe("archive bytes");
    expect(sandbox.exec.mock.calls[1]?.[0]).toContain("/workspace/repo/dist");
    expect(sandbox.exec.mock.calls[1]?.[0]).toContain("10000000");
    expect(sandbox.exec.mock.calls[1]?.[0]).toMatch(/^sh -c '/);
  });

  it("propagates destroy failures so cleanup can retry", async () => {
    sandbox.destroy.mockRejectedValueOnce(new Error("transient destroy failure"));
    const manager = createSandboxReviewSandboxManager({
      sandboxNamespace: {} as DurableObjectNamespace<CiSandbox>,
    });
    const input = { buildAttemptId: "build_attempt_1", sandboxName: "steps-app-abcdef0" };

    await expect(manager.destroy(input)).rejects.toThrow("transient destroy failure");
    expect(sandbox.destroy).toHaveBeenCalledOnce();
  });

  it("recording double captures every retained-review operation", async () => {
    const manager = createRecordingReviewSandboxManager();
    const name = manager.allocateName({
      buildAttemptId: "ba_1",
      baseName: "repo",
      commitSha,
    });
    const snapshot = { id: "backup-1", dir: "/workspace" };
    await manager.restore({ sandboxName: name, snapshot });
    await manager.serve({
      sandboxName: name,
      workspaceDir: "/workspace/repo",
      outputDirectory: "dist",
    });
    await manager.readArchive({
      sandboxName: name,
      workspaceDir: "/workspace/repo",
      outputDirectory: "dist",
    });
    await manager.destroy({ buildAttemptId: "ba_1", sandboxName: name });

    expect(manager.allocated).toHaveLength(1);
    expect(manager.restored).toEqual([{ sandboxName: name, snapshot }]);
    expect(manager.served).toHaveLength(1);
    expect(manager.archives).toHaveLength(1);
    expect(manager.destroyed).toEqual([{ buildAttemptId: "ba_1", sandboxName: name }]);
  });
});
