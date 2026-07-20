# Worker-app database lifecycle: migrations and governed SQL access

## Status

Accepted.

## Context

worker-app templates (e.g. `worker-app-starter`) declare a D1 binding
(`DB`). The platform owns the database: the control plane provisions an isolated
D1 database per app at first deploy and binds it onto the deployed User Worker
(`provision-d1.ts`, `builds/promotion-phase.ts`). Two gaps make the worker-app
path incomplete:

1. **Schema is never applied.** Provisioning creates an *empty* database
   (`provision-d1.ts` `NOTE(d1-migrations)`). The template's `migrations/` SQL
   lives in the baked template baseline, and the build sandbox only archives the
   `dist/` output (`sandbox-build-runner.ts` `readArtifactArchive`); `shape-dist`
   never copies `migrations/` into `dist`. So migration SQL dies at the build
   boundary and a deployed worker-app serves its SPA against an empty schema.

2. **The end user cannot reach the data.** D1 has no wire protocol; the only
   access paths are the Workers `DB` binding (inside the deployed Worker) and the
   REST query API (requires platform account credentials). The database lives in
   the platform's account, so tenants cannot use an external SQL client or the
   Cloudflare dashboard console without being handed platform credentials, which
   would break the governance model.

Two constraints shape the options:

- The build runs **before** the database exists and the sandbox holds **no**
  account credentials (it runs tenant code), so the build cannot apply migrations
  or talk to D1.
- The control plane is already the **only** credentialed path to these
  databases, where identity is resolved at the boundary and policy/audit are
  enforced.

## Decision

Split the worker-app data lifecycle across the build and control-plane seams, and
expose data access only through the control plane.

### 1. Migrations: build carries, control plane applies

- The template build stages `migrations/*.sql` into the artifact (`shape-dist`
  emits a `migrations/` directory inside `dist/`, kept out of the served asset
  set so SQL is never published as a public asset). The artifact contract is
  extended so migrations travel with the immutable, content-addressed artifact.
- After `provision` and before `deploy` (in `builds/promotion-phase.ts`), the
  control plane reads the migrations back from the `ArtifactStore` and applies
  them in filename order against the app's D1 database via the REST query API
  (same API family as the existing create call in `provision-d1.ts`).
- Application is tracked in a platform-owned migrations table in the app's
  database, so re-deploys apply only new migrations (standard additive,
  run-once semantics). Tenants extend the schema by adding new numbered files in
  `migrations/`; applied migrations are never edited.
- A migration failure fails the deploy the same way a deployer failure does: the
  `AppVersion` is already persisted (ADR-0002), a failed `Deployment` is
  recorded, and the sandbox is cleaned up.

Seed/demo data stays inside the initial numbered migration (today's
`0001_init.sql` already does this). It runs once on a fresh database via the
tracking table. Re-runnable / refreshable seeding is deferred.

### 2. Governed SQL access: a control-plane operation

- Add a control-plane operation (`query_app_database`) that proxies SQL to the
  app's D1 database via the REST query API. Identity is resolved at the boundary
  (`getCaller`); a tenant may only query its own app's database, which is already
  isolated per app, so the blast radius is the tenant's own data.
- As a catalog operation it surfaces both as an HTTP endpoint the **dashboard**
  drives with a SQL console, and as an **MCP tool** for agent/CLI access.
  Reads and writes both flow through it; the policy decision is persisted like
  every other operation.
- Statement-level restrictions (e.g. preventing a tenant from dropping a table
  the migrations expect) are a recognized policy seam but are **not** enforced in
  the prototype: arbitrary SQL is allowed against the tenant's own isolated
  database, and the boundary is marked in code for later hardening.

## Consequences

- A deployed worker-app serves a populated, correctly-schematized database out of
  the box, and re-deploys migrate forward without resetting data.
- Migrations are versioned with the immutable artifact and applied at the single
  credentialed boundary, consistent with ADR-0001 (deploy seam) and ADR-0002
  (artifact persistence). No account credentials reach the build sandbox.
- The end user gets a real SQL-client experience (dashboard console + MCP tool)
  without any access to the platform account or its D1 databases.
- Template-registry / LLM-facing guidance must teach the model the workflow: add
  a new numbered `migrations/NNNN_name.sql` to change schema, never edit applied
  migrations, the platform applies all migrations in order at deploy, and seed
  data placed in a migration runs once.
- New seams to keep marked as prototype shims: the migrations-apply step
  (`live-verify` against a real account, as with the existing D1 create call),
  the artifact `migrations/` contract, and the unenforced SQL policy boundary on
  `query_app_database`.
- Local `wrangler dev` migration application (`wrangler d1 migrations apply DB
  --local`) remains separate from this governed deploy path and is unaffected.
