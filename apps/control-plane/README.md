# @gda/control-plane

The control plane is the heart of the governed deployment prototype. It is a
single Cloudflare Worker (Hono) that lets tenants create versioned applications
from platform-owned templates and deploy them, while enforcing policy and quotas
on every governed operation.

> Prototype status: this exercises the control-plane **architecture and flow** end
> to end. Real Sandbox builds, Artifacts source repositories, R2 artifact archives,
> WFP deploy adapters, and worker-app D1 lifecycle are implemented; local tests and
> smoke still keep deterministic shims for fast execution. See
> [Shims to replace](#shims-to-replace) and [Gaps](#gaps).

## Components

The Worker is split along the architectural seams it models:

| Component | Where | Responsibility |
| --- | --- | --- |
| **API** | `src/http/` | Hono HTTP shell. `app.ts` wires middleware then calls `registerOperations` (`src/operations/registry.ts`), which generates every `/operations/<id>` route from the shared `@gda/operations` catalog with one thin validate → service → respond wrapper. `routes/*` now holds only health and the `/mcp` mount. |
| **Operation catalog** | `@gda/operations` (package) + `src/operations/` | The shared, pure catalog declares the operations, their contracts, human-only flag, and per-surface (MCP) presentation; the control-plane registry binds each id to its handler. One list drives HTTP routes and MCP tools. |
| **MCP** | `src/mcp/` | Wraps the HTTP API as MCP tools for LLMs, generated from the catalog's `mcp` specs (human-only operations are excluded; `watch_build` is a hand-written composite). The HTTP API stays the policy source of truth. |
| **Apps** | `src/apps/` | App lifecycle: create app, deployment instructions, source-repository preparation, app database queries, and app route lookup. |
| **Builds** | `src/builds/` | Drives push → build → preview approval → promote → deploy. `start-build.ts` accepts the push (source-change policy + queued lifecycle) and hands off to the `CanonicalBuildWorkflow`, which resolves step dependencies in `runtime.ts` and runs `build-phase.ts` plus `promotion-phase.ts` asynchronously. `BuildSessionObject` tracks live build-session state. The pure lifecycle model is `@gda/build-lifecycle`. |
| **Build Runner** | `src/build-runner/` | Execution-environment port (`BuildRunner`) + the Cloudflare Sandbox adapter that checks out source, runs the template build, serves the preview, and reports a deterministic artifact manifest hash. Runtime image: `Dockerfile`. |
| **Built Artifacts** | `src/built-artifacts/` | Built-output archive storage port. The build phase persists sandbox `dist/` bytes by artifact identity before Workflow approval; deployers read them back later. R2 is the durable prototype adapter; in-memory is for tests/smoke only. |
| **Deploy Module** | `src/deploy/` | Deployer port called after build-promotion policy passes. Today it has a deterministic stub plus Workers for Platforms adapters for assets-only and module Worker apps. |
| **Policy Engine** | `@gda/policy` (package) | Pure allow/deny evaluation. Services supply facts and persist the returned decision. |

Supporting modules: `identity.ts` (caller trust boundary), `http/auth.ts` (auth
+ per-request repository-resolution middleware), `bindings.ts` (Cloudflare binding
accessors), `persistence/` (repository port + `resolve-repository.ts`, backed by
the `ControlPlaneStoreObject` shared-store Durable Object so the fetch handler and
the Workflow share one cross-isolate store), `config.ts` (quota defaults), and
`util/` (generic helpers).

## Identity & authentication

Callers never assert their own tenant/actor in the request body. Identity is
resolved once, at the request boundary, by the auth middleware mounted on every
`/operations/*` route:

- **Access mode (production):** when `TEAM_DOMAIN` and `POLICY_AUD` are set, the
  middleware verifies the Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`)
  against the team's JWKS and derives identity from its claims. Missing/invalid
  tokens are rejected (401/403) before any service runs.
- **Dev mode (local/test/smoke):** when `ENABLE_DEV_IDENTITY` is explicitly set
  to `"true"`, identity comes from `x-gda-tenant-id` / `x-gda-actor-id` headers,
  defaulting to a fixed prototype identity. Other missing or incomplete identity
  configuration fails closed.

Prototype assumption: a **1:1 relationship between human user and tenant**, so a
verified user subject deterministically yields both the tenant and actor id.

The co-located **MCP** endpoint and the **CLI** do not supply identity either:
MCP forwards the caller's Access/dev headers onto its internal API calls, and the
CLI sends dev headers. The queue consumer is the one place a non-human *system*
identity is minted (it calls the orchestrator service directly, off the network).

## Request flow

Every governed route follows the same shape (the caller is already resolved by
the auth middleware):

```
authenticate (middleware) -> parse body -> service (manager/orchestrator) -> respond
```

The service resolves facts (template, app), calls the Policy Engine, **persists
the policy decision** (audit), and only then performs the durable write or side
effect. The happy-path product flow is:

1. `listTemplates` — discover platform templates.
2. `createApp` — create the app (no source repo yet; lazy).
3. `getAppDeploymentInstructions` — tells the client a source repo is needed.
4. `prepareSourceRepository` — provisions the Artifacts repo and confirms its
   push-event wiring before returning a short-lived credential. A wiring failure
   returns a retryable error; retrying reuses the durable repo coordinates.
5. A commit on the deploy branch produces an Artifacts push event →
   `ARTIFACTS_PUSH_QUEUE` → orchestrator. The push is **accepted asynchronously**
   and handed to the `CanonicalBuildWorkflow`, which checks out the pushed commit,
   evaluates source-change policy from `git diff before..after`, runs the build,
   stores the artifact archive, and serves a preview in its own isolate while
   writing to the shared store.
6. `approveBuild` — human approval event that resumes the Workflow. Promotion
   policy runs, the immutable app version is written, and the Deployer port
   records the production deployment.
7. `findBuildAttemptBySource` / `getBuildSessionSnapshot` /
   `getAppDeploymentInstructions` — poll for build status and the resulting
   deployment.

Local tests and smoke can still use the simulated/mock push paths; deployed live
smoke can use real Artifacts `repo.pushed` events after source repository
preparation provisions the per-repo queue subscription.

## Running locally

```sh
pnpm --filter @gda/control-plane dev        # wrangler dev (real bindings)
pnpm --filter @gda/control-plane test       # vitest API tests (test/)
pnpm --filter @gda/control-plane smoke       # in-process end-to-end smoke (smoke/)
pnpm --filter @gda/control-plane smoke:live   # smoke against a running dev server
pnpm --filter @gda/control-plane typecheck
```

`smoke` runs the full create → prepare → push → build → deploy flow in-process
using binding doubles, so it does not need the Workers runtime. `smoke:live`
runs the same script against `wrangler dev` with real bindings and stops at the
preview gate unless `GDA_SMOKE_AUTO_APPROVE=true` is set.

### Build runner (Sandbox + Docker)

The build runner runs the real template build inside a Cloudflare Sandbox
container, so `wrangler dev` and `wrangler deploy` require **Docker running
locally** (`docker info` must succeed). The first `wrangler dev` build of the
runner image takes a few minutes.

The build runs **asynchronously** in the `CanonicalBuildWorkflow`: the push
(`simulateSourcePush`, or a queued Artifacts push) persists the queued lifecycle
and returns 202, then the Workflow drives the staged build
(`builds/build-phase.ts`) via the runner, streaming each stage to the
build-session Durable Object. On success, the runner archives the built `dist/`
output to the Artifact Store and serves a preview; the Workflow waits up to 24
hours for `approveBuild`. Approval runs build-promotion policy, writes the
immutable app version, calls the Deployer port, writes the production deployment,
and then cleans up the sandbox.

Against `wrangler dev` with Docker, the runner is the real Sandbox runner and
the container build takes a few seconds; clients poll for the result, and
`smoke:live` exercises this. When no Sandbox binding is present (unit tests and
in-process `smoke`), a deterministic stub runner stands in
(`SHIM(build-runner-stub)`) so the flow still runs. Tests and the in-process
smoke run the Workflow body inside the binding double to simulate the Workflow
executing.

The deployed-app serving runtime selects a deployer from the template's artifact
contract (`artifactContract.deployTarget`), and the two starters differ: the
static starter declares `wfp-assets` (client assets only) while the worker-app
declares `wfp-worker` (a tenant-authored module, assets, and platform capability
bindings). Promotion resolves the adapter per app through the `DeployerForTarget`
resolver, so the target follows app data rather than a composed default. Without
live WFP config it uses `StubDeployer` (`SHIM(deploy)`), which verifies the
artifact archive exists and records a fake `https://<slug>.apps.gda.local/` URL.
With live WFP config + `CONTROL_PLANE_API_TOKEN` present, `WfpWorkerDeployer`
publishes a module Worker to the shared dispatch namespace and `WfpDeployer`
publishes assets-only apps. The stub remains only for tests, in-process smoke,
and unconfigured local development. The `worker-app`
path also provisions an isolated D1 database before deploy through a provisioning
port: the stub returns a deterministic `gda-<slug>` id, while the live
`CloudflareD1Provisioner` calls the D1 create-database API. After provisioning,
the migration applier reads `migrations/*.sql` from the built artifact and applies
new migrations through the D1 REST API before WFP publish. ADR-0001 selects
Workers for Platforms with a shared production dispatch namespace and a
subdomain-per-app router (`<slug>.apps.example.com`, #16) as the real
Deploy-module target.

## Shims and fallbacks

These shims let the prototype keep local tests and smoke checks fast while live
Cloudflare services come online. Code shims are marked with `// SHIM(...)`
comments. Some entries are still replacement targets; others are retained
fallbacks for tests, smoke, or unconfigured local development even though the
corresponding live path is already implemented.

| Shim | Location | Replace with |
| --- | --- | --- |
| Mock Artifacts push endpoint | `src/orchestrator/enqueue-mock-artifacts-push.ts`; registered via the `enqueueMockArtifactsPush` catalog entry (`@gda/operations`) | Dev-only fallback behind `ENABLE_MOCK_ARTIFACTS_PUSH`; remove after live real-event smoke. |
| Queue consumer accepts the mock event shape | `src/builds/artifacts-push-queue.ts`; invoked at `src/index.ts` | Real account-level Artifacts `repo.pushed` events are supported; mock shape remains for local/dev compatibility. |
| Artifacts push subscription account API | `src/apps/artifacts-event-subscriptions.ts` (`SHIM(artifacts-events-binding)`) | Replace with a first-class Artifacts/Queues binding API if event-subscription management becomes available in Workers. |
| Local source-repo placeholder fallback (any remote-binding error) | `src/apps/source-repositories.ts` (`SHIM(artifacts)`) | Remove the fallback; keep the real `env.ARTIFACTS` path once the binding works remotely. |
| Explicit dev-mode identity headers | `src/identity.ts` (`SHIM(identity-dev)`) | Local tooling sets `ENABLE_DEV_IDENTITY=true`; deployments set `TEAM_DOMAIN` + `POLICY_AUD` and otherwise fail closed. |
| Stub build runner when no Sandbox binding | `src/build-runner/stub-build-runner.ts` (`SHIM(build-runner-stub)`) | Used by tests/in-process smoke/Docker-less dev; live Sandbox builds check out Artifacts source and do not require baked templates. |
| In-memory artifact archive store | `src/built-artifacts/in-memory-artifact-store.ts` (`SHIM(artifact-store-memory)`) | R2-backed `ARTIFACT_ARCHIVES` is the durable prototype path; in-memory is only for Node tests/smoke/binding-absent local runs. |
| Stub deployer | `src/deploy/stub-deployer.ts` + `src/orchestrator/resolve-deployer.ts` (`SHIM(deploy)`) | Retained test/local fallback. Real Workers-for-Platforms deployers for `wfp-assets` and `wfp-worker` run when live WFP config and `CONTROL_PLANE_API_TOKEN` are present. |
| Stub D1 provisioner when no live WFP config | `src/orchestrator/provisioners/d1.ts` (`SHIM(deploy-d1)`) | Used by tests/in-process smoke/unconfigured dev; the live `CloudflareD1Provisioner` (D1 create-database API) runs when live WFP config is present. |
| Stub D1 migration applier when no live WFP config | `src/orchestrator/apply-migrations.ts` (`SHIM(deploy-d1-migrations)`) | Used by tests/in-process smoke/unconfigured dev; the live applier reads artifact-carried migrations and applies them through the D1 REST API when live WFP config is present. |
| In-memory shared-store fallback | `src/persistence/resolve-repository.ts` (`SHIM(store-fallback)`) | Defensive only; real Worker runs should use the `CONTROL_PLANE_STORE` Durable Object. |
| Smoke binding doubles (Workflow/DO) | `smoke/control-plane.smoke.ts` | Not for production; `smoke:live` exercises real bindings. |

## Gaps

Known boundaries that are deliberately incomplete in the prototype:

- **Promotion + deploy run inside the build Workflow** (`builds/promotion-phase.ts`)
  after human approval, rather than being a distinct module triggered by build
  completion. The Deploy module exists as a port with WFP adapters, but it is not
  yet its own independently deployed service.
- **Subdomain app routing is implemented (#16).** Deployed apps are served at
  `<slug>.apps.example.com` via the app-router, which resolves the slug from the
  request hostname through the control-plane app directory. The proxied wildcard
  CNAME and ACM coverage for `*.apps.example.com` are provisioned (see
  `docs/deployment.md`).
- **Build-session WebSockets use the Agents SDK state protocol only when a
  public control-plane origin is configured.** The HTTP snapshot
  (`getBuildSessionSnapshot`) remains the compatibility read path for local and
  service-binding-only clients.
- **The shared store is a single Durable Object.** The fetch handler and the
  Workflow read/write one cross-isolate store via the
  `ControlPlaneStoreObject` shared-store DO, now backed by the DO's embedded
  SQLite (`src/persistence/sqlite-repository.ts`) so records survive isolate
  eviction. Still prototype-grade: a single global instance (no per-tenant
  sharding), no retention/pruning, and no production datastore (the Hyperdrive +
  PlanetScale adapter) behind the same async `ControlPlaneRepository` port.
