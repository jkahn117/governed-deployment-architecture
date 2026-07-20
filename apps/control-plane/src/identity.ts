/**
 * Caller identity boundary for the control-plane prototype.
 *
 * Every governed operation keys off a trustworthy tenant/actor. This module is
 * the single seam where that trust decision is made: callers never assert their
 * own identity in the request body. Instead we resolve identity from the
 * Cloudflare Access token that fronts the Worker.
 *
 * Two explicit modes exist so the prototype runs both deployed and locally:
 *  - Access mode (production): when `TEAM_DOMAIN` and `POLICY_AUD` are set, we
 *    verify the `Cf-Access-Jwt-Assertion` JWT against the team's public keys and
 *    derive identity from its claims.
 *  - Dev mode (local/test/smoke): when `ENABLE_DEV_IDENTITY` is `"true"`, identity
 *    comes from explicit `x-gda-*` headers, defaulting to a fixed prototype identity.
 *
 * Prototype assumption: there is a 1:1 relationship between a human user and a
 * tenant, so the verified user subject deterministically yields both ids.
 */
import { createRemoteJWKSet, jwtVerify } from "jose";
import { isRecord } from "./util/records.js";

// Resolved, trustworthy caller. `actorId` is always present so services can
// attribute policy decisions and deployments without reading the request body.
export type CallerContext = {
  tenantId: string;
  actorId: string;
  email?: string | undefined;
};

// Result of resolution so the auth middleware can map failures to HTTP status.
export type CallerResolution =
  | { ok: true; caller: CallerContext }
  | { ok: false; status: 401 | 403 | 503; message: string };

// Header names involved in identity. The Access header is injected by Cloudflare
// Access; the `x-gda-*` headers are the dev-mode override.
const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";
const DEV_TENANT_HEADER = "x-gda-tenant-id";
const DEV_ACTOR_HEADER = "x-gda-actor-id";
const DEV_EMAIL_HEADER = "x-gda-actor-email";

// Fixed identity used in dev mode when no override headers are supplied.
const DEFAULT_DEV_TENANT_ID = "tenant-prototype";
const DEFAULT_DEV_ACTOR_ID = "actor-prototype";

// Access configuration that, when present, switches on real token verification.
type AccessAuthConfig = {
  teamDomain: string;
  policyAud: string;
};

// JWKS sets are cached per team domain so we do not refetch keys on every call.
const jwksByTeamDomain = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Resolve the caller for a request. This is the only place identity is trusted.
 * Access mode verifies a signed token; dev mode falls back to headers.
 */
export async function resolveCallerContext(input: {
  request: Request;
  env: unknown;
}): Promise<CallerResolution> {
  const accessConfig = readAccessConfig(input.env);

  if (accessConfig !== undefined) {
    return resolveFromAccessToken(input.request, accessConfig);
  }

  if (hasIncompleteAccessConfig(input.env)) {
    return { ok: false, status: 503, message: "Cloudflare Access configuration is incomplete" };
  }

  // SHIM(identity-dev): trust development headers only when local/test tooling
  // opts in explicitly. Deployed Workers otherwise fail closed.
  if (isDevIdentityEnabled(input.env)) {
    return resolveDevCaller(input.request);
  }

  return { ok: false, status: 503, message: "control-plane identity is not configured" };
}

// Reads Access config from the Worker env; returns undefined to select dev mode.
function readAccessConfig(env: unknown): AccessAuthConfig | undefined {
  if (!isRecord(env)) {
    return undefined;
  }

  const teamDomain = env["TEAM_DOMAIN"];
  const policyAud = env["POLICY_AUD"];

  if (typeof teamDomain !== "string" || teamDomain.length === 0) {
    return undefined;
  }

  if (typeof policyAud !== "string" || policyAud.length === 0) {
    return undefined;
  }

  return { teamDomain, policyAud };
}

// Detects one-sided Access configuration so it cannot silently fall through to
// development identity even when local mode was enabled separately.
function hasIncompleteAccessConfig(env: unknown): boolean {
  if (!isRecord(env)) {
    return false;
  }

  const hasTeamDomain = typeof env["TEAM_DOMAIN"] === "string" && env["TEAM_DOMAIN"].length > 0;
  const hasPolicyAud = typeof env["POLICY_AUD"] === "string" && env["POLICY_AUD"].length > 0;

  return hasTeamDomain !== hasPolicyAud;
}

function isDevIdentityEnabled(env: unknown): boolean {
  return isRecord(env) && env["ENABLE_DEV_IDENTITY"] === "true";
}

// Verifies the Cloudflare Access JWT and derives the 1:1 caller identity.
async function resolveFromAccessToken(
  request: Request,
  config: AccessAuthConfig,
): Promise<CallerResolution> {
  const token = request.headers.get(ACCESS_JWT_HEADER);

  if (token === null || token.length === 0) {
    return { ok: false, status: 401, message: "missing Cloudflare Access token" };
  }

  try {
    const { payload } = await jwtVerify(token, getJwks(config.teamDomain), {
      issuer: config.teamDomain,
      audience: config.policyAud,
    });

    const subject = typeof payload.sub === "string" ? payload.sub : undefined;

    if (subject === undefined || subject.length === 0) {
      return { ok: false, status: 403, message: "Access token is missing a subject" };
    }

    const email = typeof payload["email"] === "string" ? payload["email"] : undefined;

    return { ok: true, caller: deriveCallerFromSubject(subject, email) };
  } catch {
    return { ok: false, status: 403, message: "invalid Cloudflare Access token" };
  }
}

// Lazily builds and caches a remote JWKS set for the Access team domain.
function getJwks(teamDomain: string): ReturnType<typeof createRemoteJWKSet> {
  const existing = jwksByTeamDomain.get(teamDomain);

  if (existing !== undefined) {
    return existing;
  }

  const jwks = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
  jwksByTeamDomain.set(teamDomain, jwks);
  return jwks;
}

// Prototype 1:1 mapping: a verified user subject is its own tenant and actor.
function deriveCallerFromSubject(subject: string, email: string | undefined): CallerContext {
  return {
    tenantId: `tenant_${subject}`,
    actorId: `actor_${subject}`,
    email,
  };
}

// Dev-mode identity: explicit headers override a fixed prototype identity.
function resolveDevCaller(request: Request): CallerResolution {
  const tenantId = request.headers.get(DEV_TENANT_HEADER) ?? DEFAULT_DEV_TENANT_ID;
  const actorId = request.headers.get(DEV_ACTOR_HEADER) ?? DEFAULT_DEV_ACTOR_ID;
  const email = request.headers.get(DEV_EMAIL_HEADER) ?? undefined;

  return { ok: true, caller: { tenantId, actorId, email } };
}

/**
 * Copies the identity-bearing headers off an inbound request so an internal
 * sub-request (for example, the MCP adapter calling the HTTP API) can re-present
 * the same trust material instead of re-asserting identity itself.
 */
export function extractForwardableAuthHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};

  for (const name of [
    ACCESS_JWT_HEADER,
    DEV_TENANT_HEADER,
    DEV_ACTOR_HEADER,
    DEV_EMAIL_HEADER,
  ]) {
    const value = request.headers.get(name);

    if (value !== null) {
      headers[name] = value;
    }
  }

  return headers;
}
