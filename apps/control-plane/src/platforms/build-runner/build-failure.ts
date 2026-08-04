/**
 * Maps failed sandbox commands into the {@link BuildRunResult} failure shape and
 * builds the human-facing failure messages surfaced in persisted build status.
 *
 * Kept separate from the runner orchestration so the message/excerpt policy (how
 * much command output is echoed to users) lives in one place.
 */
import type { BuildExecutionStage, BuildStageFailure } from "./build-runner.js";

// Bounded excerpt length for stderr/stdout echoed into user-facing messages.
const FAILURE_OUTPUT_EXCERPT_LENGTH = 1200;

// Maps a failed sandbox command into a failed build result for the given stage.
export function failure(
  failedStage: BuildExecutionStage,
  result: { exitCode: number; stdout: string; stderr: string },
  startedAt: number,
): BuildStageFailure {
  return {
    status: "failed",
    failedStage,
    exitCode: result.exitCode,
    message: describeFailedBuild(failedStage, result),
    logs: { stdout: result.stdout, stderr: result.stderr },
    durationMs: Date.now() - startedAt,
  };
}

// Includes a bounded stderr/stdout excerpt in persisted build status so live
// smoke users see the actionable command failure rather than only an exit code.
function describeFailedBuild(
  failedStage: BuildExecutionStage,
  result: { exitCode: number; stdout: string; stderr: string },
): string {
  const outputExcerpt = summarizeCommandOutput(result);
  const baseMessage = `build failed during ${failedStage} (exit ${result.exitCode})`;

  return outputExcerpt.length === 0 ? baseMessage : `${baseMessage}: ${outputExcerpt}`;
}

// Describes a single failed stage command for stage events (running/completed/
// failed), distinct from the overall build-failure message above.
export function describeFailedCommand(
  failedStage: BuildExecutionStage,
  result: { exitCode: number; stdout: string; stderr: string },
): string {
  const outputExcerpt = summarizeCommandOutput(result);
  const baseMessage = `${failedStage} exited ${result.exitCode}`;

  return outputExcerpt.length === 0 ? baseMessage : `${baseMessage}: ${outputExcerpt}`;
}

// Prefers stderr, falls back to stdout, and tail-truncates to the excerpt bound.
function summarizeCommandOutput(result: { stdout: string; stderr: string }): string {
  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();
  const output = stderr.length > 0 ? stderr : stdout;

  if (output.length <= FAILURE_OUTPUT_EXCERPT_LENGTH) {
    return output;
  }

  return `...${output.slice(output.length - FAILURE_OUTPUT_EXCERPT_LENGTH)}`;
}
