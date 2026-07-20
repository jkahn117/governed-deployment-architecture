"use client";

import { useEffect, useState } from "react";
import { Check, Copy, GitBranch, Plug } from "lucide-react";
import type { SourceRepository } from "@gda/contracts";

import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

// Source repository section (read-only, "bonus" view). Shows the Artifacts
// coordinates the control plane records for the app once source preparation has
// run. Credentials are never surfaced here — only the public-ish coordinates.
//
// The git remote URL is long and rarely needs to be read in full, so it is hidden
// behind a copy-to-clipboard button plus a "How to connect" dialog with the push
// workflow. Client component so the copy action and dialog are interactive.
export function RepoSection({
  sourceRepository,
  needsPreparation,
}: {
  sourceRepository: SourceRepository | undefined;
  needsPreparation: boolean;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-md bg-blue-500/10 text-blue-600 dark:text-blue-400">
            <GitBranch className="size-4" />
          </span>
          Source repository
        </CardTitle>
        <CardDescription>Artifacts coordinates</CardDescription>
        <CardAction>
          <Badge variant={sourceRepository ? "secondary" : "outline"}>
            {sourceRepository ? "ready for pushes" : "setup needed"}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {sourceRepository === undefined ? (
          <p className="text-muted-foreground">
            {needsPreparation
              ? "Source repository preparation is needed before the first deploy."
              : "No source repository recorded."}
          </p>
        ) : (
          <>
            <p className="text-muted-foreground">
              Pushes to the deploy branch are accepted by the control plane and
              trigger governed build attempts.
            </p>
            <Field label="Namespace">
              <code>{sourceRepository.artifactsNamespace}</code>
            </Field>
            <Field label="Repository">
              <code>{sourceRepository.repositoryName}</code>
            </Field>
            <Field label="Deploy branch">
              <code>{sourceRepository.deployBranch}</code>
            </Field>
            <Field label="Git remote">
              <GitRemoteActions sourceRepository={sourceRepository} />
            </Field>
          </>
        )}
      </CardContent>
    </Card>
  );
}

// Compact actions for the git remote: copy the URL, or open the connect guide.
// Keeps the long URL out of the layout while still making it usable.
function GitRemoteActions({
  sourceRepository,
}: {
  sourceRepository: SourceRepository;
}) {
  const [copied, setCopied] = useState(false);

  // Reset the "Copied" confirmation shortly after it is shown.
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timeoutId = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timeoutId);
  }, [copied]);

  async function onCopy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(sourceRepository.gitRemoteUrl);
      setCopied(true);
    } catch {
      // Clipboard can be blocked (insecure context / permissions). Leave the
      // confirmation off; the connect guide still shows the full URL to copy.
      setCopied(false);
    }
  }

  return (
    <div className="inline-flex items-center gap-2">
      <Button variant="outline" size="sm" onClick={onCopy}>
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        {copied ? "Copied" : "Copy URL"}
      </Button>
      <ConnectGuideDialog sourceRepository={sourceRepository} />
    </div>
  );
}

// "How to connect" guide built on the shadcn Dialog. Explains how to connect a
// local git repo to the prepared Artifacts remote and trigger a governed build:
// pushes to the deploy branch are accepted by the control plane and open a build
// attempt.
function ConnectGuideDialog({
  sourceRepository,
}: {
  sourceRepository: SourceRepository;
}) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm">
          <Plug className="size-3" />
          How to connect
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Connect your repository</DialogTitle>
          <DialogDescription>
            Push to the deploy branch to start a governed build.
          </DialogDescription>
        </DialogHeader>

        <ol className="min-w-0 space-y-3 text-sm">
          <Step index={1} label="Add the Artifacts remote" command>
            git remote add gda {sourceRepository.gitRemoteUrl}
          </Step>
          <Step index={2} label="Push the deploy branch" command>
            git push gda {sourceRepository.deployBranch}
          </Step>
          <Step index={3} label="Watch the build">
            The control plane accepts the push and opens a build attempt in the
            Build &amp; preview panel.
          </Step>
        </ol>
      </DialogContent>
    </Dialog>
  );
}

// A single numbered step. `command` renders the children as a copyable command
// block; otherwise they render as explanatory prose.
function Step({
  index,
  label,
  command = false,
  children,
}: {
  index: number;
  label: string;
  command?: boolean;
  children: React.ReactNode;
}) {
  return (
    <li className="space-y-1">
      <p className="font-medium">
        {index}. {label}
      </p>
      {command ? (
        <pre className="bg-muted rounded-md p-2 text-xs whitespace-pre-wrap break-all">
          <code>{children}</code>
        </pre>
      ) : (
        <p className="text-muted-foreground">{children}</p>
      )}
    </li>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right break-all">{children}</span>
    </div>
  );
}
