# Control Plane App

- Cloudflare Worker service boundary for governed deployment APIs, queue consumers, and workflow entrypoints.
- Keep policy enforcement, quota checks, audit writes, and source repository preparation server-side.
- Do not add deployment runtime config until the Worker boundary and bindings are explicit.
- Identity is resolved from Cloudflare Access (or explicitly enabled dev `x-gda-*` headers locally), never the request body. Callers must not add `tenantId`/`actorId` to request contracts or bodies; read identity via `getCaller(context)`.

## Navigation strategy (61 source files, 16 SHIM markers)

- Use this module map to locate code by capability instead of reading files speculatively.
- When searching for SHIMs to replace: `grep -r "SHIM(" src/ --include="*.ts"` (currently 16 markers).
- Check README "Shims to replace" section for current shim inventory before proposing replacements.
- Operations are added by: (1) add catalog entry in `@gda/operations`, (2) add handler in `src/operations/registry.ts`.

## Module map (`src/`)

The control plane is organized along component seams. Identity is resolved once by
the auth middleware (mounted on `/operations/*`), so route handlers stay thin
(`authenticate (middleware) -> parse -> getCaller -> service -> respond`);
policy/persistence/side-effect sequencing lives in the manager and orchestrator
services.

- `index.ts` — Worker entrypoint (`fetch` + `queue`); export boundary for Wrangler.
- `http/` — the **API** (Hono). `app.ts` assembles middleware then delegates to
  `registerOperations`; `routes/*` now holds only health and the `/mcp` mount;
  `json.ts` shapes request parsing/validation; `auth.ts` holds the auth middleware
  (mounted on `/operations/*`, resolves the caller via `getCaller(context)`) and
  the repository middleware (resolves the request-scoped store from `env` via
  `getRepository(context)`).
- `operations/` — **Operation registry**: `registry.ts` binds each operation id
  from the shared `@gda/operations` catalog to its Worker handler and generates
  the `/operations/<id>` routes (one validate -> service -> respond wrapper). Add a
  new operation by adding a catalog entry in `@gda/operations` and a handler here.
- `mcp/` — **MCP** adapter; generates LLM tools from the catalog's `mcp` specs
  (human-only operations excluded; `watch_build` is a hand-written composite).
  HTTP stays the policy source of truth.
- `apps/` — app lifecycle (create, deploy instructions, source-repo preparation),
  app database queries, and app route lookup. `source-repositories.ts` is the
  app-specific Artifacts side-effect boundary.
- `builds/` — canonical build intake and execution: `start-build.ts` accepts the
  push (source-change policy + queued lifecycle) and hands off to the Workflow
  (async, returns 202); `build-phase.ts` and `promotion-phase.ts` run the staged
  build + promotion; `runtime.ts` makes per-step Workflow dependency resolution
  explicit; `artifacts-push-queue.ts` is the queue consumer. The pure build
  lifecycle model and the immutable source/artifact identity builders live in
  `@gda/build-lifecycle`.
- `orchestrator/` — remaining cross-capability glue: approval, build status read
  queries, D1 provisioning/migrations, runtime identifiers, and resolver modules.
- `build-runner/` — **Build Runner**: the `BuildRunner` execution-environment
  port (`build-runner.ts`, side-effect-free) and the Cloudflare Sandbox adapter
  (`sandbox-build-runner.ts`, imports the Workers-only SDK so it must be imported
  lazily). The runner image is `Dockerfile`; it is intentionally thin and checks
  out Artifacts source at build time.
- `built-artifacts/` — **Built Artifacts**: the built-output archive storage port.
  The build step persists sandbox `dist/` bytes by artifact identity before the
  Workflow approval checkpoint; deployers read them back later. R2 is the durable
  adapter seam, in-memory is for tests/smoke only.
- `deploy/` — **Deploy Module**: the Deployer port, WFP adapters, WFP naming,
  and local deploy shim.
- Cloudflare runtime classes live with their owning capabilities:
  `builds/canonical-build-workflow.ts`, `builds/build-session-object.ts`, and
  `persistence/control-plane-store-object.ts`. The `Sandbox` container-backed
  Durable Object is provided by `@cloudflare/sandbox` and re-exported from
  `index.ts`.
- `persistence/` — `ControlPlaneRepository` port (`repository.ts`); the in-memory
  adapter backs Node tests/smoke, the SQLite adapter (`sqlite-repository.ts`)
  backs the durable store DO; `resolve-repository.ts` returns the shared-store DO
  stub (the cross-isolate store shared by the fetch handler and the Workflow).
- `identity.ts` — caller trust boundary (`resolveCallerContext`). Verifies the
  Cloudflare Access JWT when `TEAM_DOMAIN`/`POLICY_AUD` are set; explicitly enabled
  local tooling may use dev-mode `x-gda-*` headers (`SHIM(identity-dev)`). Otherwise
  identity fails closed. 1:1 user→tenant.
- `bindings.ts` — Cloudflare binding accessors (Workflow/DO/Queue/shared store).
- `config.ts` — prototype quota defaults. `util/` — generic helpers (`ids`,
  `records`).

The **Policy Engine** is the external `@gda/policy` package; services call it and
persist the returned decision.

## Conventions

- Tests live in `test/`, the smoke runner in `smoke/` — never under `src/`.
- Shims are marked with `// SHIM(...)` comments so they are easy to find and delete. See the README "Shims to replace" section for the current inventory.
- Sanitized local/type configuration lives in `wrangler.example.jsonc`; ignored
  deployment configuration lives in `wrangler.jsonc`. Rerun `pnpm types` after
  changing binding shapes in the example.
- Run `pnpm typecheck`, `pnpm test`, and `pnpm smoke` before declaring work done.

## Policy boundaries (do not bypass)

- **Identity**: never read `tenantId`/`actorId` from request body; always use `getCaller(context)` after auth middleware.
- **Policy decisions**: always persist the policy decision before performing the side effect (audit-first sequencing).
- **Source change policy**: evaluate after checkout (`git diff before..after`), not before push acceptance.
- **Template constraints**: template selection and app-template binding are immutable after first deployment.
