import { AsyncLocalStorage } from "node:async_hooks";

import { headers } from "next/headers";

// Best-effort read cache backed by the Workers Cache API (`caches.open`). A
// cache-probe route confirmed the Cache API is functional behind Cloudflare
// Access on this deployment, so it is a viable per-colo accelerator for the
// dashboard's control-plane and metrics reads. Every operation falls through
// to the real read on a cache miss or any cache error, so the cache only ever
// accelerates — it never blocks, serves stale data past TTL, or masks a real
// failure as a cache hit. The cache is per-datacenter: a hit is colo-local and
// a miss in another colo simply re-reads.
//
// Read-through with async populate: on a miss the real read is returned
// immediately and the cache write is deferred via ctx.waitUntil (sourced from
// the per-request AsyncLocalStorage store set by the worker entry), so a cold
// read never pays the populate latency on the response path.

// Named cache (caches.open) rather than caches.default: the DOM lib's
// CacheStorage type (pulled in by Next.js) lacks the `default` property, while
// a named cache typechecks against either declaration. Both go through the
// same cache_api subrequest path, so behavior is identical.
const CACHE = await caches.open("gda-dashboard-reads");

// Cache-control max-age for cached responses, in seconds. Short enough that
// governance data stays fresh for a prototype, long enough to cut repeated
// reads within a rapid navigation burst. Per-read overrides can pass a smaller
// value when freshness matters more (e.g. build status).
const DEFAULT_TTL_SECONDS = 30;

// Per-request store propagated via AsyncLocalStorage from the worker entry
// (runWithRequestStore) to server components rendered during handler.fetch.
// Workers natively supports AsyncLocalStorage under nodejs_compat, and ALS
// propagates across awaits, so each request's store is isolated even when one
// isolate handles concurrent requests — unlike a module-level slot. Carries:
//   - ctx: the request's ExecutionContext, so a miss can ctx.waitUntil the
//     cache populate (read-through, non-blocking) without threading ctx
//     through every server component.
//   - cacheHit: a per-request flag set on any cache hit, read by the worker
//     entry to stamp `cache: "HIT" | "MISS"` on the canonical wide event.
interface RequestStore {
  ctx: ExecutionContext;
  cacheHit: boolean;
}
const requestStore = new AsyncLocalStorage<RequestStore>();

// Wrap the request handling so server components can reach the store. Called
// once at the worker entry fetch boundary.
export function runWithRequestStore<T>(
  ctx: ExecutionContext,
  handle: () => Promise<T>,
): Promise<T> {
  return requestStore.run({ ctx, cacheHit: false }, handle);
}

// Decodes the Cloudflare Access JWT subject to derive the tenant id, mirroring
// the control plane's deriveCallerFromSubject (identity.ts). The Access proxy
// verifies the token before it reaches the dashboard, so decoding (not
// verifying) is sufficient for a cache key: the control plane re-verifies on
// every read, so a forged cache key can only mis-namespace cache entries, never
// grant access to another tenant's data. Returns undefined when the token is
// absent or malformed, which skips caching (no cross-tenant leakage). Exported
// so the worker entry can stamp tenantId/actorId on the wide event without
// duplicating the decode logic.
export function decodeAccessJwtSubject(token: string): string | undefined {
  // header.payload.signature
  const [, payloadSegment] = token.split(".");
  if (payloadSegment === undefined) {
    return undefined;
  }
  try {
    // base64url → base64 → JSON.
    const b64 = payloadSegment.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(b64)) as { sub?: unknown };
    return typeof payload.sub === "string" && payload.sub.length > 0 ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}

// Reads the caller's tenant id from the inbound request, mirroring the control
// plane's identity resolution so the cache key matches the real tenant scope.
// In dev mode the `x-gda-tenant-id` header is the explicit override (matches the
// control-plane dev identity). In Access mode the tenant is derived from the
// verified `cf-access-jwt-assertion` JWT as `tenant_${sub}`, exactly as the
// control plane's deriveCallerFromSubject does. Returns undefined when neither
// is available, which signals the caller to skip caching entirely (no
// cross-tenant leakage).
async function getTenantId(): Promise<string | undefined> {
  const incoming = await headers();
  const devTenantId = incoming.get("x-gda-tenant-id");
  if (devTenantId !== null) {
    return devTenantId;
  }
  const token = incoming.get("cf-access-jwt-assertion");
  if (token !== null) {
    const subject = decodeAccessJwtSubject(token);
    if (subject !== undefined) {
      return `tenant_${subject}`;
    }
  }
  return undefined;
}

// Builds a tenant-scoped synthetic cache key. Returns undefined when the
// tenant id is unavailable, signaling the caller to skip caching entirely (no
// cross-tenant leakage). Segments are path-encoded; the host is arbitrary —
// the cache_api subrequest is forced to the dashboard's own zone, so only the
// path identifies the entry.
export async function tenantScopedKey(...segments: string[]): Promise<Request | undefined> {
  const tenantId = await getTenantId();
  if (tenantId === undefined) {
    return undefined;
  }
  const path = [tenantId, ...segments].map(encodeURIComponent).join("/");
  return new Request(`https://gda-dashboard.local/${path}`, { method: "GET" });
}

// Marks a cache hit on the current request's store. Idempotent — once true,
// stays true for the request so the aggregate is "HIT if any read hit." A
// no-op when invoked outside a request (no store).
function markCacheHit(): void {
  const store = requestStore.getStore();
  if (store !== undefined) {
    store.cacheHit = true;
  }
}

// Reads the per-request cache status for the wide event. Called by the worker
// entry at finalize. Returns "MISS" when invoked outside a request.
export function consumeRequestCacheStatus(): "HIT" | "MISS" {
  const store = requestStore.getStore();
  const hit = store?.cacheHit === true;
  return hit ? "HIT" : "MISS";
}

// Wraps a read with a best-effort, read-through cache. On a hit, returns the
// cached result without calling `read`. On a miss or any cache error, calls
// `read` and best-effort stores the result for `ttlSeconds`. A `undefined` key
// skips caching (caller still gets the real read). `shouldCache` defaults to
// "cache everything"; pass a predicate to skip caching of error results so a
// transient failure never poisons the cache.
//
// The populate is deferred via ctx.waitUntil (from the request store) so a
// miss returns the real result immediately and the cache write lands after
// the response. When no request context is available (e.g. invoked outside
// the worker fetch path) the put is awaited instead so it still completes.
export async function cachedRead<T>(
  key: Request | undefined,
  ttlSeconds: number,
  read: () => Promise<T>,
  shouldCache: (result: T) => boolean = () => true,
): Promise<T> {
  if (key !== undefined) {
    try {
      const hit = await CACHE.match(key);
      if (hit) {
        markCacheHit();
        return (await hit.json()) as T;
      }
    } catch {
      // Cache read failed — fall through to the real read.
    }
  }

  const result = await read();

  if (key !== undefined && shouldCache(result)) {
    const putPromise = CACHE.put(
      key,
      new Response(JSON.stringify(result), {
        headers: {
          "Cache-Control": `max-age=${ttlSeconds}`,
          "Content-Type": "application/json",
        },
      }),
    );
    const ctx = requestStore.getStore()?.ctx;
    if (ctx !== undefined) {
      // Read-through: defer the populate past the response so a miss never
      // blocks. waitUntil extends this request's lifetime to let it land.
      // Swallow rejections so a failed populate never surfaces as an
      // unhandled rejection — the next read simply falls through again.
      ctx.waitUntil(putPromise.catch(() => {}));
    } else {
      try {
        await putPromise;
      } catch {
        // Cache write failed — ignore; the next read falls through again.
      }
    }
  }

  return result;
}

export { DEFAULT_TTL_SECONDS };
