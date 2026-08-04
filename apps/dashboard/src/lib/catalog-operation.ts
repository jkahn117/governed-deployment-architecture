import {
  type OperationId,
  type OperationRequest,
  type OperationResponse,
  operationCatalog,
} from "@gda/operations";

// Discriminated result keeps control-plane failures renderable in dashboard views.
export type CatalogOperationResult<Id extends OperationId> =
  | { ok: true; status: number; data: OperationResponse<Id> }
  | { ok: false; status: number; error: string };

type OperationTransport = (body: unknown) => Promise<Response>;

// Invokes one dashboard operation through its catalog declaration so browser-
// supplied action inputs and successful control-plane outputs are both checked.
export async function invokeCatalogOperation<Id extends OperationId>(
  operationId: Id,
  body: OperationRequest<Id>,
  transport: OperationTransport,
): Promise<CatalogOperationResult<Id>> {
  const entry = operationCatalog[operationId];
  const requestResult = entry.requestSchema.safeParse(body);

  if (!requestResult.success) {
    return { ok: false, status: 400, error: "request body failed validation" };
  }

  const response = await transport(requestResult.data);
  const rawBody = await response.text();
  const parsedBody = parseControlPlaneBody(rawBody);

  if (!response.ok) {
    const error = readControlPlaneError(parsedBody) ?? `control plane returned ${response.status}`;
    return { ok: false, status: response.status, error };
  }

  const responseResult = entry.responseSchema.safeParse(parsedBody);
  if (!responseResult.success) {
    return { ok: false, status: 502, error: "control plane response failed validation" };
  }

  // The generic id and catalog lookup are correlated at runtime; Zod supplies
  // the checked operation-specific response represented by this result type.
  return {
    ok: true,
    status: response.status,
    data: responseResult.data as OperationResponse<Id>,
  };
}

function parseControlPlaneBody(rawBody: string): unknown {
  if (rawBody.length === 0) {
    return undefined;
  }

  try {
    return JSON.parse(rawBody);
  } catch {
    // Older bound Workers can return plain text for unknown operations. Keep it
    // renderable as an adapter error rather than throwing during server render.
    return { error: { message: rawBody } };
  }
}

function readControlPlaneError(parsedBody: unknown): string | undefined {
  if (typeof parsedBody !== "object" || parsedBody === null || !("error" in parsedBody)) {
    return undefined;
  }

  const error = (parsedBody as { error: unknown }).error;

  if (typeof error === "string") {
    return error;
  }

  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message: unknown }).message;
    return typeof message === "string" ? message : undefined;
  }

  return undefined;
}
