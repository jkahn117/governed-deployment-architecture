# @gda/control-plane

The control plane is the heart of the governed deployment prototype. It is a
single Cloudflare Worker (Hono) that lets tenants create versioned applications
from platform-owned templates and deploy them, while enforcing policy and quotas
on every governed operation.

> Prototype status: this exercises the control-plane **architecture and flow** end
> to end. Official CI builds, Artifacts source repositories, R2 artifact archives,
> WFP deploy adapters, and worker-app D1 lifecycle are implemented; local tests
> keep deterministic shims for fast execution. See
> [Shims to replace](#shims-to-replace) and [Gaps](#gaps).

## Components

The Worker is split along the architectural seams it models:

| Component                 | Where                             | Responsibility                                                                                                                                                                                     |
| ------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **API**                   | `src/api/`                        | Hono shell, auth middleware, operation registry, health route, and MCP adapter. The shared `@gda/operations` catalog drives HTTP routes and MCP tools.                                             |
| **Operation catalog**     | `@gda/operations`                 | Pure operation contracts, human-only flags, and MCP presentation. The control-plane registry binds each operation id to its handler.                                                               |
| **MCP**                   | `src/api/mcp.ts`                  | Mirrors catalog operations for LLMs while keeping HTTP handlers as the policy source of truth.                                                                                                     |
| **Apps**                  | `src/apps/`                       | App lifecycle: create app, deployment instructions, source-repository preparation, app database queries, and app route lookup.                                                                     |
| **Builds**                | `src/builds/`                     | Direct Artifacts intake, canonical CI Workflow orchestration, post-checkout policy, preview approval, promotion, and live build-session state. The pure lifecycle model is `@gda/build-lifecycle`. |
| **CI and review sandbox** | `src/platforms/ci/`               | Official `CIWorkflow` runner commands plus the narrow retained-review Sandbox adapter. Runtime image: `Dockerfile`.                                                                                |
| **Built Artifacts**       | `src/platforms/artifact-store.ts` | Built-output archive storage. The build phase persists output bytes by artifact identity before Workflow approval; deployers read them back later.                                                 |
| **Deploy Module**         | `src/platforms/deploy/`           | Deployer port called after build-promotion policy passes, with a deterministic test stub and Workers for Platforms adapters.                                                                       |
| **Policy Engine**         | `@gda/policy` (package)           | Pure allow/deny evaluation. Services supply facts and persist the returned decision.                                                                                                               |

Supporting modules: `identity.ts` (caller trust boundary), `api/auth.ts` (auth
and per-request repository-resolution middleware), `bindings.ts` (Cloudflare binding
accessors), `platforms/repository/` (repository port and adapters, backed by
the `ControlPlaneStoreObject` shared-store Durable Object so the fetch handler and
the Workflow share one cross-isolate store), `config.ts` (quota defaults), and
`lib.ts` (generic helpers).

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
CLI sends dev headers. Direct Artifacts intake attributes events to a stable
non-human system actor; Git author and committer fields are not trusted identity.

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
4. `prepareSourceRepository` — provisions the Artifacts repo and returns a
   short-lived credential. The namespace-wide event trigger is deployment state,
   not per-app repository state.
5. A commit produces an Artifacts push event that starts the
   `CanonicalBuildWorkflow` directly. The Workflow rejects unmanaged repositories
   and non-deploy branches before checkout, then checks out the pushed commit,
   evaluates source-change policy from `git diff before..after`, runs the build,
   stores the artifact archive, and serves a preview in its own isolate while
   writing to the shared store.
6. `approveBuild` — human approval event that resumes the Workflow. Promotion
   policy runs, the immutable app version is written, and the Deployer port
   records the production deployment.
7. `findBuildAttemptBySource` / `getBuildSessionSnapshot` /
   `getAppDeploymentInstructions` — poll for build status and the resulting
   deployment.

Builds start only through the namespace-wide direct Artifacts `repo.pushed`
trigger. Unit tests call the direct intake boundary without a second trigger path.

## Running locally

```sh
pnpm --filter @gda/control-plane dev        # wrangler dev (real bindings)
pnpm --filter @gda/control-plane test       # vitest API tests (test/)
pnpm --filter @gda/control-plane typecheck
```

### CI runners (Sandbox + Docker)

`CIWorkflow` runs each build stage inside an isolated Cloudflare Sandbox
container, so `wrangler dev` and `wrangler deploy` require **Docker running
locally** (`docker info` must succeed). The first `wrangler dev` build of the
container image takes a few minutes.

The build runs **asynchronously** in the `CanonicalBuildWorkflow`: a direct
Artifacts push starts the Workflow, which persists the queued lifecycle and drives
source inspection, persisted policy,
install, build, and output inspection through official CI runners. It restores
the final snapshot into one retained review sandbox, stores archive bytes through
the Artifact Store, and serves a preview before waiting for `approveBuild`.
Approval runs build-promotion policy, writes the
immutable app version, calls the Deployer port, writes the production deployment,
and then cleans up the sandbox.

Production workspace snapshots follow the upstream `@cloudflare/ci` contract:
`CiSandbox` stores metadata through `BACKUP_BUCKET` and uses bucket-scoped R2
credentials to transfer archives with presigned URLs. The pipeline does not inject
Cloudflare API credentials into tenant commands; promotion remains behind the
control-plane boundary.

Against `wrangler dev` with Docker, CI and review sandboxes use the real
container. Unit tests exercise the durable CI handoff helpers with focused
doubles; they do not carry a second build-runner implementation.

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
publishes assets-only apps. The stub remains only for tests,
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

These shims let the prototype keep local tests fast while live
Cloudflare services come online. Code shims are marked with `// SHIM(...)`
comments. Some entries are still replacement targets; others are retained
fallbacks for tests, smoke, or unconfigured local development even though the
corresponding live path is already implemented.

| Shim                                                              | Location                                                                                | Replace with                                                                                                                                                             |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Local source-repo placeholder fallback (any remote-binding error) | `src/apps/source-repositories.ts` (`SHIM(artifacts)`)                                   | Remove the fallback; keep the real `env.ARTIFACTS` path once the binding works remotely.                                                                                 |
| Explicit dev-mode identity headers                                | `src/identity.ts` (`SHIM(identity-dev)`)                                                | Local tooling sets `ENABLE_DEV_IDENTITY=true`; deployments set `TEAM_DOMAIN` + `POLICY_AUD` and otherwise fail closed.                                                   |
| In-memory artifact archive store                                  | `src/built-artifacts/in-memory-artifact-store.ts` (`SHIM(artifact-store-memory)`)       | R2-backed `ARTIFACT_ARCHIVES` is the durable prototype path; in-memory is only for Node tests and binding-absent local runs.                                             |
| Stub deployer                                                     | `src/deploy/stub-deployer.ts` + `src/orchestrator/resolve-deployer.ts` (`SHIM(deploy)`) | Retained test/local fallback. Real Workers-for-Platforms deployers for `wfp-assets` and `wfp-worker` run when live WFP config and `CONTROL_PLANE_API_TOKEN` are present. |
| Stub D1 provisioner when no live WFP config                       | `src/orchestrator/provisioners/d1.ts` (`SHIM(deploy-d1)`)                               | Used by tests and unconfigured dev; the live `CloudflareD1Provisioner` (D1 create-database API) runs when live WFP config is present.                                    |
| Stub D1 migration applier when no live WFP config                 | `src/orchestrator/apply-migrations.ts` (`SHIM(deploy-d1-migrations)`)                   | Used by tests and unconfigured dev; the live applier reads artifact-carried migrations and applies them through the D1 REST API when live WFP config is present.         |
| In-memory shared-store fallback                                   | `src/persistence/resolve-repository.ts` (`SHIM(store-fallback)`)                        | Defensive only; real Worker runs should use the `CONTROL_PLANE_STORE` Durable Object.                                                                                    |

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
