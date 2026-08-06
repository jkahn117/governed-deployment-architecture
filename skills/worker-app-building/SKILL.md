---
name: worker-app-building
description: Create or modify worker-apps that fit the platform-owned worker-app starter (a Hono API plus a platform-provisioned D1 database plus a Vite React SPA). Use this when the user asks to build or adapt an app that needs durable data, a database, an API, inventory, server logic, or an AI/chatbot feature. For new GDA apps, obtain the starter by creating/reusing the app through MCP, preparing its source repository, and cloning the platform-seeded repository; do not create a custom Worker, Vite, Wrangler, D1, or AI setup from scratch.
---

# Worker App Building

Use this skill to guide a model toward governed **worker-app** deployments: apps
that need a server and durable data, not just static assets. The prototype's
worker-app surface is the platform-owned `worker-app-starter` template
(`kind: "worker-app"`). It pairs with the `worker-app-hosting` skill for the
deploy workflow.

The starter is a **starting point**, not a fixed product catalog. The agent may
rename tables, change API routes, and reshape the schema to fit the requested
app (a blog, an inventory tracker, a boot store, etc.). The only hard
constraints are the platform contract (build command, output directory, binding
names) and the `/api/health` readiness route (see Preview Validation below).

If the requested app is a purely static or content-led site with no durable
data, use the `static-app-building` skill instead.

## Build Contract

Build apps that stay inside the platform-owned worker-app starter contract.

- Start by selecting the worker app starter through `list_templates`. For a
  new hosted app, create/reuse the app, run `prepare_source_repository`, then
  clone the prepared source repository; that repository is already forked from
  the platform-owned worker app starter.
- If MCP auth is missing or the GDA tools are unavailable, stop and ask the user
  to run `opencode mcp auth gda`. Do not build a local substitute.
- Do not scaffold a custom Worker, Vite, Wrangler, D1, or AI binding setup from
  scratch when the supported starter exists.
- The starter ships three parts, all owned by the tenant under `src/`:
  - a **Hono API** at `src/index.ts` (e.g. `GET /api/products`, `/api/health`),
  - a **Vite React SPA** under `src/client/` that calls that API,
  - a **D1 database** schema under `migrations/`.
- The starter's `products` table and `/api/products` route are **examples** —
  the agent may rename tables, change routes, and reshape the schema to fit the
  requested app. Keep `/api/health` (the preview readiness check depends on it).
- Preserve the starter's structure instead of replacing it with a new shell.
- Keep `buildCommand` and `outputDirectory` untouched: the platform owns
  `pnpm run build` and `dist`, and policy denies anything else.
- Do not add custom Vite, Worker, or deployment wiring, and do not hardcode a
  real D1 `database_id`. The binding _name_ `DB` is the contract; the platform
  provisions the database and binds it at deploy.

## Editable Surface

Tenants may edit only two directories. Source-change policy denies a push that
touches anything else, so confine all changes to:

- `src/` — API and UI code.
- `migrations/` — database schema and seed data.

Never edit `dist/`, `package.json` build scripts, `wrangler.jsonc`,
`vite.config.ts`, or `scripts/shape-dist.ts`. (Note: unlike the static starter,
worker-apps do **not** edit `app/`; pushing an `app/...` path will be denied.)

Do not add npm dependencies, run package-manager install commands, or create
workspace files such as `pnpm-workspace.yaml`. If a requested feature appears to
require a package that is not already available, stop and ask for a
platform/template update instead of changing dependency files.

Before committing or pushing, run `git diff --name-only` and confirm every
changed path is under `src/`, `migrations/`, or the shared docs allowlist
(`README.md`, `docs/`, `LICENSE`, `.gitignore`). If any other path appears,
revert only your own unsupported change before continuing.

## Working With The Database

The schema lives in numbered SQL files under `migrations/` (e.g.
`0001_init.sql`). The platform — not the build, and not the tenant — applies
them against the provisioned D1 database at deploy.

Read `references/d1.md` when deciding whether the requested product genuinely
needs relational persistence or when changing the database shape.

- **Change the schema** by adding a new numbered file
  (`migrations/NNNN_name.sql`). The platform applies migrations in filename
  order and runs each exactly once (tracked in a platform-owned table), so
  re-deploys apply only new migrations.
- **Never edit a migration that has already deployed.** Applied migrations are
  immutable; correct or extend the schema with a new numbered migration.
- **Seed/demo data** placed in a migration loads once on a fresh database. Keep
  the required `migrations/0001_init.sql` in place — the artifact contract
  requires it.
- **To read or modify data after deploy**, use the governed SQL operation
  (`query_app_database`, see the `worker-app-hosting` skill), not another
  migration. Migrations are for schema and one-time seed, not for live data
  access.
- The build never touches the database: at build time the database does not yet
  exist and the build sandbox holds no account credentials.

## Shaping The App

- Adapt the schema and API to the requested product. The starter's `products`
  table and `/api/products` route are examples — rename or replace them to fit
  the app (e.g. a `posts` table with `/api/posts` for a blog).
- Keep `/api/health` returning `{ status: "ok" }` — the preview readiness check
  depends on it.
- Keep the API narrow and easy to reason about; expose only the routes the
  requested product needs.
- Build the first SPA viewport around the requested product (e.g. a shoe-store
  catalog), not generic dashboard chrome.
- Keep copy concrete and product-specific.
- Use React simply and rely on the starter's tooling.

## Optional Capabilities

Optional capabilities are available but must be used deliberately. Do not add a
capability just because it exists. Add one only when it directly supports the
requested app.

- D1: already part of the worker-app starter. Read `references/d1.md` before
  changing schema or data behavior.
- AI: read `references/ai.md` when the app benefits from generative AI,
  summarization, classification, extraction, or natural-language assistance. AI
  usage has a daily app quota, so avoid speculative or background calls.

## Preview Validation

The build runner previews the Worker in a sandbox before offering it for
approval. The preview:

1. Seeds a **local** D1 from the artifact's `migrations/*.sql` (migrations run
   against local emulated D1, not the real provisioned database).
2. Boots the built Worker locally (`wrangler dev --local`).
3. Asserts `/api/health` returns a response (readiness).

The preview does **not** validate application query logic or specific API
response shapes — that is the application builder's job. A Worker that boots and
serves `/api/health` passes preview even if a data route has a bug; the builder
should test their API routes locally before handing off.

## Local Validation

Before handing off to deployment:

1. Run `pnpm build` for local feedback (it runs `vite build` then the shaping
   step that produces the `dist/_worker.js` + `dist/index.html` +
   `dist/migrations/` contract).
2. Run `pnpm typecheck`.
3. Start `pnpm dev` to preview the API + SPA locally when the environment
   supports it.
4. Fix build failures and broken routes before calling the app ready.

Local validation is feedback only. It does not create the deployable artifact:
the control plane performs the canonical build, provisions D1, applies
migrations, and deploys during the hosting workflow.

## Handoff To Deployment

When the user asks to deploy, publish, inspect versions, or query the app's
data, finish local validation and then use the `worker-app-hosting` skill.
