import type { CapabilityGrant, CapabilityKind } from "@gda/contracts";

import { Badge } from "@/components/ui/badge";

type CapabilityStatus = CapabilityGrant["status"] | "pending";

const CAPABILITY_LABELS: Record<CapabilityKind, string> = {
  d1: "Database",
  ai: "AI",
};

const STATUS_VARIANTS: Record<
  CapabilityStatus,
  "outline" | "secondary" | "success" | "destructive"
> = {
  enabled: "outline",
  paused: "destructive",
  pending: "secondary",
};

// Compact read-only capability labels for the app header. Site hosting is always
// present; runtime capability grant state only affects badge styling and title.
export function CapabilityBadges({
  declaredCapabilities,
  capabilityGrants,
}: {
  declaredCapabilities: CapabilityKind[];
  capabilityGrants: CapabilityGrant[];
}) {
  const runtimeCapabilities = declaredCapabilities.map((capability) => {
    const grant = capabilityGrants.find(
      (candidateGrant) => candidateGrant.capability === capability,
    );
    const status: CapabilityStatus = grant?.status ?? "pending";

    return {
      capability,
      status,
    };
  });

  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="App capabilities">
      <Badge variant="outline" title="Served through the platform app router">
        Site Hosting
      </Badge>
      {runtimeCapabilities.map(({ capability, status }) => (
        <Badge
          key={capability}
          variant={STATUS_VARIANTS[status]}
          title={`${CAPABILITY_LABELS[capability]} capability is ${status}`}
        >
          {CAPABILITY_LABELS[capability]}
        </Badge>
      ))}
    </div>
  );
}
