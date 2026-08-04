import type { ContentfulStatusCode } from "hono/utils/http-status";

/**
 * HTTP/JSON helpers shared by control-plane route modules.
 *
 * Services return a plain `JsonResult` so route handlers stay a thin
 * parse -> service -> respond shell, and request parsing/validation errors are
 * shaped consistently across every operation.
 */

// A status + JSON body pair that route handlers forward via context.json.
export type JsonResult = {
  status: ContentfulStatusCode;
  body: unknown;
};

export type JsonBodyParseResult =
  | { success: true; data: unknown }
  | { success: false };

// Distinguishes an omitted body from malformed JSON so empty operation requests
// remain valid while syntactically invalid requests fail at the HTTP seam.
export async function parseJsonBody(request: Request): Promise<JsonBodyParseResult> {
  const rawBody = await request.text();
  if (rawBody.trim().length === 0) {
    return { success: true, data: {} };
  }

  try {
    return { success: true, data: JSON.parse(rawBody) };
  } catch {
    return { success: false };
  }
}

// Formats Zod validation failures into a stable JSON error envelope for callers.
export function validationError(issues: Array<{ path: PropertyKey[]; message: string }>): {
  error: { message: string; issues: Array<{ path: string; message: string }> };
} {
  return {
    error: {
      message: "request body failed validation",
      issues: issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    },
  };
}

// Builds the `{ error: { message, ...extra } }` body shared by every error
// response so the envelope's body shape is defined in exactly one place. Used by
// the JsonResult helpers below and by framework-level responders
// (`context.json` / `Response.json`) that supply their own status code.
export function errorBody(
  message: string,
  extra?: Record<string, unknown>,
): { error: { message: string } & Record<string, unknown> } {
  return { error: { message, ...extra } };
}

// Builds a `{ status, body: { error: { message, ...extra } } }` envelope so every
// service returns error responses in one shape; `extra` carries decision-specific
// fields (e.g. `policyDecision`) without each call site re-spelling the envelope.
function errorResult(
  status: ContentfulStatusCode,
  message: string,
  extra?: Record<string, unknown>,
): JsonResult {
  return { status, body: errorBody(message, extra) };
}

// 400 Bad Request — the request was understood but rejected downstream (e.g. a
// D1 query failed on SQL/permission/quota and the reason is surfaced to callers).
export function badRequest(message: string, extra?: Record<string, unknown>): JsonResult {
  return errorResult(400, message, extra);
}

// 403 Forbidden — policy denials and other authorization refusals.
export function forbidden(message: string, extra?: Record<string, unknown>): JsonResult {
  return errorResult(403, message, extra);
}

// 404 Not Found — missing resource, or a tenant-ownership mismatch hidden as absence.
export function notFound(message: string, extra?: Record<string, unknown>): JsonResult {
  return errorResult(404, message, extra);
}

// 409 Conflict — request rejected because current resource state disallows it.
export function conflict(message: string, extra?: Record<string, unknown>): JsonResult {
  return errorResult(409, message, extra);
}

// 500 Internal Server Error — an invariant the prototype expected to hold was violated.
export function serverError(message: string, extra?: Record<string, unknown>): JsonResult {
  return errorResult(500, message, extra);
}

// 502 Bad Gateway — an upstream dependency (WAE, credential mint) failed or was unreadable.
export function badGateway(message: string, extra?: Record<string, unknown>): JsonResult {
  return errorResult(502, message, extra);
}

// 503 Service Unavailable — a required binding is absent or a store read failed transiently.
export function serviceUnavailable(message: string, extra?: Record<string, unknown>): JsonResult {
  return errorResult(503, message, extra);
}
