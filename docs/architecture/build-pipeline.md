# Build Pipeline

This document describes the concrete, in-sandbox build pipeline: the ordered
stages a canonical build runs, how a tenant fork is assembled at checkout, how
built output is validated, and how an approved build is promoted to production.

It complements [`control-plane-flow.md`](control-plane-flow.md), which covers request identity and policy sequencing, and [ADR-0004](../adr/0004-artifacts-source-repositories.md), which records why Artifacts forks and push events drive the source path.

This doc is the "what actually happens inside the build" view.

## Stage sequence

A canonical build runs as a Cloudflare Workflow. The build phase
(`builds/build-phase.ts`) drives the `BuildRunner` through these stages
(`build-runner/build-runner.ts`, `BuildExecutionStage`); the promotion phase
(`builds/promotion-phase.ts`) runs after human approval.

```text
push (deploy branch)
  -> queue consumer -> Workflow
  --- build phase (BuildRunner, in sandbox) ---------------------------
  checkout-source        clone tenant fork @ commit + platform overlay
  source-change-policy   git diff before..after -> evaluateSourceChangePolicy
  validate-template      (placeholder today)
  install-dependencies   pnpm install in the isolated sandbox
  run-build              template buildCommand (pnpm run build)
  publish-artifact       deterministic manifest hash of dist/
  (artifact contract)    evaluateArtifactContract(dist files)   [build-phase]
  serve-preview          serve preview; worker-app = runtime/data-path gate
  (archive)              read dist/ -> ArtifactStore.put()       [build-phase]
  --- Workflow waits for approveBuild (human) ------------------------
  --- promotion phase ------------------------------------------------
  build-promotion policy -> AppVersion
  capability provisioning -> D1 provision, AI gatekeeper initQuota
  worker-app only: apply migrations
  deploy (WFP) + inject bindings -> Deployment(active)
```

Only `static-app` (Vinext) and `worker-app` (Hono API + D1 + SPA) templates
exist today; both deploy to the `wfp-worker` target.

## Source selection

`builds/source-selection.ts` chooses what the runner builds:

- **`template-baseline`** — used by Node tests, the smoke runner, and local dev
  without an `ARTIFACTS` binding. Builds the platform template baseline baked
  into the runner image. No overlay (the baseline is already all-platform with no
  tenant edits).
- **`artifacts-checkout`** — the real path. Clones the app's Artifacts repository
  at the pushed commit, then applies the platform-owned overlay (below).

The checkout selection carries the tenant-editable path roots (`editablePaths`)
so the runner knows which files the overlay must preserve. The build phase
populates this as the template's declared `editablePaths` plus the always-editable
docs allowlist (`alwaysEditablePaths` from `@gda/policy`).

## Checkout and the platform-owned overlay

A tenant repository is a long-lived **fork** of the golden template baseline, created lazily by `prepareSourceRepository` before the first deployment. Policy denies tenant pushes outside `editablePaths`, so the fork's platform-owned files (build config, shaping scripts, `wrangler.jsonc`, etc.) are frozen at fork time and never change via tenant pushes.

The overlay (`build-runner/sandbox-build-runner.ts`,
`platformOwnedTemplateOverlayCommand`) reconciles that at build time. After the
fork is cloned, it copies the **current** golden baseline (baked in the runner
image) over the checkout, so every build runs "tenant's code + platform's current
build machinery." This is how a platform fix (e.g. to `scripts/shape-dist.ts`)
reaches existing forks without rewriting their repositories.

The platform-owned set is derived, not hand-listed: it is the **complement** of
the tenant-editable surface. The overlay copies each top-level baseline entry
whose name is **not**:

- a tenant-editable root (the template's `editablePaths` + `alwaysEditablePaths`,
  e.g. `src/`, `migrations/`, `README.md`, `docs/`), nor
- a VCS/build cache (`.git`, `node_modules`, `dist`, `.vinext`, `.wrangler`,
  `.next`).

Each copied entry is removed then re-copied to its exact path so platform
directories merge cleanly instead of nesting. Editable roots are skipped, so the
tenant's pushed edits survive.

Worked example (worker-app), after checkout + overlay:

```text
package.json          <- refreshed from golden baseline
vite.config.ts        <- refreshed
scripts/shape-dist.ts <- refreshed   (platform build-shaping fix lands here)
wrangler.jsonc        <- refreshed
index.html            <- refreshed
src/index.ts          <- preserved from tenant checkout (editable)
migrations/*.sql      <- preserved from tenant checkout (editable)
README.md / docs/     <- preserved from tenant checkout (always-editable)
```

There is intentionally **no** separate `overlayFiles` list in the template
registry: a second list would drift from `editablePaths` and the real tree (the
original bug). The registry's `editablePaths` is the single source of truth; the
overlay is its complement.

Caveats (prototype): the overlay adds/overwrites but does not delete a platform
file the baseline dropped; it assumes `editablePaths` are top-level roots; and the
baked baseline is the platform's current version (moot with one version per
template today).

## Build, manifest hash, and artifact contract

- **`run-build`** executes the template's pinned `buildCommand` (`pnpm run
  build`). Tenant/runner-supplied build settings cannot replace the template
  contract (policy denies a mismatched command or output directory).
- **`publish-artifact`** computes a deterministic manifest hash over the sorted
  `dist/` tree — the content-addressed artifact identity.
- **Artifact contract** (`build-phase.ts` -> `evaluateArtifactContract`): the
  produced `dist/` file list must satisfy the template's `artifactContract`
  before archive or deploy. `static-app` is assets + a Vinext server module;
  `worker-app` requires `_worker.js`, `index.html`, and `migrations/0001_init.sql`
  and forbids a leftover `client/` subtree.

## serve-preview (and the worker-app runtime gate)

`serve-preview` starts a preview server in the still-alive sandbox. It runs
regardless of whether a public preview hostname is configured; only the
`exposePort` step that turns it into a public URL is gated on the hostname. The
preview shape is detected from the built output:

- **static** — a small Node file server over `dist/`.
- **vinext** (`dist/server/index.js`) — `vinext start`.
- **worker-app** (`dist/_worker.js`) — the build's **runtime gate**:
  1. stage a `dist-preview/` copy (so `dist/` stays byte-identical to its
     manifest hash; the archive is read after this stage);
  2. write a platform-owned preview `wrangler` config (`main` -> built
     `_worker.js`, `ASSETS` + local `DB` bindings, SPA fallback, compat date —
     mirroring the deployer) plus an `.assetsignore` that hides the Worker
     module(s) and `migrations/` from served assets;
  3. seed a **local** D1 from the artifact's `migrations/*.sql` in order
     (`wrangler d1 execute --local`);
  4. boot the built Worker locally (`wrangler dev --local`, no account creds);
  5. assert `/api/health` (readiness).

  A Worker that fails to boot **fails the build before human approval**, instead
  of surfacing after promotion in production. The preview validates that the
  Worker starts and serves — it does not validate application query logic, which
  is the application builder's responsibility. The D1/KV emulation is local, so
  preview mutates no account. Bindings that have no local emulation (AI Gateway,
  Vectorize, external fetch, service bindings) are a future concern for the
  sandbox outbound handler, not this path.

## Archive and approval

After a successful preview, the build phase reads the pristine `dist/` tree and
stores it through `ArtifactStore.put()` keyed by artifact identity (R2 is the
durable adapter; in-memory for tests/smoke). The Workflow then waits for a
`build-approved` event from `approveBuild` (a verified human); a timeout marks the
build failed and cleans up the sandbox.

## Promotion (after approval)

`builds/promotion-phase.ts`:

1. Run build-promotion policy; persist the decision (audit-first).
2. Create the immutable `AppVersion`.
3. **Capability provisioning loop:** for each capability declared on the app's
   template, run the matching `CapabilityProvisioner` under
   `orchestrator/provisioners/`. Today this is D1
   (`provisioners/d1.ts` — provisions an isolated D1 database for worker-apps)
   and AI (`provisioners/ai-gateway.ts` — calls `initQuota` on the gatekeeper
   DO to write the per-app request limit).
4. **worker-app only:** apply the artifact's migrations against the provisioned
   D1 database run-once (`orchestrator/apply-migrations.ts`).
5. Deploy the artifact to the `wfp-worker` target. The deployer
   (`deploy/wfp-worker-deployer.ts`) injects platform-owned bindings
   data-driven from `app.capabilityGrants` (`ASSETS`, `DB` → D1 database id,
   `AI` → gatekeeper service binding with `props: { appId }`); the tenant
   cannot add bindings or choose resource ids.
6. Purge the route-resolution cache via `AppDirectoryEntrypoint` (ADR-0006) so
   the next request resolves the new WFP script name.
7. Record an `active` (or `failed`) production `Deployment`.

## Stub vs live seams

Account-mutating work is behind ports that resolve to a deterministic stub for
Node tests / smoke / unconfigured local dev, and to the live Cloudflare adapter
only when live WFP config + `CONTROL_PLANE_API_TOKEN` are present.

| Seam                | Port / module                         | Stub (test/dev)        | Live                          |
| ------------------- | ------------------------------------- | ---------------------- | ----------------------------- |
| Build execution     | `build-runner/`                       | `stub-build-runner`    | `sandbox-build-runner` (Sandbox) |
| Built-output store  | `built-artifacts/`                    | in-memory              | R2                            |
| D1 provisioning     | `orchestrator/provisioners/d1.ts`     | deterministic fake id  | D1 create REST                |
| AI provisioning     | `orchestrator/provisioners/ai-gateway.ts` | no-op stub          | Gatekeeper `initQuota` RPC    |
| Migrations (deploy) | `orchestrator/apply-migrations.ts`    | no-op                  | D1 query REST (run-once)      |
| Deploy              | `deploy/`                             | local deploy shim      | WFP worker/assets deployer    |

The worker-app preview runtime gate runs only in the Sandbox adapter; the stub
runner returns deterministic success, so Node tests/smoke never invoke wrangler.

## Code map

- `builds/build-phase.ts` — stage driver, artifact-contract check, archive.
- `builds/source-selection.ts` — baseline vs artifacts-checkout; carries
  `editablePaths`.
- `build-runner/build-runner.ts` — the `BuildRunner` port and stage vocabulary.
- `build-runner/sandbox-build-runner.ts` — Sandbox adapter: checkout, overlay,
  build, preview (incl. worker-app `wrangler dev` gate).
- `builds/promotion-phase.ts` — policy, AppVersion, provision/migrate, deploy.
- `orchestrator/provisioners/d1.ts`, `orchestrator/provisioners/ai-gateway.ts` — capability provisioners.
- `orchestrator/apply-migrations.ts` — D1 migration seam.
- `deploy/wfp-worker-deployer.ts` — WFP publish + binding injection.
