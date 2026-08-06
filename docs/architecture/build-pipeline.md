# Build Pipeline

This document describes the concrete, in-sandbox build pipeline: the ordered
stages a canonical build runs, how a tenant fork is assembled at checkout, how
built output is validated, and how an approved build is promoted to production.

It complements [`control-plane-flow.md`](control-plane-flow.md), which covers request identity and policy sequencing, and [ADR-0004](../adr/0004-artifacts-source-repositories.md), which records why Artifacts forks and push events drive the source path.

This doc is the "what actually happens inside the build" view.

## Stage sequence

A canonical build runs as a Cloudflare Workflow (`builds/canonical-build-workflow.ts`).
The **build phase** is discrete Workflow `step.do` calls with typed handoffs and
per-stage retries; the **promotion phase** (`builds/promotion-phase.ts`) stays
one step after human approval (internal checkpointing handles promotion retry).

### Two observability channels

| Channel              | Audience                         | Source                            |
| -------------------- | -------------------------------- | --------------------------------- |
| Workflow steps       | Operators (Cloudflare dashboard) | `step.do` names / status          |
| Build-session events | Tenants (app dashboard)          | `onStage` → build progress events |

Both remain. The dashboard does not consume Workflow step status.

### Workflow steps vs runner methods vs orchestration

| Workflow operation                                       | Who runs it                                                                         |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| claim canonical build                                    | Direct Artifacts intake atomically claims queued lifecycle state                    |
| prepare source inspection                                | Durable setup resolves app, template, and source handoff                            |
| inspect governed source                                  | Official CI runner checks out the pushed commit and reports `before..after` changes |
| evaluate and persist source policy                       | Control-plane policy boundary, before tenant-controlled commands                    |
| install governed dependencies                            | Official CI runner after platform overlay                                           |
| run governed build                                       | Official CI runner executes the template build command                              |
| inspect governed output                                  | Official CI runner reports output facts                                             |
| validate artifact contract                               | Control-plane artifact contract boundary                                            |
| restore review snapshot / serve preview / store artifact | Retained review sandbox plus durable Artifact Store custody                         |
| wait for human approval                                  | `waitForEvent`                                                                      |
| promote to production                                    | `executePromotion` after approval                                                   |

### Sandbox continuity

The sandbox filesystem is ephemeral and tied to the running container. Back-to-back
build steps re-attach by stable name with `normalizeId: true` and `sleepAfter: "2h"`.
Retryable mid-stage failures **do not** destroy the sandbox so Workflow can retry
against the same workspace. Cleanup runs on terminal failure, approval timeout, and
successful promotion. Approval wait is after store-artifact (archive is already durable).

```text
push (deploy branch)
  -> direct Artifacts trigger -> Workflow
  --- build phase (per-stage Workflow steps) --------------------------
  [runner] inspect governed source
    checkout pushed commit; git diff before..after
  [step] evaluate and persist source policy
  [runner] install governed dependencies
  [runner] run governed build
  [runner] inspect governed output
  [step] validate artifact contract
  [step] restore review snapshot; serve preview; store artifact bytes
  --- Workflow waits for approveBuild (human) ------------------------
  --- promotion phase (one Workflow step) ----------------------------
  build-promotion policy -> AppVersion
  capability provisioning -> D1 provision, AI gatekeeper initQuota
  capability follow-up    -> D1 applies artifact migrations (run-once)
  deploy -> target from template deployTarget; inject bindings
         -> Deployment(active)
```

Source-change policy and artifact-contract validation are distinct boundaries:
the former evaluates changed source paths after checkout, while the latter checks
the built output before archive custody and preview approval.

Only `static-app` (Vinext) and `worker-app` (Hono API + D1 + SPA) templates exist
today, and they deploy to **different** targets: `static-app` declares
`wfp-assets` (assets only) and `worker-app` declares `wfp-worker` (module Worker

- bindings). The target is per-template data (`artifactContract.deployTarget` in
  `@gda/template-registry`), so promotion selects the deploy adapter from the app's
  template rather than from a single composed default.

## Source selection

The canonical path always checks out the app's Artifacts repository at the pushed
commit. The checkout handoff carries tenant-editable path roots so the CI runner
can preserve them while applying the platform-owned overlay. These roots combine
the template's `editablePaths` with the always-editable documentation allowlist.

## Checkout and the platform-owned overlay

A tenant repository is a long-lived **fork** of the golden template baseline, created lazily by `prepareSourceRepository` before the first deployment. Policy denies tenant pushes outside `editablePaths`, so the fork's platform-owned files (build config, shaping scripts, `wrangler.jsonc`, etc.) are frozen at fork time and never change via tenant pushes.

The overlay command in `platforms/ci/source-commands.ts` reconciles that at build time. After the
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
  produced output file list must satisfy the template's `artifactContract`
  before preview, archive, or deploy. The contract is a `requiredFiles` /
  `forbiddenPaths` pair per template, not a per-framework rule:

  | Template     | `outputDirectory` | `requiredFiles`                                        | `forbiddenPaths` | `deployTarget` |
  | ------------ | ----------------- | ------------------------------------------------------ | ---------------- | -------------- |
  | `static-app` | `dist/client`     | `index.html`                                           | (none)           | `wfp-assets`   |
  | `worker-app` | `dist`            | `_worker.js`, `index.html`, `migrations/0001_init.sql` | `client/`        | `wfp-worker`   |

  A trailing `/` in `forbiddenPaths` matches a directory prefix — `client/` is how
  `worker-app` rejects a leftover unflattened Vite client subtree.

## serve-preview (and the worker-app runtime gate)

`runner.servePreview()` starts a preview server in the still-alive sandbox,
re-attaching by `sandboxName` to the sandbox `run()` created. The build phase
calls it only after the artifact contract passes. It runs regardless of whether a
public preview hostname is configured; only the `exposePort` step that turns it
into a public URL is gated on the hostname. The preview shape is detected from
the built output:

- **static** — a small Node file server over the template's output directory
  (`dist/client` for `static-app`), resolved to an absolute path so the
  directory-containment check on each request is reliable.
- **vinext** (`server/index.js` in the output) — `vinext start`.
- **worker-app** (`_worker.js` in the output) — the build's **runtime gate**:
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
   template, run the matching entry from the `AppCapabilities` registry
   (`platforms/app-capabilities.ts`), which pairs each capability kind with its
   provisioner, its binding factory, and an optional follow-up. Today that is D1
   (`platforms/d1-provisioner.ts` — provisions an isolated database) and AI
   (`platforms/ai-gateway.ts` — calls `initQuota` on the gatekeeper DO to write
   the per-app request limit). The loop is checkpointed: it is skipped once the
   `capabilities-prepared` promotion stage is complete, and promotion refuses to
   continue unless every declared capability ended with a durable grant.
4. **Capability follow-up:** a second pass runs each capability's optional
   `followUp` hook, checkpointed as `migrations-applied`. Only D1 defines one —
   applying the artifact's migrations run-once against the provisioned database
   (`platforms/apply-migrations.ts`). This is capability-driven, not a
   `worker-app` special case; capabilities without a follow-up are skipped.
5. Deploy the artifact to **the target the app's template declares**
   (`artifactContract.deployTarget`): `wfp-assets` for `static-app`,
   `wfp-worker` for `worker-app`. Promotion resolves the adapter through the
   `DeployerForTarget` resolver supplied by the composition root, so the choice
   follows app data rather than a single pre-selected deployer. The worker
   deployer (`platforms/deploy/wfp-worker-deployer.ts`) injects platform-owned
   bindings data-driven from `app.capabilityGrants` (`ASSETS`, `DB` → D1
   database id, `AI` → gatekeeper service binding with `props: { appId }`); the
   tenant cannot add bindings or choose resource ids.
6. Purge the route-resolution cache via `AppDirectoryEntrypoint` (ADR-0006) so
   the next request resolves the new WFP script name.
7. Record an `active` (or `failed`) production `Deployment`.

## Stub vs live seams

Account-mutating work is behind ports that resolve to a deterministic stub for
Node tests or unconfigured local dev, and to the live Cloudflare adapter
only when live WFP config + `CONTROL_PLANE_API_TOKEN` are present.

All paths below are relative to `apps/control-plane/src/`.

| Seam                | Port / module                                          | Stub (test/dev)       | Live                                                                 |
| ------------------- | ------------------------------------------------------ | --------------------- | -------------------------------------------------------------------- |
| Build execution     | `builds/canonical-build-workflow.ts` + `platforms/ci/` | focused test doubles  | official CI runners + Sandbox                                        |
| Built-output store  | `platforms/artifact-store.ts`                          | in-memory             | R2                                                                   |
| D1 provisioning     | `platforms/d1-provisioner.ts`                          | deterministic fake id | D1 create REST                                                       |
| AI provisioning     | `platforms/ai-gateway.ts`                              | no-op stub            | Gatekeeper `initQuota` RPC                                           |
| Migrations (deploy) | `platforms/apply-migrations.ts`                        | no-op                 | D1 query REST (run-once)                                             |
| Deploy              | `platforms/deploy/`                                    | `stub-deployer`       | `wfp-deployer` (`wfp-assets`) / `wfp-worker-deployer` (`wfp-worker`) |

The worker-app preview runtime gate runs in the retained review Sandbox adapter;
Node tests use focused manager doubles and never invoke Wrangler.

## Code map

Relative to `apps/control-plane/src/`:

- `builds/canonical-build-workflow.ts` — per-stage Workflow `step.do` orchestration.
- `builds/build-phase.ts` — durable setup, source policy, artifact contract, and
  archive-custody helpers around CI runners.
- `platforms/ci/ci-runner-manager.ts` — platform-owned CI command construction.
- `platforms/ci/source-commands.ts` — checkout and platform overlay commands.
- `platforms/ci/review-sandbox-manager.ts` — retained preview sandbox boundary.
- `platforms/ci/preview-server.ts` — preview shape detection and worker-app
  preview configuration.
- `builds/promotion-phase.ts` — policy, AppVersion, provision/migrate, deploy.
- `platforms/app-capabilities.ts` — capability registry (provision, binding,
  follow-up) consumed by promotion.
- `platforms/d1-provisioner.ts`, `platforms/ai-gateway.ts` — capability
  provisioners.
- `platforms/apply-migrations.ts` — D1 migration seam.
- `platforms/deploy/deployer.ts` — `Deployer` port and the `DeployerForTarget`
  resolver promotion uses to pick an adapter.
- `platforms/deploy/wfp-worker-deployer.ts` — WFP module-Worker publish +
  binding injection (`wfp-worker`).
- `platforms/deploy/wfp-deployer.ts` — WFP assets-only publish (`wfp-assets`).
