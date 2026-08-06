/**
 * Raw Sandbox adapter for the retained review environment.
 *
 * This is the only application adapter that attaches to the CI SANDBOX
 * namespace directly. Official @cloudflare/ci runners own all ephemeral stage
 * sandboxes; this adapter receives only their final public DirectoryBackup.
 */

import type { CiSandbox } from "@cloudflare/ci/worker";
import { getSandbox, type Sandbox } from "@cloudflare/sandbox";

import { prototypeQuotaLimits } from "../../config.js";
import { PREVIEW_SERVER_PORT, previewServeCommand } from "./preview-server.js";
import type { ReviewSandboxArchiveInput, ReviewSandboxManager } from "./review-sandbox-manager.js";
import { sandboxNameForInput } from "./sandbox-naming.js";
import { base64ToBytes, shellQuote } from "./sandbox-shell.js";

const REVIEW_SANDBOX_SLEEP_AFTER = "2h";
const REVIEW_ARCHIVE_PATH = "/tmp/gda-review-artifact.tar.gz";

export type SandboxReviewSandboxManagerOptions = {
  sandboxNamespace: DurableObjectNamespace<CiSandbox>;
  previewHostname?: string;
};

function attachSandbox(options: SandboxReviewSandboxManagerOptions, sandboxName: string): Sandbox {
  return getSandbox(options.sandboxNamespace, sandboxNameForInput(sandboxName), {
    normalizeId: true,
    sleepAfter: REVIEW_SANDBOX_SLEEP_AFTER,
  });
}

function outputPath(input: ReviewSandboxArchiveInput): string {
  return input.outputDirectory.startsWith("/")
    ? input.outputDirectory
    : `${input.workspaceDir}/${input.outputDirectory}`;
}

function archiveCommand(input: ReviewSandboxArchiveInput): string {
  const maxArchiveBytes = prototypeQuotaLimits.maxBuiltArtifactSizeBytes;
  const script = `rm -f ${shellQuote(REVIEW_ARCHIVE_PATH)}; tar -C ${shellQuote(outputPath(input))} -czf ${shellQuote(REVIEW_ARCHIVE_PATH)} . || exit 1; size=$(wc -c < ${shellQuote(REVIEW_ARCHIVE_PATH)}); if [ "$size" -gt ${maxArchiveBytes} ]; then echo 'review archive exceeds ${maxArchiveBytes} bytes' >&2; exit 1; fi; base64 < ${shellQuote(REVIEW_ARCHIVE_PATH)} | tr -d '\\n'; rm -f ${shellQuote(REVIEW_ARCHIVE_PATH)}`;
  return `sh -c ${shellQuote(script)}`;
}

/** Creates the production retained-review adapter over the official namespace. */
export function createSandboxReviewSandboxManager(
  options: SandboxReviewSandboxManagerOptions,
): ReviewSandboxManager {
  return {
    allocateName(input) {
      return sandboxNameForInput(`${input.baseName}-${input.commitSha.slice(0, 7)}`);
    },
    async restore(input) {
      const restored = await attachSandbox(options, input.sandboxName).restoreBackup(
        input.snapshot,
      );
      if (!restored.success) {
        throw new Error(`review sandbox restore failed for ${input.sandboxName}`);
      }
    },
    async serve(input) {
      const sandbox = attachSandbox(options, input.sandboxName);
      const result = await sandbox.exec(
        previewServeCommand(input.outputDirectory, PREVIEW_SERVER_PORT),
        { cwd: input.workspaceDir },
      );
      if (!result.success) {
        throw new Error(`review preview failed for ${input.sandboxName}: ${result.stderr}`);
      }

      if (options.previewHostname === undefined) {
        return { previewUrl: undefined };
      }

      const exposed = await sandbox.exposePort(PREVIEW_SERVER_PORT, {
        hostname: options.previewHostname,
      });
      return { previewUrl: exposed.url };
    },
    async readArchive(input) {
      const archive = await attachSandbox(options, input.sandboxName).exec(archiveCommand(input));
      if (!archive.success || archive.stdout.trim() === "") {
        throw new Error(`review archive failed for ${input.sandboxName}`);
      }
      return base64ToBytes(archive.stdout.trim());
    },
    async destroy(input) {
      await attachSandbox(options, input.sandboxName).destroy();
    },
  };
}
