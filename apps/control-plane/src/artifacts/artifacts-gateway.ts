import { logger } from "../util/logger.js";
import { isRecord } from "../util/records.js";

// Scoped sub-logger for the Artifacts binding gateway.
const log = logger.withComponent("artifacts-gateway");

/** Repo handle returned by the generated Artifacts Workers binding. */
export type ArtifactsRepositoryHandle = Awaited<ReturnType<Artifacts["get"]>>;

/** Artifacts binding shape used when preparing repositories. */
export type ArtifactsCreateBinding = Pick<Artifacts, "create" | "get">;

/** Artifacts binding shape used when checking out existing repositories. */
export type ArtifactsGetBinding = Pick<Artifacts, "get">;

export type ArtifactsTokenScope = "read" | "write";

/**
 * Resolves ARTIFACTS for the prepare path, only when create() is available.
 *
 * The presence of create() distinguishes a real (or create-capable) Artifacts
 * binding from a checkout-only double, routing the latter to the local prepare
 * fallback. The handle is inspected with `isBindingPropertyBag` (not `isRecord`)
 * so a callable RPC stub is accepted rather than wrongly rejected as "not an
 * object" — the documented Artifacts repo-token false-negative.
 */
export function getArtifactsCreateBinding(env: unknown): ArtifactsCreateBinding | undefined {
  if (!isRecord(env)) {
    return undefined;
  }

  const artifacts = env["ARTIFACTS"];

  if (!isBindingPropertyBag(artifacts) || typeof artifacts["create"] !== "function") {
    return undefined;
  }

  return artifacts as unknown as ArtifactsCreateBinding;
}

/** Resolves ARTIFACTS for the checkout path, only when get() is available (see above). */
export function getArtifactsGetBinding(env: unknown): ArtifactsGetBinding | undefined {
  if (!isRecord(env)) {
    return undefined;
  }

  const artifacts = env["ARTIFACTS"];

  if (!isBindingPropertyBag(artifacts) || typeof artifacts["get"] !== "function") {
    return undefined;
  }

  return artifacts as unknown as ArtifactsGetBinding;
}

type BindingPropertyBag = Record<string, unknown>;

function isBindingPropertyBag(value: unknown): value is BindingPropertyBag {
  return typeof value === "function" || isRecord(value);
}

/** Reads repository metadata from info() when present, otherwise returns the handle. */
export async function readArtifactsRepositoryInfo(repositoryHandle: unknown): Promise<unknown> {
  if (!isBindingPropertyBag(repositoryHandle)) {
    return repositoryHandle;
  }

  const info = repositoryHandle["info"];

  if (typeof info === "function") {
    return (repositoryHandle as { info(): Promise<unknown> }).info();
  }

  return repositoryHandle;
}

/**
 * Mints a repository token via the typed Artifacts binding contract.
 *
 * The handle returned by `Artifacts.get()` is a callable RPC stub, so its
 * `typeof` is "function", not "object". We must NOT gate it with `isRecord`
 * (which excludes functions) — doing so produced a false-negative that surfaced
 * as "did not provide a repo token" even though the stub fully supports
 * `createToken`. We access the method on any non-null object/function handle and
 * call it directly as a member expression (preserving the stub's `this`); a
 * genuinely absent method logs the handle shape and throws a precise error.
 * See commit 77ee9af and the binding rule in the root AGENTS.md (do not
 * duck-type bindings; trust the typed contract).
 */
export async function createArtifactsRepositoryToken(input: {
  repositoryHandle: unknown;
  scope: ArtifactsTokenScope;
  ttlSeconds: number;
  missingTokenMessage: string;
}): Promise<unknown> {
  const handle = input.repositoryHandle;
  const isAccessibleHandle =
    handle !== null && (typeof handle === "object" || typeof handle === "function");
  const createToken = isAccessibleHandle
    ? (handle as { createToken?: unknown })["createToken"]
    : undefined;

  if (typeof createToken !== "function") {
    log.error(
      `Artifacts repo handle could not mint a ${input.scope} token: ` +
        JSON.stringify(describeArtifactsBindingValue(handle)),
    );

    throw new Error(input.missingTokenMessage);
  }

  return (handle as ArtifactsRepositoryHandle).createToken(input.scope, input.ttlSeconds);
}

/**
 * Describes the runtime shape of an Artifacts binding value for diagnostics.
 *
 * Surfaces constructor name, own + prototype member names, and method-presence
 * flags so logs can reveal whether a handle is a real ArtifactsRepo RPC stub
 * (methods on the prototype) or a degraded/placeholder value. Used when a
 * binding handle does not behave as the generated types promise.
 */
export function describeArtifactsBindingValue(value: unknown): Record<string, unknown> {
  if (!isBindingPropertyBag(value)) {
    return { type: typeof value };
  }

  return {
    type: typeof value,
    constructorName: value.constructor?.name,
    keys: Object.keys(value).sort(),
    ownPropertyNames: Object.getOwnPropertyNames(value).sort(),
    prototypePropertyNames: Object.getPrototypeOf(value) === null
      ? []
      : Object.getOwnPropertyNames(Object.getPrototypeOf(value)).sort(),
    hasRepoProperty: value["repo"] !== undefined,
    hasForkMethod: typeof value["fork"] === "function",
    hasCreateTokenMethod: typeof value["createToken"] === "function",
    hasInfoMethod: typeof value["info"] === "function",
    hasLogMethod: typeof value["log"] === "function",
    name: readStringProperty(value, "name"),
  };
}

/** Reads token values embedded on create/fork results. */
export function readArtifactsTokenCandidate(value: unknown): unknown | undefined {
  if (!isBindingPropertyBag(value)) {
    return undefined;
  }

  return value["token"] ?? value["repoToken"] ?? value["credential"];
}

/** Parses plaintext token from a string or known token response properties. */
export function readArtifactsToken(value: unknown, missingTokenMessage: string): string {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }

  if (!isBindingPropertyBag(value)) {
    throw new Error(missingTokenMessage);
  }

  const token = readStringProperty(value, "token")
    ?? readStringProperty(value, "value")
    ?? readStringProperty(value, "plaintext")
    ?? readStringProperty(value, "password");

  if (token === undefined) {
    throw new Error(missingTokenMessage);
  }

  return token;
}

/** Reads token expiry from known response properties, defaulting to now + ttl. */
export function readArtifactsTokenExpiresAt(value: unknown, ttlSeconds: number): string {
  if (isBindingPropertyBag(value)) {
    const expiresAt = readStringProperty(value, "expiresAt")
      ?? readStringProperty(value, "expires_at")
      ?? readStringProperty(value, "expiration");

    if (expiresAt !== undefined) {
      return expiresAt;
    }
  }

  return new Date(Date.now() + ttlSeconds * 1000).toISOString();
}

/** Reads a non-empty string property from loose Artifacts responses. */
export function readStringProperty(value: unknown, propertyName: string): string | undefined {
  if (!isBindingPropertyBag(value)) {
    return undefined;
  }

  const propertyValue = value[propertyName];

  return typeof propertyValue === "string" && propertyValue.length > 0
    ? propertyValue
    : undefined;
}
