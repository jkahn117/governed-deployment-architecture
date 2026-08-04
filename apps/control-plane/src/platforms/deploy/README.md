# Deploy Capability

Owns the deploy side effect that publishes governed built artifacts to Workers
for Platforms.

## Entry Modules

- `deployer.ts` defines the Deployer port and the `DeployerForTarget` resolver
  build promotion uses to pick an adapter from the app template's deploy target.
- `stub-deployer.ts` is the local/test shim for deployments when WFP config is not
  available.
- `wfp-deployer.ts` publishes assets-only static apps to Workers for Platforms.
- `wfp-worker-deployer.ts` publishes module Worker apps with assets and D1
  bindings.
- `wfp-client.ts` wraps Cloudflare Workers for Platforms REST calls.
- `wfp-serving-identity.ts` centralizes WFP script naming and deployed app route
  identity.

## Side Effects

- Cloudflare Workers for Platforms script and assets uploads.
- Deployment URL and script identity returned to `../builds/promotion-phase.ts`.

## Does Not Own

- Promotion policy or Deployment record persistence; see `../builds/`.
- Built artifact storage; see `../artifact-store.ts`.
- App route directory lookup; see `../apps/app-directory.ts`.
