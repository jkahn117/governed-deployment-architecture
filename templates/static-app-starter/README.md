# Static App Starter

Minimal static/content app starter for the governed deployment prototype. Tenants edit content and UI source while the platform owns dependencies, build shape, and deployment wiring.

This template intentionally keeps the deployment contract narrow:

- Tenant code does not define a custom Worker entrypoint.
- No `wrangler.jsonc`.
- No storage bindings, auth, migrations, or platform resource wiring.
- Source is expected to be pushed to the control-plane managed repository.

## Platform Contract

- **Build command:** `pnpm run build`.
- **Output directory:** `dist`.
- **Deploy target:** `wfp-worker`.
- **Required output:** `dist/server/index.js` and `dist/client/.assetsignore`.
- **Editable paths:** `app/`, `components/`, and `public/`.

Vinext's build emits a platform-owned Cloudflare Worker runtime under `dist/server/` and browser assets under `dist/client/`. The tenant experience remains a static or content-led site, but preview and production execute the same canonical Worker artifact rather than a separate pseudo-static export. The control plane validates this artifact contract before archive or deployment.

Dependency files, build configuration, generated output, and deployment wiring remain platform-owned. Applications that need durable data or governed AI should use the worker-app starter rather than extending this template ad hoc.

## Commands

```sh
pnpm dev
pnpm check
pnpm build
pnpm start
```

Local builds are feedback only. The governed control plane performs the canonical build before creating an app version.
