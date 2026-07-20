import { isRecord } from "./records.js";

/**
 * Diagnostic metadata carried across async control-plane boundaries.
 * It is observability-only and must not participate in auth, tenancy, quota, or policy.
 */
export type OperationDiagnostics = {
  correlationId: string;
};

const correlationIdHeaderNames = ["x-request-id", "x-correlation-id", "cf-ray"] as const;
const correlationIdPattern = /^[A-Za-z0-9._:-]{8,128}$/;

/** Derives a safe correlation id from inbound headers, falling back to a new UUID. */
export function createHttpDiagnostics(request: Request): OperationDiagnostics {
  for (const headerName of correlationIdHeaderNames) {
    const value = validateCorrelationId(request.headers.get(headerName));

    if (value !== undefined) {
      return { correlationId: value };
    }
  }

  return { correlationId: crypto.randomUUID() };
}

/** Creates diagnostics for queue/workflow consumers when no trusted HTTP boundary exists. */
export function createBoundaryDiagnostics(input?: {
  diagnostics?: { correlationId?: string | undefined } | undefined;
}): OperationDiagnostics {
  return {
    correlationId: validateCorrelationId(input?.diagnostics?.correlationId) ?? crypto.randomUUID(),
  };
}

/** Reads optional diagnostics from compatible payloads without making them durable-required. */
export function readDiagnostics(value: unknown): { correlationId?: string | undefined } | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const diagnostics = value["diagnostics"];

  if (!isRecord(diagnostics)) {
    return undefined;
  }

  const correlationId = validateCorrelationId(diagnostics["correlationId"]);

  return correlationId === undefined ? undefined : { correlationId };
}

/** Reads diagnostics from real Artifacts metadata when a future producer provides it. */
export function readDiagnosticsFromArtifactsMetadata(
  metadata: unknown,
): { correlationId?: string | undefined } | undefined {
  const diagnostics = readDiagnostics(metadata);

  if (diagnostics !== undefined) {
    return diagnostics;
  }

  if (!isRecord(metadata)) {
    return undefined;
  }

  const correlationId = validateCorrelationId(metadata["correlationId"]);

  return correlationId === undefined ? undefined : { correlationId };
}

function validateCorrelationId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();

  return correlationIdPattern.test(trimmed) ? trimmed : undefined;
}
