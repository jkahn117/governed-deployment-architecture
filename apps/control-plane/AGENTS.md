# Control Plane

Cloudflare Worker that governs tenant deployments: the API, direct Artifacts
event intake, and the build/deploy workflow entrypoints for the deployment platform.

## Commands

- `pnpm types` — regenerate `wrangler types` after changing binding shapes.
- `pnpm typecheck`, `pnpm test` — run before declaring work done.
- Tests live in `test/`, test doubles in `test/support/` — never under `src/`.

## Architecture

Single composition root, five coarse modules:

- `compose.ts` — the only importer of `resolve-*` factories or raw binding reads.
  Defines binding types and accessor functions inline. Builds `Services` from `env`;
  all domain/handler/workflow code takes `Services`.
- `api/` — transport: Hono shell, auth middleware, operation registry, MCP adapter.
- `apps/` — tenant app lifecycle, app database queries, route lookup.
- `builds/` — canonical build pipeline, Workflow, direct event intake, and build session.
- `platforms/` — outbound Cloudflare adapters (repository, CI/review sandbox, deployer,
  artifact store, D1, AI gatekeeper).
- `identity.ts`, `policy.ts` — root-level trust boundary and audit-first policy gate.

Domain terms: `docs/glossary.md`. Architecture decisions: `docs/adr/`.

## Structural guardrails

- **One composition root.** `compose(env)` is the only place that reads raw
  bindings. Binding types and accessors live in `compose.ts`. Domain/handler/workflow
  code takes `Services`, never `env`. Do not create a `bindings.ts` — that file has
  been deleted deliberately.
- **No stub-for-missing-binding.** A missing binding is a config error, not a mode.
  Adapters throw clearly when their binding is absent. `wrangler dev --local` provides
  simulated R2/D1/DO. The only legitimate stub is `DeployerForTarget` (static vs.
  worker-app is a real runtime branch). Do not add `resolve*` functions that fall back
  to a no-op implementation — use real bindings or fail loudly.
- **Test doubles in `test/support/`.** Recording spies and in-memory fakes belong
  under `test/support/`, not in `src/`. Production source never exports a stub or
  recording wrapper.
- **Seams need a reason.** Split a port from its adapter only for a real second
  implementation or a trust/transport edge — not by default.
- **One build pipeline.** The canonical pipeline is `CanonicalBuildWorkflow.pipeline()`
  via `@cloudflare/ci` CIWorkflow runners. Do not reintroduce a `BuildRunner` port,
  `executeBuild`, or a parallel build path.
- **Depth over breadth at the top.** No new top-level directory for one or two
  files; relocate into the owning module.

## Policy boundaries (do not bypass)

- **Identity**: resolve from Cloudflare Access (or dev `x-gda-*` headers), never
  the request body. Use `getCaller(context)`; callers must not add
  `tenantId`/`actorId` to contracts or bodies. 1:1 user→tenant.
- **Policy decisions**: persist the decision before the side effect
  (audit-first sequencing).
- **Source change policy**: evaluate after checkout (`git diff before..after`),
  not before push acceptance.
- **Template constraints**: template selection and app-template binding are
  immutable after first deployment.

## Conventions

- Add an operation by: (1) catalog entry in `@gda/operations`, (2) handler in the
  `api/` operation registry. HTTP is the policy source of truth; MCP mirrors it.
- Sanitized config in `wrangler.example.jsonc`; live config in `wrangler.jsonc`.
