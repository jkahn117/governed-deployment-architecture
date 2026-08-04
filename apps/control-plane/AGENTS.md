# Control Plane

Cloudflare Worker that governs tenant deployments: the API, queue consumers, and
the build/deploy workflow entrypoints for the deployment platform.

## Commands

- `pnpm types` — regenerate `wrangler types` after changing binding shapes.
- `pnpm typecheck`, `pnpm test`, `pnpm smoke` — run before declaring work done.
- Tests live in `test/`, smoke in `smoke/` — never under `src/`.

## Architecture

Single composition root, five coarse modules:

- `compose.ts` — the only importer of `bindings.ts` or `resolve-*` factories.
  Builds `Services` from `env`; all domain/handler/workflow code takes `Services`.
- `api/` — transport: Hono shell, auth middleware, operation registry, MCP adapter.
- `apps/` — tenant app lifecycle, app database queries, route lookup.
- `builds/` — canonical build pipeline, workflow, build session, queue consumer.
- `platforms/` — outbound Cloudflare adapters (repository, build runner, deployer,
  artifact store, D1, AI gatekeeper).
- `identity.ts`, `policy.ts` — root-level trust boundary and audit-first policy gate.

Domain terms: `docs/glossary.md`. Architecture decisions: `docs/adr/`.

## Structural guardrails

- **One composition root.** `compose(env)` is the only importer of `bindings.ts`
  or `resolve-*`. Domain/handler/workflow code takes `Services`, never `env`.
- **Seams need a reason.** Split a port from its adapter only for a real second
  implementation or a trust/transport edge — not by default.
- **Depth over breadth at the top.** No new top-level directory for one or two
  files; relocate into the owning module. A directory collecting unrelated glue
  with no single owner is a smell (the old `orchestrator/` pattern) — relocate
  before it grows.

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
- Shims are marked `// SHIM(...)`; grep `SHIM(` in `src/` to find them.
- Sanitized config in `wrangler.example.jsonc`; live config in `wrangler.jsonc`.
