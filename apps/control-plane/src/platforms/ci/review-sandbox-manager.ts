/**
 * Domain-facing port for the retained CI review sandbox.
 *
 * Official CI runners own ephemeral execution and produce a public
 * DirectoryBackup. This manager is intentionally narrower: it restores the
 * final snapshot into one stable sandbox, serves and archives its built output,
 * and destroys that execution state. It receives no deployer or ArtifactStore.
 */

import type { DirectoryBackup } from "@cloudflare/ci/worker";

import { sandboxNameForInput } from "./sandbox-naming.js";

export type ReviewSandboxAllocateInput = {
  buildAttemptId: string;
  baseName: string;
  commitSha: string;
};

export type ReviewSandboxRestoreInput = {
  sandboxName: string;
  snapshot: DirectoryBackup;
};

export type ReviewSandboxServeInput = {
  sandboxName: string;
  workspaceDir: string;
  outputDirectory: string;
};

export type ReviewSandboxArchiveInput = ReviewSandboxServeInput;

export type ReviewSandboxDestroyInput = {
  buildAttemptId: string;
  sandboxName: string;
};

/** Lifecycle and output access for retained review execution state only. */
export type ReviewSandboxManager = {
  allocateName(input: ReviewSandboxAllocateInput): string;
  restore(input: ReviewSandboxRestoreInput): Promise<void>;
  serve(input: ReviewSandboxServeInput): Promise<{ previewUrl: string | undefined }>;
  readArchive(input: ReviewSandboxArchiveInput): Promise<Uint8Array>;
  destroy(input: ReviewSandboxDestroyInput): Promise<void>;
};

/** Binding-absent implementation for Node tests. */
export function createStubReviewSandboxManager(input?: {
  archiveBytes?: Uint8Array;
  previewUrl?: string;
}): ReviewSandboxManager {
  return {
    allocateName(allocateInput) {
      return sandboxNameForInput(
        `${allocateInput.baseName}-${allocateInput.commitSha.slice(0, 7)}`,
      );
    },
    async restore() {},
    async serve() {
      return { previewUrl: input?.previewUrl };
    },
    async readArchive() {
      return input?.archiveBytes ?? new Uint8Array();
    },
    async destroy() {},
  };
}
