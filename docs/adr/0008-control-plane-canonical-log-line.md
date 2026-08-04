# Control-plane canonical log line via @workers-powertools/logger

## Status

Accepted. Implemented: `@workers-powertools/logger` + `@workers-powertools/hono`
dependencies, the `logger` singleton (in `src/lib.ts`, not the proposed
`src/util/logger.ts` — that directory no longer exists), `WideEventVariables`
merged into `ControlPlaneVariables` (`api/auth.ts`), a request-scoped wide event
emitted per HTTP request, caller identity stamped in the auth middleware
(`api/auth.ts`), operation id + response status + error try/catch stamped in the
operation registry (`api/registry.ts`), every application `console.*` call
migrated to `logger.withComponent(...)`, and a `logger.child(...)` scope for the
build workflow (`builds/canonical-build-workflow.ts`).

Deviations and known gaps:

- **`injectLogger` is not used.** `api/app.ts` has a local
  `createLoggerMiddleware()` that wraps the same logic but guards
  `context.executionCtx`, because Hono's `app.request()` test helper has no
  Workers `ExecutionContext` and the upstream getter throws. It also names the
  wide event from the concrete URL path rather than Hono's `routePath`, which is
  still `/*` in global middleware and would make every operation's canonical log
  line identical. `@workers-powertools/hono` is consequently used only for the
  `WideEventVariables` type. Revisit once upstream handles a missing
  `ExecutionContext`.
- **Durable Objects have no logger.** Step 8 called for child loggers in
  `ControlPlaneStoreObject` (`platforms/repository/control-plane-store-object.ts`)
  and `BuildSessionObject` (`builds/build-session-object.ts`); neither imports the
  logger. The queue consumer and workflow scopes were done.
- **The artifacts logging was dropped, not migrated.** The step-7 table targeted
  `artifacts-event-subscriptions.ts` (14 calls) and `artifacts-gateway.ts` (1) —
  15 of ~27 total call sites. Those modules were replaced during consolidation by
  `platforms/artifacts/{artifacts-manager,artifacts-content,event-subscriptions-manager}.ts`,
  which contain no logging of any kind, so subscription-lifecycle observability is
  currently absent rather than structured.

## Context

The control-plane Worker has **zero request-level observability**. There is no
request ID, no correlation ID, no access logging, and no duration tracking.
Every `console.log` / `console.warn` / `console.error` call is an isolated
event — you cannot reconstruct what happened during a single API request, let
alone trace it across the operation registry, the auth middleware, and the
service-layer handlers those routes call.

Today the control-plane has **35 `console.*` call sites** across `src/`
(excluding generated type declarations). The patterns are inconsistent:

- `artifacts-event-subscriptions.ts` — 14 calls, structured object payloads,
  best instinct in the codebase but no shared shape or request context.
- `application-manager.ts` — 3 calls for Artifacts push subscription lifecycle.
- `source-repositories.ts` — 2 `console.error` calls for Artifacts binding
  failures, using template strings instead of structured objects.
- `source-selection.ts` — 3 calls for build source selection diagnostics.
- `build-fingerprints.ts` — 2 calls for fingerprint diagnostics (plus 2 string
  literals that are source code injected into the sandbox — those are not
  application logging and are not migrated).
- `wfp-worker-deployer.ts` — 1 `console.log` for WFP script publish, a
  critical audit-worthy event with no structured error context.
- `artifacts-gateway.ts` — 1 `console.error`.
- `artifacts-push-queue.ts` — 1 `console.warn` for unmanaged-repo pushes.

None of these calls carry a correlation ID, caller identity, or operation
context. When a build fails, the `wfp-worker-deployer` log and the
`source-selection` log have no shared identifier to join them.

The Hono variable map (`ControlPlaneVariables`) carries only `caller` and
`repository` — no logger, no wide event, no trace context. The operation
registry wrapper (`registry.ts`) dispatches handlers with no try/catch, so
unhandled exceptions produce a bare 500 with no log at all.

### What we want

A **canonical log line** per HTTP request: one structured JSON entry that
contains the correlation ID, caller identity, operation ID, response status,
duration, and any domain context the handler accumulated during the request.
This is the "wide event" pattern — one information-dense log per request
instead of scattered `console.log` calls that must be correlated by timestamp
guesswork.

### Library choice

[`@workers-powertools/logger`](https://www.npmjs.com/package/@workers-powertools/logger)
(0.2.0) provides:

- **Wide events** — `createEvent()` accumulates context via `set()` throughout
  a request and emits a single log entry with `duration_ms` on `emit()`.
- **Correlation IDs** — extracted from `x-request-id`, `x-correlation-id`, or
  `cf-ray` headers; auto-generated if missing.
- **Workers context enrichment** — `addContext(request, ctx, env)` injects CF
  properties (`colo`, `country`, `asn`).
- **Log levels** — `TRACE` through `CRITICAL` with level filtering.
- **Log buffering** — buffer logs below the current level; flush them all on
  `ERROR` / `CRITICAL`. This means debug-level context is captured during a
  request and only emitted if the request fails.
- **PII redaction** — auto-mask credit cards, emails, IPs, JWTs.
- **Structured errors** — `{ error, why, fix, link }` shape for actionable
  diagnostics.
- **Scoping** — `withComponent()` for module-level sub-loggers, `child()` for
  per-invocation isolation in Durable Objects and background surfaces.

The companion package
[`@workers-powertools/hono`](https://www.npmjs.com/package/@workers-powertools/hono)
(0.4.0) provides `injectLogger(logger, { wideEvent: true })` middleware that:

1. Calls `logger.addContext(request, ctx, env)` before the handler runs
   (correlation ID + CF properties).
2. Creates a request-scoped `WideEvent` accessible via `c.get("wideEvent")`.
3. Auto-emits the wide event with `duration_ms` after the handler completes.
4. Calls `clearTemporaryKeys()` after the handler.

This is the Hono adapter for the control-plane's middleware pipeline.

## Decision

Adopt `@workers-powertools/logger` + `@workers-powertools/hono` in the
control-plane Worker. Implement the canonical log line (wide event) pattern for
every HTTP request. Migrate all `console.*` calls to structured logger calls.
Add scoped child loggers for background surfaces (queue, workflow, DOs).

### 1. Dependencies

```
pnpm --filter @gda/control-plane add @workers-powertools/logger @workers-powertools/hono
```

### 2. Logger singleton — `src/util/logger.ts` (new file)

A single `Logger` instance, exported for every module in the control-plane:

```typescript
import { Logger } from "@workers-powertools/logger";

// Singleton logger for the control-plane Worker. HTTP middleware enriches it
// with correlation ID + CF properties per request; background surfaces (queue,
// workflow, DO) use child() for per-invocation isolation.
export const logger = new Logger({
  serviceName: "gda-control-plane",
  logLevel: "INFO",
  persistentKeys: { system: "gda" },
});
```

Every module imports `logger` from here — not from the package directly — so
the configuration (service name, level, persistent keys) is defined in one
place.

### 3. Extend `ControlPlaneVariables`

Merge `WideEventVariables` into the Hono variable map so handlers get typed
access to the wide event:

```typescript
// In src/http/auth.ts
import type { WideEventVariables } from "@workers-powertools/hono/logger";

export type ControlPlaneVariables = {
  caller: CallerContext;
  repository: ControlPlaneRepository;
} & WideEventVariables;
```

This is an additive type merge — existing `caller` and `repository` accessors
are unchanged. Handlers that don't use the wide event are unaffected.

### 4. Wire `injectLogger` middleware in `app.ts`

Mount the logger middleware first, before auth and repository middleware, so
the correlation ID is available to all downstream middleware:

```typescript
import { injectLogger } from "@workers-powertools/hono";
import { logger } from "./logger.js";

// In createControlPlaneApp:
registerHealthRoutes(controlPlane);
controlPlane.use("*", injectLogger(logger, { wideEvent: true }));
controlPlane.use("/operations/*", createAuthMiddleware());
controlPlane.use(
  "/operations/*",
  createRepositoryMiddleware(resolveRepository),
);
registerOperations(controlPlane);
registerMcpRoutes(controlPlane);
```

Using `"*"` (not `"/operations/*"`) so health checks and MCP routes also get
correlation IDs and wide events. The wide event auto-emits after the handler
returns with `duration_ms` included.

### 5. Enrich the wide event in the auth middleware

After the auth middleware resolves the caller, stamp identity onto the wide
event so every canonical log line includes it:

```typescript
// In createAuthMiddleware, after context.set("caller", resolution.caller):
context.get("wideEvent")?.set({
  tenantId: resolution.caller.tenantId,
  actorId: resolution.caller.actorId,
});
```

This runs after `injectLogger` (which creates the wide event) and before the
operation handler. The identity fields appear on the canonical log line
automatically.

### 6. Enrich the wide event in the operation registry

The operation registry wrapper (`registerOperations` in `registry.ts`) is the
natural place to stamp the operation ID and response status. Inside the
`app.post` handler:

```typescript
app.post(`/operations/${id}`, async (context) => {
  const event = context.get("wideEvent");
  event?.set({ operation: id });

  const payload = (await parseJsonBody(context.req.raw)) ?? {};
  const requestResult = entry.requestSchema.safeParse(payload);

  if (!requestResult.success) {
    event?.set({ status: 400 });
    return context.json(validationError(requestResult.error.issues), 400);
  }

  const executionCtx = getOptionalExecutionContext(context);
  try {
    const result = await handler({
      repository: getRepository(context),
      caller: getCaller(context),
      request: requestResult.data,
      env: context.env,
      ...(executionCtx !== undefined ? { executionCtx } : {}),
    });

    event?.set({ status: result.status });
    return context.json(result.body, result.status);
  } catch (error) {
    event?.set({ status: 500 });
    logger.error("operation handler threw", {
      error: error instanceof Error ? error : new Error(String(error)),
      why: "Unhandled exception in operation handler",
    });
    throw error;
  }
});
```

This gives every canonical log line: `{ operation, tenantId, actorId, status,
duration_ms, correlation_id, ... }`. The try/catch also fixes the existing gap
where unhandled exceptions produce a bare 500 with no log — the error is now
logged (triggering buffer flush) and the wide event emits with `status: 500`.

### 7. Migrate `console.*` calls to structured logger calls

Each call site gets a module-level sub-logger via `withComponent()` so the
`component` field appears on every log entry from that module. Error calls use
the structured error shape `{ error, why, fix }` where applicable.

| File                               | Calls | Migration                                                                                                                                            |
| ---------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `artifacts-event-subscriptions.ts` | 14    | `logger.withComponent("artifacts-subscriptions")` — `info`/`warn`/`error` preserving existing structured payloads                                    |
| `application-manager.ts`           | 3     | `logger.withComponent("application-manager")` — subscription lifecycle logs                                                                          |
| `source-repositories.ts`           | 2     | `logger.withComponent("source-repositories").error(...)` with structured error shape                                                                 |
| `source-selection.ts`              | 3     | `logger.withComponent("source-selection")` — `info` for selection, `error` for checkout failure                                                      |
| `build-fingerprints.ts`            | 2     | `logger.withComponent("build-fingerprints").debug(...)` — these are diagnostic; promote to DEBUG level so they're buffered and flushed only on error |
| `wfp-worker-deployer.ts`           | 1     | `logger.withComponent("wfp-deployer").info("wfp worker publish", {...})` — critical audit event                                                      |
| `artifacts-gateway.ts`             | 1     | `logger.withComponent("artifacts-gateway").error(...)` with structured error                                                                         |
| `artifacts-push-queue.ts`          | 1     | `logger.withComponent("artifacts-push-queue").warn(...)`                                                                                             |

**Not migrated:** the `console.log` string literals at `build-fingerprints.ts:87-88`
are source code injected into the sandbox build runner — they are not
application logging.

### 8. Background surfaces — scoped child loggers

Background surfaces have no HTTP request context. Use `logger.child()` for
per-invocation isolation so concurrent executions don't bleed context.

**Queue handler** (`handleArtifactsPushQueueBatch` in
`artifacts-push-queue.ts`):

```typescript
const log = logger.child({ component: "artifacts-push-queue" });
// Per message:
log.info("processing queue message", {
  repositoryName: event.repositoryName,
  commitSha: event.commitSha,
});
```

**Workflow** (`CanonicalBuildWorkflow.run` in `canonical-build-workflow.ts`):

```typescript
const log = logger.child({
  component: "build-workflow",
  buildId: payload.buildId,
  appId: payload.appId,
});
log.info("build workflow started");
```

**Durable Objects** (`BuildSessionObject`, `ControlPlaneStoreObject`):

```typescript
const log = logger.child({
  component: "build-session",
  sessionId: this.ctx.id.toString(),
});
```

Background-surface logs do not produce wide events (there is no HTTP request).
They produce traditional structured log entries with the `component` and
invocation-scoped fields for correlation.

### What the canonical log line looks like

A `POST /operations/createApp` request produces one log entry:

```json
{
  "level": "INFO",
  "message": "POST /operations/createApp",
  "timestamp": "2026-07-07T12:00:00.000Z",
  "service": "control-plane",
  "system": "gda",
  "correlation_id": "abc-123-def",
  "colo": "SFO",
  "country": "US",
  "operation": "createApp",
  "tenantId": "tenant_abc",
  "actorId": "actor_abc",
  "status": 200,
  "duration_ms": 142
}
```

If the handler throws, the buffer flush emits all accumulated DEBUG-level
context plus the error:

```json
{
  "level": "ERROR",
  "message": "operation handler threw",
  "error_name": "Error",
  "error_message": "Artifacts binding failed",
  "why": "Unhandled exception in operation handler",
  "correlation_id": "abc-123-def",
  "operation": "createApp",
  "tenantId": "tenant_abc",
  "actorId": "actor_abc",
  "status": 500,
  "duration_ms": 89
}
```

## Gap: cross-worker correlation is not solved by this ADR

The canonical log line gives per-worker observability — each Worker emits its
own well-structured log line. **It does not solve cross-worker trace
linkage.** The GDA system has several cross-worker call paths:

1. **control-plane → ai-gatekeeper** (service binding RPC): The RPC call
   carries only `appId` in `ctx.props`. No correlation ID is propagated. The
   ai-gatekeeper's `logger.addContext()` has no HTTP request to extract a
   correlation ID from — it would need the ID passed explicitly in RPC props
   and set via `logger.child({ correlationId })`.

2. **control-plane → AppDirectoryEntrypoint** (service binding `fetch()`):
   The `fetch()` call could carry `x-correlation-id` as a header, and the
   entrypoint's `logger.addContext()` would extract it. But
   `AppDirectoryEntrypoint` does not currently use the logger at all, and the
   fetch handler has no middleware pipeline.

3. **app-router → User Worker** (WFP `dispatch()`): The `dispatch()` API does
   not expose header injection. User Worker `console.log` output flows to the
   tail-worker, which has no correlation context to attach.

4. **Browser → app-router → control-plane (AppDirectoryEntrypoint)**: The
   end-user request to `<slug>.apps.example.com` hits app-router, which calls
   control-plane via service binding. The correlation ID would need to flow:
   browser (none today) → app-router (generate) → control-plane (forward via
   header). This is a multi-worker change.

**Why this gap is acceptable for now:** The per-worker canonical log line is a
massive improvement over the current state of zero structured logging. Each
worker's logs are independently queryable in Workers Observability. Cross-
worker correlation is a follow-up that requires changes to multiple Workers
and the RPC contracts between them — it should not block the per-worker win.

**Follow-up:** A future ADR should address cross-worker correlation by:

- Propagating correlation IDs through service binding RPC props (adding
  `correlationId` to the `ai-gatekeeper` RPC contract).
- Forwarding `x-correlation-id` headers on `AppDirectoryEntrypoint.fetch()`
  calls.
- Accepting that WFP `dispatch()` to User Workers cannot carry correlation
  context (platform limitation) and correlating by timestamp + app identity
  in the tail-worker instead.

## Out of scope

- **Tail-worker changes.** The tail-worker explicitly filters out `gda-*`
  scripts (`identifyUserWorkerScript`) so platform-worker logs are not
  persisted to the WAE-backed `gda_app_logs` dataset. This is a policy
  decision that controls whether platform logs appear in the dashboard's log
  viewer. It is not changed by this ADR and is explicitly out of scope.
- **app-router, ai-gatekeeper, dashboard logger integration.** These Workers
  will be addressed in a follow-up pass. The control-plane is the starting
  point because it has the most logging surface area and the clearest
  middleware seam.
- **Metrics integration.** `@workers-powertools/hono` also provides
  `injectMetrics` for request duration/count metrics via Workers Pipelines.
  This ADR addresses logging only; metrics are a separate concern.
- **PII redaction configuration.** The logger supports redaction patterns
  (credit cards, emails, IPs, JWTs). Enabling redaction is a configuration
  decision that should be made after reviewing what fields the control-plane
  logs today. Deferred to avoid changing the logged field set in this ADR.
- **Log sampling.** The logger supports `sampleRate` (drop non-error logs for
  a percentage of requests) and `debugSampleRate` (promote a percentage of
  requests to DEBUG level). Not configured in this ADR; the prototype emits
  all logs. Sampling should be configured when traffic volume justifies it.

## Practical plan (sequencing)

1. Add dependencies (`@workers-powertools/logger`, `@workers-powertools/hono`).
2. Create `src/http/logger.ts` — logger singleton.
3. Extend `ControlPlaneVariables` with `WideEventVariables` in `auth.ts`.
4. Wire `injectLogger` middleware in `app.ts` (before auth).
5. Enrich wide event with caller identity in `createAuthMiddleware`.
6. Enrich wide event with operation ID + status in `registerOperations`; add
   try/catch for error logging.
7. Migrate `console.*` calls in HTTP-path services (8 files, ~27 call sites).
8. Add scoped child loggers for queue handler and workflow.
9. `pnpm --filter @gda/control-plane typecheck` — verify `WideEventVariables`
   type merge compiles.
10. `pnpm --filter @gda/control-plane test` — existing tests pass (logger is
    additive; `console.*` migration doesn't change behavior).
11. `wrangler dev` + hit `/health` and `/operations/listTemplates` — verify
    canonical log lines appear in tail output as structured JSON with
    correlation IDs and `duration_ms`.

## Consequences

- Every HTTP request to the control-plane produces one structured JSON log
  entry with correlation ID, caller identity, operation, status, and duration.
- All `console.*` calls in `src/` are replaced by structured logger calls with
  `component` scoping, consistent payloads, and log levels.
- Unhandled exceptions in operation handlers are now logged with the full
  request context (correlation ID, operation, caller) instead of disappearing
  into a bare 500.
- Background surfaces (queue, workflow, DOs) produce structured logs with
  per-invocation isolation via `child()`.
- The `@workers-powertools/logger` and `@workers-powertools/hono` packages
  become control-plane dependencies. They are Workers-native (no Node.js
  polyfills needed) and add no runtime dependencies beyond Hono, which is
  already present.
- Cross-worker correlation remains unsolved (see Gap section above). Each
  Worker's logs are independently queryable but cannot be joined by a shared
  trace ID across service binding boundaries without follow-up work.
