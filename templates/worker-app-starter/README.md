# Worker App Starter

A governed **worker-app** starter for the deployment prototype. Unlike the static
starter's platform-owned Vinext runtime, this template includes tenant-editable
Worker API code and uses a platform-provisioned database:

- **Hono API** (`src/index.ts`) exposing `GET /api/products` and `/api/health`.
- **D1 database** (bound as `DB`) provisioned and bound by the platform.
- **Vite React SPA** (`src/client/`) that fetches and renders the catalog.

## Platform contract

The platform — not this repo — owns the deploy shape:

- **Build command:** `pnpm run build` (platform-owned; policy enforces it).
- **Output directory:** `dist` (platform-owned).
- **Built artifact contract** (`wfp-worker` deploy target):
  - requires `dist/_worker.js` (the bundled Worker entry)
  - requires `dist/index.html` (the SPA entry)
  - forbids a leftover `dist/client/` subtree (means shaping did not run)
- **Editable paths:** `src/` (API + UI) and `migrations/` (schema). Pushes that
  touch anything else are denied by source-change policy.
- **D1 binding:** the binding *name* `DB` is the contract. The control plane
  provisions an isolated D1 database per app at first deploy and binds it as
  `DB`; tenant code never chooses or sees the database id.

`vite build` emits a deploy-oriented layout (client assets under `dist/client/`,
the Worker under `dist/<name>/`). `scripts/shape-dist.ts` flattens that into the
flat contract above. This mirrors the static starter's `export-static.ts`.

## Commands

```sh
pnpm dev        # local Vite + workerd dev server (Cloudflare Vite plugin)
pnpm build      # vite build + shape-dist -> dist/{_worker.js,index.html,assets/}
pnpm typecheck
```

Local builds are feedback only. The governed control plane performs the
canonical build, applies migrations, provisions D1, and deploys the artifact.

## Adding another worker-app template

1. Register it in `@gda/template-registry` with `kind: "worker-app"` and an
   `artifactContract` whose `deployTarget` is `wfp-worker`.
2. Keep `buildCommand: "pnpm run build"` and `outputDirectory: "dist"` — policy
   requires both, for every kind.
3. Produce the flat artifact contract (`_worker.js` + `index.html`) via a
   build/shaping step; do not rely on a framework's default output layout.
4. Add it to the golden-template bootstrap list so Artifacts can fork a prepared
   source repo, and keep any baked Sandbox fallback path aligned with the runner
   if local tests still need a template-baseline build.
