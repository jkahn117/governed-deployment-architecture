import type { BuildAttempt, BuildSession, Deployment } from "@gda/contracts";

import { Badge } from "@/components/ui/badge";

// Maps the control-plane status enums onto shadcn badge variants so build,
// deploy, and session states read consistently across the dashboard. shadcn has
// failures use `destructive`; terminal-good states use the shared emerald
// `success` variant so they match completed timeline events.
type BadgeVariant = "default" | "secondary" | "destructive" | "outline" | "success";

const BUILD_ATTEMPT_VARIANTS: Record<BuildAttempt["status"], BadgeVariant> = {
  queued: "secondary",
  running: "default",
  succeeded: "success",
  failed: "destructive",
  canceled: "outline",
};

const DEPLOYMENT_VARIANTS: Record<Deployment["status"], BadgeVariant> = {
  pending: "secondary",
  active: "default",
  failed: "destructive",
  "rolled-back": "outline",
};

const BUILD_SESSION_VARIANTS: Record<BuildSession["status"], BadgeVariant> = {
  pending: "secondary",
  open: "default",
  closed: "outline",
  expired: "outline",
};

export function BuildAttemptStatusBadge({
  status,
}: {
  status: BuildAttempt["status"];
}) {
  return <Badge variant={BUILD_ATTEMPT_VARIANTS[status]}>{status}</Badge>;
}

export function DeploymentStatusBadge({
  status,
}: {
  status: Deployment["status"];
}) {
  return <Badge variant={DEPLOYMENT_VARIANTS[status]}>{status}</Badge>;
}

export function BuildSessionStatusBadge({
  status,
}: {
  status: BuildSession["status"];
}) {
  return <Badge variant={BUILD_SESSION_VARIANTS[status]}>{status}</Badge>;
}
