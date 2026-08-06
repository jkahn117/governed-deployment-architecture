# App-router route resolution caching

## Status

Accepted. Implemented: `AppDirectoryEntrypoint` has a `fetch` handler with `Cache-Control` and `Cache-Tag` headers, per-entrypoint cache config in `wrangler.jsonc`, app-router calls `.fetch()` instead of `.resolveAppRoute()`, and promotion path calls `ctx.cache.purge` via the `AppDirectoryEntrypoint` self-binding.

## Context

Every request to a tenant app (`<slug>.apps.example.com`) passes through the
`app-router` Worker before any user code executes. The hot path is:

```
Browser
  → app-router Worker
      → service binding RPC → control-plane Worker (AppDirectoryEntrypoint)
          → ControlPlaneStoreObject DO stub (SQLite read: getAppBySlug)
      ← { scriptName }
  → UserWorkers.get(scriptName).fetch(request)   [WFP dispatch]
      → User Worker (serves HTML / assets from its own bundle)
```

The RPC hop into the control-plane Worker and the subsequent DO read happen on
**every inbound request**, including every asset fetch. The mapping resolved —
`slug → WFP script name` — is stable for the entire lifetime of an app
version: it only changes when a new build is promoted and a new WFP script is
uploaded. Promotions are infrequent; asset requests are high-frequency.

The DO read is not a correctness gate on the request path; it is a directory
lookup. Serving a slightly stale script name is safe: an old script name still
serves the previous version correctly (it does not 404 or corrupt), and the
new script is uploaded before any invalidation occurs.

## Decision

Cache the `slug → scriptName` resolution using **Workers Cache** — the newer,
platform-managed cache system (`cache: { enabled: true }` in `wrangler.jsonc`)
— rather than the lower-level Cache API (`caches.default`).

Workers Cache is preferred because it provides tiered caching (lower tier near
the eyeball + upper tier aggregating the whole network), request collapsing on
concurrent cache misses, and `stale-while-revalidate` support — none of which
the Cache API provides.

### Constraint: Workers Cache only applies to `fetch()` invocations

Workers Cache does **not** apply to custom RPC methods. From the docs:

> Only `fetch()` invocations on a `WorkerEntrypoint` go through Workers
> Caching. Custom RPC methods like `ctx.exports.Backend.getUser(id)` bypass
> the cache and always run the callee, regardless of the entrypoint's
> `cache.enabled` setting.

The current `AppDirectoryEntrypoint.resolveAppRoute(slug)` is a custom RPC
method. It bypasses Workers Cache unconditionally. To use Workers Cache, the
entrypoint must expose a `fetch` handler and the caller must use `.fetch()`
instead of the named RPC method.

### 1. Refactor: `AppDirectoryEntrypoint` adds a `fetch` handler

Add a `fetch(request)` handler to `AppDirectoryEntrypoint` alongside the
existing `resolveAppRoute` RPC method. The handler extracts the slug from the
request path (`GET /route/<slug>`), calls the same underlying
`resolveAppRoute` service function, and returns a JSON response with
`Cache-Control` headers:

```
Cache-Control: public, max-age=3600, stale-while-revalidate=60
```

One-hour TTL with a 60-second stale-while-revalidate window. On a cache hit
during the revalidate window, the router gets an immediate response while the
cache refreshes in the background — zero added latency for the common case
even as the TTL expires.

The TTL is a fallback for purge failures only. The primary invalidation
mechanism is `ctx.cache.purge` on promotion (section 4), which invalidates
globally and immediately. A long TTL is therefore safe: it only matters if
the purge silently fails, in which case the old WFP script name is served
for up to one hour. The old script remains live (WFP does not delete scripts
on promotion), so users see the previous version rather than an error.
One hour is acceptable for the prototype; shorten if stricter promotion
visibility is required.

The existing `resolveAppRoute` RPC method is **not removed**. It is used by
the control-plane's own invalidation call and may be used elsewhere. Only the
app-router switches to `fetch()`.

### 2. `wrangler.jsonc` changes — both Workers

**Control-plane (`apps/control-plane/wrangler.jsonc`):**

Enable Workers Cache on the `AppDirectoryEntrypoint` named entrypoint only.
The default entrypoint (which handles all API, queue, and Workflow traffic)
must not be cached. Use per-entrypoint cache configuration:

```jsonc
"cache": { "enabled": true },
"exports": {
  "default": { "type": "worker", "cache": { "enabled": false } },
  "AppDirectoryEntrypoint": { "type": "worker", "cache": { "enabled": true } },
},
```

This is the "Cache Durable Object responses" pattern from the Workers Cache
docs: cache is enabled on the named entrypoint that wraps the DO, not on the
Worker as a whole.

**App-router (`apps/app-router/wrangler.jsonc`):**

No cache configuration needed on the app-router itself — it is the caller,
not the callee. Workers Cache is the **callee's** cache; the app-router
benefits automatically when it calls `AppDirectoryEntrypoint.fetch()`.

Add a comment explaining this:

```jsonc
// Route resolution caching (ADR-0006) is handled by Workers Cache on the
// AppDirectoryEntrypoint in gda-control-plane, not here. The app-router
// calls AppDirectoryEntrypoint.fetch() and receives cached responses
// automatically. No cache config is needed on the caller.
```

### 3. App-router call site

In `resolveRoute` (`app-router/src/index.ts`), replace:

```ts
const routeResolution = await appDirectory.resolveAppRoute(slug);
```

with:

```ts
const response = await appDirectory.fetch(
  new Request(`https://app-directory.internal/route/${encodeURIComponent(slug)}`),
);
```

Parse the JSON response body and validate with `appRouteResolutionResponseSchema`
as before. A non-200 response maps to `{ status: "not-found" }` or
`{ status: "unavailable" }` per the existing `RouteResolution` type.

The `AppDirectoryService` type in the app-router narrows from:

```ts
type AppDirectoryService = Service & {
  resolveAppRoute(slug: string): Promise<unknown>;
};
```

to:

```ts
type AppDirectoryService = Service;
```

— a plain `Service` with a `fetch` handler, no custom RPC surface needed on
the caller side.

### 4. Invalidation: `ctx.cache.purge` with `Cache-Tag`

Tag each cached response with the slug so invalidation is targeted:

```
Cache-Tag: app-route-<slug>
```

On successful deployment promotion (after the new WFP script upload completes),
the control-plane calls an internal `AppDirectoryEntrypoint` RPC method, and
that named entrypoint calls:

```ts
ctx.waitUntil(ctx.cache.purge({ tags: [`app-route-${app.slug}`] }));
```

The purge must execute in `AppDirectoryEntrypoint`, not in the default
control-plane entrypoint or the store Durable Object. Workers Cache purges are
scoped to the Worker entrypoint that calls `purge()`, and the cached route
responses are owned by `AppDirectoryEntrypoint.fetch()`.

`ctx.cache.purge` is the Workers Cache invalidation mechanism — it operates
globally across all tiers (lower and upper), unlike `caches.default.delete`
which only purges the local PoP. This eliminates the cross-PoP staleness
concern: after a promotion, all tiers are invalidated and the next request
in any PoP gets a fresh resolution.

`ctx.cache.purge` is called with `ctx.waitUntil` in `AppDirectoryEntrypoint` so
it does not extend the critical promotion path. If it fails silently, the TTL
safety net (one hour) applies.

### 5. Workers Cache vs. Cache API — explicit comparison

The original draft of this ADR proposed using the Cache API (`caches.default`).
The table below explains why Workers Cache is preferred:

| Property                 | Workers Cache                              | Cache API (`caches.default`)                       |
| ------------------------ | ------------------------------------------ | -------------------------------------------------- |
| Configuration            | `wrangler.jsonc` + `Cache-Control` headers | Explicit `put/match/delete` in Worker code         |
| Tiered caching           | Yes — lower + upper tier automatically     | No — local PoP only                                |
| Request collapsing       | Yes                                        | No                                                 |
| `stale-while-revalidate` | Yes                                        | Not supported in `put/match`                       |
| Invalidation scope       | Global (`ctx.cache.purge`)                 | Local PoP only (`cache.delete`)                    |
| Custom domain required   | No                                         | Yes (`.workers.dev` has no functional `cache.put`) |
| Applies to RPC methods   | No — `fetch()` only                        | Yes — manual, any code path                        |

The Cache API remains available and is still the right tool when fine-grained
programmatic control is needed (e.g. caching POST responses by hashing the
body into a synthetic key). For this use case — caching idempotent `GET`-style
lookups on a named entrypoint — Workers Cache is the better fit.

### 6. What is not cached

The `withDispatchDebugHeaders` function in `app-router/src/index.ts` already
sets `Cache-Control: no-store` on every response dispatched to the browser
(line 159). This is correct and unchanged: tenant app responses are not cached
at the app-router level. The route-resolution cache is entirely on the
control-plane side, invisible to the browser.

## Practical plan (sequencing)

1. Add `fetch` handler to `AppDirectoryEntrypoint` in the control-plane, with
   `Cache-Control` and `Cache-Tag` headers on the response.
2. Update `apps/control-plane/wrangler.jsonc` with per-entrypoint cache config.
3. Update `resolveRoute` in `app-router/src/index.ts` to call `.fetch()`
   instead of `.resolveAppRoute()`.
4. Update `app-router/wrangler.jsonc` with the explanatory comment (section 2).
5. Add an internal `AppDirectoryEntrypoint` purge call to the promotion path
   after WFP script upload.
6. Tests: cache hit on second call does not invoke the DO; purge after promotion
   causes next call to miss and re-populate.

## Out of scope

- Caching WFP-dispatched responses (tenant app HTML/assets). The User Worker
  is responsible for its own `Cache-Control` headers.
- Pre-warming the cache. Workers Cache only populates on the first real request
  per cache key per tier.
- Removing the existing `resolveAppRoute` RPC method. It is kept for
  internal use; only the app-router call site switches to `fetch()`.

## Cost trade-off

Enabling Workers Cache on `AppDirectoryEntrypoint` changes the billing profile
of the app-router → control-plane call. Worker-to-worker service binding
invocations are normally free; once `cache: { enabled: true }` is set on the
callee, every invocation — including cache hits — is billed at the standard
Workers request rate. Cache hits do not consume CPU time.

|                                            | Current (no cache)          | With Workers Cache     |
| ------------------------------------------ | --------------------------- | ---------------------- |
| App-router inbound request                 | Billed                      | Billed                 |
| `AppDirectoryEntrypoint` invocation        | Free (service binding)      | Billed (cache enabled) |
| `AppDirectoryEntrypoint` CPU on cache hit  | Billed (DO read every time) | Not billed             |
| `AppDirectoryEntrypoint` CPU on cache miss | Billed                      | Billed                 |

At high traffic with a high hit ratio, saved CPU time outweighs the added
request cost. Cache hits also eliminate the DO SQL read (`getAppBySlug`) on
every request — at high volume this reduces DO invocation count and SQLite
read load, which are the more meaningful constraints on the ControlPlaneStore
DO than CPU billing alone. At low traffic (prototype scale) the absolute
numbers are negligible. Revisit if request volume grows significantly or if
the hit ratio is unexpectedly low.

## Consequences

- The `AppDirectoryEntrypoint` gains a `fetch` handler. The existing RPC
  method is preserved; this is an additive change to the control-plane.
- The app-router's `resolveRoute` function changes from an RPC call to a
  `fetch()` call with JSON parsing. Functionally equivalent; slightly more
  HTTP encoding overhead, justified by full Workers Cache benefits.
- Workers Cache on `AppDirectoryEntrypoint` means every call to that
  entrypoint's `fetch` handler is billed at the standard Workers request rate,
  including cache hits. Cache hits do not consume CPU time. For the prototype
  traffic levels this is negligible.
- After promotion, `ctx.cache.purge` invalidates globally. Tenants see the
  new app version within one request cycle after promotion completes, not
  after a TTL window.
