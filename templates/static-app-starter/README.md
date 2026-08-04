# Static App Starter

Minimal static/content app starter for the governed deployment prototype. Tenants edit content and UI source while the platform owns dependencies, build shape, and deployment wiring.

This template intentionally keeps the deployment contract narrow:

- Tenant code does not define a custom Worker entrypoint.
- No `wrangler.jsonc`.
- No storage bindings, auth, migrations, or platform resource wiring.
- Source is expected to be pushed to the control-plane managed repository.

## Platform Contract

- **Build command:** `pnpm run build`.
- **Output directory:** `dist/client`.
- **Deploy target:** `wfp-assets`.
- **Required output:** `dist/client/index.html`.
- **Editable paths:** `app/`, `components/`, and `public/`.

Vinext statically exports each route into `dist/client/`. The control plane packages only that directory and publishes it through Workers Assets; Vinext's build-time server output is not part of the deployment artifact. The control plane validates this artifact contract before archive or deployment.

Dependency files, build configuration, generated output, and deployment wiring remain platform-owned. Applications that need durable data or governed AI should use the worker-app starter rather than extending this template ad hoc.

## Commands

```sh
pnpm dev
pnpm check
pnpm build
pnpm start
```

Local builds are feedback only. The governed control plane performs the canonical build before creating an app version.
