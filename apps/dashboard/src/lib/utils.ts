import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

// Standard shadcn class merge helper: composes conditional class lists and
// resolves conflicting Tailwind utilities (last-wins).
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

// Parses a prototype timestamp, treating values that carry no timezone
// designator as UTC. Server records are UTC, but some arrive without a trailing
// `Z` (or as a space-separated SQLite datetime); `new Date` would otherwise read
// those in the viewer's local zone, which is why build timestamps could render
// hours off from one another. Normalizing here keeps every dashboard time in one
// zone.
function parseTimestampAsUtc(timestamp: string): Date {
  // Accept the SQLite "YYYY-MM-DD HH:MM:SS" form by aligning it to ISO.
  const normalized = timestamp.trim().replace(" ", "T");
  // A trailing `Z` or numeric offset (e.g. +00:00) means the zone is explicit.
  const hasTimeZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(normalized);
  // Only force UTC on datetime strings; bare dates already parse as UTC midnight.
  if (!hasTimeZone && normalized.includes("T")) {
    return new Date(`${normalized}Z`);
  }
  return new Date(normalized);
}

// Formats prototype ISO timestamps into readable local dashboard times.
export function formatTimestamp(timestamp: string | undefined): string {
  if (timestamp === undefined) {
    return "Not recorded";
  }

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(parseTimestampAsUtc(timestamp));
}

// Shows elapsed time between lifecycle timestamps without implying precision the
// prototype does not record.
export function formatDuration(
  startedAt: string | undefined,
  finishedAt: string | undefined,
): string {
  if (startedAt === undefined || finishedAt === undefined) {
    return "In progress";
  }

  const durationMs = Math.max(
    0,
    parseTimestampAsUtc(finishedAt).getTime() - parseTimestampAsUtc(startedAt).getTime(),
  );

  if (durationMs < 1000) {
    return "under 1s";
  }

  const totalSeconds = Math.round(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  if (minutes === 0) {
    return `${seconds}s`;
  }

  return `${minutes}m ${seconds}s`;
}

// Shortens Git SHAs while keeping the full value available elsewhere in the UI.
export function shortCommitSha(commitSha: string): string {
  return commitSha.slice(0, 8);
}
