"use client";

import { Archive, RotateCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { archiveAppAction } from "@/lib/actions";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

type ArchiveAppControlProps = {
  appId: string;
  appName: string;
  mode: "confirm" | "retry";
};

// Invokes the human-only archive operation from an explicit irreversible
// confirmation, or retries the same operation after failed cleanup.
export function ArchiveAppControl({
  appId,
  appName,
  mode,
}: ArchiveAppControlProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(false);

  function submitArchive(): void {
    setError(undefined);
    startTransition(async () => {
      const result = await archiveAppAction(appId);

      if (!result.ok) {
        setError(result.error);
        return;
      }

      if (mode === "confirm") {
        router.replace("/");
      } else {
        router.refresh();
      }
    });
  }

  if (mode === "retry") {
    return (
      <div className="flex flex-col items-end gap-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isPending}
          onClick={submitArchive}
        >
          <RotateCcw />
          {isPending ? "Retrying..." : "Retry cleanup"}
        </Button>
        {error ? <p className="text-destructive text-xs">{error}</p> : null}
      </div>
    );
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="destructive" size="sm">
          <Archive />
          Archive app
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Archive {appName}?</DialogTitle>
          <DialogDescription>
            This is irreversible. The app will stop serving immediately, future
            builds will be rejected, and its Cloudflare resources will be removed.
          </DialogDescription>
        </DialogHeader>
        {error ? <p className="text-destructive text-sm">{error}</p> : null}
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={isPending}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="destructive"
            disabled={isPending}
            onClick={submitArchive}
          >
            {isPending ? "Archiving..." : "Archive permanently"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
