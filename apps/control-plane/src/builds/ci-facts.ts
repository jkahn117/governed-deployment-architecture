/** Bounded, versioned facts accepted from platform-owned CI inspection commands. */
import type { CiRunnerResult } from "@cloudflare/ci";
import { z } from "zod";

export const CI_FACTS_MAX_BYTES = 64 * 1024;

const shaSchema = z.string().regex(/^[a-f0-9]{40}$/i);

const sourceInspectionFactsSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("source-inspection"),
    beforeCommitSha: shaSchema,
    afterCommitSha: shaSchema,
    changedPaths: z.array(z.string().min(1).max(1024)).max(2_000),
  })
  .strict();

const outputFactsSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("build-output"),
    manifestHash: z.string().regex(/^[a-f0-9]{64}$/i),
    outputDirectory: z.string().min(1).max(1024),
    outputFiles: z.array(z.string().min(1).max(1024)).max(2_000),
  })
  .strict();

export type SourceInspectionFacts = z.infer<typeof sourceInspectionFactsSchema>;
export type OutputFacts = z.infer<typeof outputFactsSchema>;

/** Resolves initial-push comparison against persisted app lineage, or fails closed. */
export function resolveComparisonSha(input: {
  beforeCommitSha: string | undefined;
  baselineCommitSha: string | undefined;
}): string {
  const beforeCommitSha = input.beforeCommitSha;
  if (beforeCommitSha !== undefined && !/^0{40}$/.test(beforeCommitSha)) {
    return shaSchema.parse(beforeCommitSha);
  }
  if (input.baselineCommitSha === undefined) {
    throw new Error("initial source push has no persisted baseline commit");
  }
  return shaSchema.parse(input.baselineCommitSha);
}

/** Parses runner stdout without consuming streams or accepting oversized facts. */
export function parseSourceInspectionFacts(
  result: Pick<CiRunnerResult, "logs">,
): SourceInspectionFacts {
  return parseBoundedFacts(result.logs.stdout, sourceInspectionFactsSchema);
}

/** Parses bounded output facts used by artifact contract and identity evaluation. */
export function parseOutputFacts(result: Pick<CiRunnerResult, "logs">): OutputFacts {
  return parseBoundedFacts(result.logs.stdout, outputFactsSchema);
}

function parseBoundedFacts<T>(
  stdout: string | ReadableStream<Uint8Array>,
  schema: z.ZodType<T>,
): T {
  if (typeof stdout !== "string") {
    throw new Error("CI facts stdout must be an inline string");
  }
  if (new TextEncoder().encode(stdout).byteLength > CI_FACTS_MAX_BYTES) {
    throw new Error(`CI facts stdout exceeds ${CI_FACTS_MAX_BYTES} bytes`);
  }

  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new Error("CI facts stdout is not valid JSON");
  }
  return schema.parse(value);
}
