# Local Live Test

This workflow exercises the current control-plane API as a local Worker through
Wrangler. The Worker has Cloudflare resource bindings in config. The in-process
smoke path uses binding doubles and auto-approves the preview; live Wrangler mode
uses the real local Worker bindings and the explicit `approveBuild` gate must be
sent before expecting an active deployment.

## What Is Real

- `@gda/contracts` validates request and response payloads.
- `@gda/template-registry` provides the supported template catalog: the Vinext
  static/content starter and the Hono worker-app starter.
- `@gda/policy` evaluates create-app and source-repository policy decisions.
- `apps/control-plane` serves Hono HTTP handlers and uses the repository boundary
  for app, build, app-version, deployment, artifact, and policy-decision records.
- The auth middleware resolves caller identity on every `/operations/*` route.
  The local command explicitly enables dev identity while `TEAM_DOMAIN` and
  `POLICY_AUD` are empty, then trusts `x-gda-tenant-id` / `x-gda-actor-id`
  headers; the smoke runner and CLI send them.
- `@gda/build-lifecycle` creates deterministic build lifecycle records and
  progress events for the push-triggered build path.
- `wrangler dev --local` runs the Worker-compatible local runtime.

## What Is Simulated

- In-process smoke repository state is in memory and resets when the local process
  exits. `wrangler dev` uses configured local Worker bindings.
- In-process tests and smoke checks use local source repository placeholders under
  `https://artifacts.local/...` when no usable Artifacts binding is present.
- Short-lived Git credentials in that placeholder path are not accepted by any
  external Git service.
- In-process smoke uses Workflow, Durable Object, build-runner, artifact-store,
  and deployer doubles; its Workflow double auto-approves to keep the smoke
  non-interactive.
- Real external Artifacts push events and real Workers-for-Platforms deploy are
  not involved in this local loop unless explicitly running the deployed live
  smoke scripts from `docs/deployment.md`.

## Commands

Install dependencies:

```sh
pnpm install
```

Build the control-plane path and its dependent workspace libraries:

```sh
pnpm run build:control-plane
```

Regenerate Worker runtime types after `apps/control-plane/wrangler.jsonc`
changes:

```sh
pnpm --filter @gda/control-plane run types
```

Run the local service on `http://localhost:8787`:

```sh
pnpm --filter @gda/control-plane run dev
```

Run the smoke test against the same HTTP handlers without starting an external
server process:

```sh
pnpm run smoke:control-plane
```

With the local service running in another terminal, run the smoke test over real
HTTP:

```sh
pnpm run smoke:control-plane:live
```

With the local service running in another terminal, run the same live smoke flow
through the Artifacts push shim and queue consumer:

```sh
pnpm run smoke:control-plane:live:artifacts
```

Live smoke discovers the preview-ready `BuildAttempt`, calls `approveBuild`, and
then polls for an active deployment. The in-process smoke keeps auto-approval in
its Workflow double so it remains non-interactive.

## Known-Good Local E2E Path

This is the current end-to-end path that passes with the Artifacts stub in place.
It exercises local Wrangler bindings, the mock Artifacts push queue, the Sandbox
build runner, R2 artifact archive storage, the human approval endpoint, and the
stub deployer.

Terminal 1:

```sh
pnpm --filter @gda/control-plane run dev
```

Terminal 2, after Wrangler reports `Ready on http://localhost:8787`:

```sh
pnpm run smoke:control-plane:live:artifacts
```

Expected smoke result:

```text
control-plane smoke test passed for app <app-id>
source repository remote: <remote-url>
active deployment: <deployment-id>
```

Expected route shape:

- `POST /operations/enqueueMockArtifactsPush` accepts the mock push event.
- The `gda-artifacts-push-events` queue consumer starts the governed build.
- The Sandbox runner builds the baked static-app starter baseline.
- The artifact archive is persisted through `ARTIFACT_ARCHIVES`.
- The smoke runner discovers `previewExpiresAt`, calls `approveBuild`, then waits
  for an active stub deployment.

`SANDBOX_PREVIEW_HOSTNAME` should stay empty for this local path. A real exposed
preview hostname requires Cloudflare-hosted routing/DNS and is therefore part of
a deployed smoke, not the local Artifacts-stub E2E loop.

Run the existing targeted API tests:

```sh
pnpm --filter @gda/control-plane run test
```

## Smoke Test Coverage

The smoke script runs the current happy-path flow:

1. `GET /health`
2. `POST /operations/listTemplates`
3. `POST /operations/createApp`
4. `POST /operations/getAppDeploymentInstructions` before repository prep
5. `POST /operations/prepareSourceRepository`
6. `POST /operations/getAppDeploymentInstructions` after repository prep
7. `POST /operations/simulateSourcePush`, or
   `POST /operations/enqueueMockArtifactsPush` in Artifacts shim mode.
8. Build reaches preview-ready state.
9. In-process smoke auto-approves through its Workflow double; live mode calls
   `POST /operations/approveBuild` before polling for an active deployment.
10. `POST /operations/getAppDeploymentInstructions` returns the latest deployment.

The purpose is to prove the local API loop and policy/contract seams. Real
Artifacts event delivery and real WFP deployment are verified with the deployed
live smoke scripts.
