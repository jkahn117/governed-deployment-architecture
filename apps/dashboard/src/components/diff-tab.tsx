"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import type {
  AppVersionListItem,
  DiffAppSourceResponse,
  SourceDiffFile,
} from "@gda/contracts";
import { ArrowRight, FileDiff } from "lucide-react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { SourceFileDiff } from "@/components/source-file-diff";
import { diffAppSourceAction } from "@/lib/actions";
import { formatTimestamp } from "@/lib/utils";

/**
 * Diff tab: compare source commits between two retained AppVersions.
 * File contents come from control-plane diffAppSource (Artifacts binding) and
 * render with @pierre/diffs.
 */
export function DiffTab({
  appId,
  initialVersions,
  initialActiveAppVersionId,
  loadError,
}: {
  appId: string;
  initialVersions: AppVersionListItem[];
  initialActiveAppVersionId: string | undefined;
  // Set when the server failed to load versions on first paint.
  loadError: string | undefined;
}) {
  const versions = initialVersions;
  const activeAppVersionId = initialActiveAppVersionId;
  const [error] = useState<string | undefined>(loadError);
  const [contentPending, startContentTransition] = useTransition();
  const [contentError, setContentError] = useState<string | undefined>(undefined);
  const [content, setContent] = useState<DiffAppSourceResponse | undefined>(
    undefined,
  );
  const [selectedPath, setSelectedPath] = useState<string | undefined>(undefined);

  // Default base = active production version when present; else previous of newest.
  // Default head = newest version that is not the base.
  const defaults = useMemo(
    () => pickDefaultVersionIds(versions, activeAppVersionId),
    [versions, activeAppVersionId],
  );
  const [baseId, setBaseId] = useState<string | undefined>(defaults.baseId);
  const [headId, setHeadId] = useState<string | undefined>(defaults.headId);

  // Keep picker selection coherent if ids disappeared from the version list.
  const resolvedBaseId =
    baseId !== undefined && versions.some((item) => item.appVersion.id === baseId)
      ? baseId
      : defaults.baseId;
  const resolvedHeadId =
    headId !== undefined && versions.some((item) => item.appVersion.id === headId)
      ? headId
      : defaults.headId;

  const baseItem = versions.find((item) => item.appVersion.id === resolvedBaseId);
  const headItem = versions.find((item) => item.appVersion.id === resolvedHeadId);
  const sameCommit =
    baseItem !== undefined
    && headItem !== undefined
    && baseItem.appVersion.sourceIdentity.commitSha
      === headItem.appVersion.sourceIdentity.commitSha;

  // Load true base..head file contents when both versions are selected and differ.
  useEffect(() => {
    if (
      resolvedBaseId === undefined
      || resolvedHeadId === undefined
      || resolvedBaseId === resolvedHeadId
      || sameCommit
    ) {
      setContent(undefined);
      setSelectedPath(undefined);
      setContentError(undefined);
      return;
    }

    let cancelled = false;
    setContentError(undefined);
    startContentTransition(async () => {
      const result = await diffAppSourceAction(
        appId,
        resolvedBaseId,
        resolvedHeadId,
      );
      if (cancelled) {
        return;
      }
      if (result.ok) {
        setContent(result.data);
        setSelectedPath(result.data.files[0]?.path);
      } else {
        setContent(undefined);
        setSelectedPath(undefined);
        setContentError(`${result.error} (status ${result.status})`);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [appId, resolvedBaseId, resolvedHeadId, sameCommit]);

  const selectedFile: SourceDiffFile | undefined = content?.files.find(
    (file) => file.path === selectedPath,
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400">
            <FileDiff className="size-4" />
          </span>
          Source diff
        </CardTitle>
        <CardDescription className="mt-1">
          Compare source between retained app versions.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {error ? <p className="text-destructive text-sm">{error}</p> : null}

        {versions.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No promoted app versions yet. Approve a build on the Build tab to
            create the first version.
          </p>
        ) : versions.length === 1 ? (
          <SingleVersionPanel
            item={versions[0]!}
            isActive={versions[0]!.appVersion.id === activeAppVersionId}
          />
        ) : (
          <>
            <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-end">
              <div className="min-w-0 flex-1">
                <VersionPicker
                  label="Base (before)"
                  versions={versions}
                  selectedId={resolvedBaseId}
                  activeAppVersionId={activeAppVersionId}
                  onChange={setBaseId}
                />
              </div>
              <div className="text-muted-foreground flex shrink-0 items-center justify-center pb-2">
                <ArrowRight className="size-4" aria-hidden />
                <span className="sr-only">compared to</span>
              </div>
              <div className="min-w-0 flex-1">
                <VersionPicker
                  label="Head (after)"
                  versions={versions}
                  selectedId={resolvedHeadId}
                  activeAppVersionId={activeAppVersionId}
                  onChange={setHeadId}
                />
              </div>
            </div>

            {sameCommit ? (
              <p className="text-muted-foreground text-sm">
                Both versions point at the same source commit (
                <span className="font-mono">
                  {shortSha(baseItem!.appVersion.sourceIdentity.commitSha)}
                </span>
                ). No source change between them.
              </p>
            ) : null}

            {contentError ? (
              <p className="text-destructive text-sm">{contentError}</p>
            ) : null}

            {contentPending && content === undefined && !sameCommit ? (
              <p className="text-muted-foreground text-sm">
                Computing source diff…
              </p>
            ) : null}

            {content !== undefined ? (
              <ContentDiffPanel
                content={content}
                selectedPath={selectedPath}
                onSelectPath={setSelectedPath}
                selectedFile={selectedFile}
                loading={contentPending}
              />
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

// Chooses sensible base/head defaults for the Diff pickers.
function pickDefaultVersionIds(
  versions: AppVersionListItem[],
  activeAppVersionId: string | undefined,
): { baseId: string | undefined; headId: string | undefined } {
  if (versions.length === 0) {
    return { baseId: undefined, headId: undefined };
  }
  if (versions.length === 1) {
    return { baseId: versions[0]!.appVersion.id, headId: undefined };
  }

  const newest = versions[0]!;
  const active =
    activeAppVersionId !== undefined
      ? versions.find((item) => item.appVersion.id === activeAppVersionId)
      : undefined;

  if (active !== undefined && active.appVersion.id !== newest.appVersion.id) {
    return {
      baseId: active.appVersion.id,
      headId: newest.appVersion.id,
    };
  }

  return {
    baseId: versions[1]!.appVersion.id,
    headId: newest.appVersion.id,
  };
}

function VersionPicker({
  label,
  versions,
  selectedId,
  activeAppVersionId,
  onChange,
}: {
  label: string;
  versions: AppVersionListItem[];
  selectedId: string | undefined;
  activeAppVersionId: string | undefined;
  onChange: (id: string) => void;
}) {
  return (
    <label className="space-y-1.5 text-sm">
      <span className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
        {label}
      </span>
      <select
        className="border-input bg-background ring-offset-background focus-visible:ring-ring w-full rounded-md border px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
        value={selectedId ?? ""}
        onChange={(event) => onChange(event.target.value)}
      >
        {versions.map((item) => {
          const { appVersion } = item;
          const short = shortSha(appVersion.sourceIdentity.commitSha);
          const isActive = appVersion.id === activeAppVersionId;
          return (
            <option key={appVersion.id} value={appVersion.id}>
              {appVersion.sourceIdentity.deployBranch}@{short}
              {isActive ? " (production)" : ""} — {formatTimestamp(appVersion.createdAt)}
            </option>
          );
        })}
      </select>
    </label>
  );
}

function SingleVersionPanel({
  item,
  isActive,
}: {
  item: AppVersionListItem;
  isActive: boolean;
}) {
  const { appVersion } = item;
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground text-sm">
        Only one promoted version exists. Promote another build to compare
        deploy-to-deploy source changes.
      </p>
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-mono text-xs">
          {appVersion.sourceIdentity.deployBranch}@
          {shortSha(appVersion.sourceIdentity.commitSha)}
        </span>
        {isActive ? <Badge variant="secondary">production</Badge> : null}
        <span className="text-muted-foreground text-xs">
          {formatTimestamp(appVersion.createdAt)}
        </span>
      </p>
    </div>
  );
}

function ContentDiffPanel({
  content,
  selectedPath,
  onSelectPath,
  selectedFile,
  loading,
}: {
  content: DiffAppSourceResponse;
  selectedPath: string | undefined;
  onSelectPath: (path: string) => void;
  selectedFile: SourceDiffFile | undefined;
  loading: boolean;
}) {
  if (content.filesChanged === 0) {
    return (
      <p className="text-muted-foreground text-sm">
        No source file changes between these commits.
      </p>
    );
  }

  const truncated = content.filesChanged > content.files.length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">
          {content.filesChanged} file{content.filesChanged !== 1 ? "s" : ""} changed
        </p>
        {loading ? (
          <span className="text-muted-foreground text-xs">Updating…</span>
        ) : null}
        {truncated ? (
          <span className="text-muted-foreground text-xs">
            showing first {content.files.length}
          </span>
        ) : null}
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
        <ul className="max-h-80 space-y-0.5 overflow-auto rounded-md border p-2">
          {content.files.map((file) => {
            const active = file.path === selectedPath;
            return (
              <li key={file.path}>
                <button
                  type="button"
                  onClick={() => onSelectPath(file.path)}
                  className={
                    active
                      ? "bg-muted w-full rounded px-2 py-1.5 text-left font-mono text-xs"
                      : "hover:bg-muted/60 w-full rounded px-2 py-1.5 text-left font-mono text-xs"
                  }
                >
                  <span className="text-muted-foreground mr-2">
                    {statusGlyph(file.status)}
                  </span>
                  {file.path}
                </button>
              </li>
            );
          })}
        </ul>

        <div className="min-w-0">
          {selectedFile ? (
            <SourceFileDiff file={selectedFile} />
          ) : (
            <p className="text-muted-foreground text-sm">Select a file to view its diff.</p>
          )}
        </div>
      </div>
    </div>
  );
}

function statusGlyph(status: SourceDiffFile["status"]): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "modified":
    default:
      return "M";
  }
}

function shortSha(commitSha: string): string {
  return commitSha.slice(0, 7);
}
