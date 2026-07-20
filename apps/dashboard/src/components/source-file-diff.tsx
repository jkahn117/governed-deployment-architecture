"use client";

import { useMemo } from "react";
import type { SourceDiffFile } from "@gda/contracts";
import { parseDiffFromFile } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";

/**
 * Renders one source file pair with @pierre/diffs (arbitrary before/after contents).
 *
 * Client-only: Pierre uses Shadow DOM + Shiki. Binary/truncated files fall back to
 * a plain notice instead of forcing a broken highlight.
 */
export function SourceFileDiff({ file }: { file: SourceDiffFile }) {
  const fileDiff = useMemo(() => {
    if (file.binary || (file.before === undefined && file.after === undefined)) {
      return undefined;
    }

    return parseDiffFromFile(
      {
        name: file.previousPath ?? file.path,
        contents: file.before ?? "",
      },
      {
        name: file.path,
        contents: file.after ?? "",
      },
    );
  }, [file.path, file.previousPath, file.before, file.after, file.binary]);

  if (file.binary) {
    return (
      <p className="text-muted-foreground text-sm">
        Binary file — content not shown.
      </p>
    );
  }

  if (fileDiff === undefined) {
    return (
      <p className="text-muted-foreground text-sm">
        File content unavailable for this path.
      </p>
    );
  }

  return (
    <div className="overflow-hidden rounded-md border text-sm">
      {file.truncated ? (
        <p className="text-muted-foreground border-b px-3 py-2 text-xs">
          Content truncated for display (size cap).
        </p>
      ) : null}
      <FileDiff
        fileDiff={fileDiff}
        options={{
          diffStyle: "split",
          themeType: "system",
        }}
        // Worker pool off for the prototype so the dashboard does not need a
        // separate Pierre worker asset pipeline.
        disableWorkerPool
      />
    </div>
  );
}
