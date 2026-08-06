import {
  createStubReviewSandboxManager,
  type ReviewSandboxManager,
  type ReviewSandboxAllocateInput,
  type ReviewSandboxRestoreInput,
  type ReviewSandboxServeInput,
  type ReviewSandboxArchiveInput,
  type ReviewSandboxDestroyInput,
} from "../../src/platforms/ci/review-sandbox-manager.js";

/** Recording ReviewSandboxManager for domain and cleanup contract tests. */
export function createRecordingReviewSandboxManager(input?: {
  archiveBytes?: Uint8Array;
  previewUrl?: string;
}): ReviewSandboxManager & {
  allocated: ReviewSandboxAllocateInput[];
  restored: ReviewSandboxRestoreInput[];
  served: ReviewSandboxServeInput[];
  archives: ReviewSandboxArchiveInput[];
  destroyed: ReviewSandboxDestroyInput[];
} {
  const allocated: ReviewSandboxAllocateInput[] = [];
  const restored: ReviewSandboxRestoreInput[] = [];
  const served: ReviewSandboxServeInput[] = [];
  const archives: ReviewSandboxArchiveInput[] = [];
  const destroyed: ReviewSandboxDestroyInput[] = [];
  const inner = createStubReviewSandboxManager(input);

  return {
    allocated,
    restored,
    served,
    archives,
    destroyed,
    allocateName(allocateInput) {
      allocated.push(allocateInput);
      return inner.allocateName(allocateInput);
    },
    async restore(restoreInput) {
      restored.push(restoreInput);
      await inner.restore(restoreInput);
    },
    async serve(serveInput) {
      served.push(serveInput);
      return inner.serve(serveInput);
    },
    async readArchive(archiveInput) {
      archives.push(archiveInput);
      return inner.readArchive(archiveInput);
    },
    async destroy(destroyInput) {
      destroyed.push(destroyInput);
      await inner.destroy(destroyInput);
    },
  };
}
