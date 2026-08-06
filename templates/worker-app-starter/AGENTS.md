# Worker App Starter Template

- This is the prototype's first **worker-app** template (Hono API + D1 + Vite SPA).
- The build must emit the platform contract: `dist/_worker.js` + `dist/index.html`
  - `dist/assets/` + `dist/migrations/` (see migrations below). Keep
    `scripts/shape-dist.ts` aligned with the `@cloudflare/vite-plugin` output when
    bumping versions.
- **Database migrations** (ADR-0003): the schema lives in numbered SQL files
  under `migrations/`. `shape-dist` copies them into `dist/migrations/` so they
  travel in the built artifact; the control plane applies them in filename order
  against the platform-provisioned D1 database at deploy (run once each, tracked
  in `_gda_migrations`). The build never touches the database. To change schema,
  add a new `migrations/NNNN_name.sql`; never edit an already-deployed migration.
  Seed/demo data placed in a migration loads once on a fresh database. The
  artifact contract requires `migrations/0001_init.sql`, so the init migration
  must remain. Migration SQL is NOT served publicly (the deployer excludes it).
- Build command (`pnpm run build`) and output directory (`dist`) are
  platform-owned; policy denies anything else. Do not change them here.
- The D1 binding name `DB` and the assets binding name `ASSETS` are the platform
  contract. The platform provisions the database and binds it; do not hardcode a
  real `database_id` (the one in `wrangler.jsonc` is a local-dev placeholder).
- AI is an optional governed capability for worker-apps. Only request and use it
  when the app has a real AI feature; tenant code should call the platform
  gatekeeper binding rather than direct Workers AI and must respect the daily app
  quota.
- Editable surface for tenants is `src/` and `migrations/` only.
- Do not add npm dependencies or create workspace files. Dependency changes are
  platform-owned template changes, not tenant app edits; source-change policy
  denies `package.json`, lockfile, and `pnpm-workspace.yaml` changes.
