# Deploy module uses Workers for Platforms with a shared dispatch namespace

The build pipeline produces a governed `AppVersion` that was never actually
served. We decided to close this gap using Workers for Platforms (WFP) dispatch
namespaces, with the following specific choices made during the design session.

## Artifact mapping: Workers Assets upload, platform-controlled runtime

The Sandbox produces a `dist/` tree (static-app output). Rather than requiring
tenants to provide a compiled Worker script, the platform uploads the asset tree
via the Workers Assets API alongside a minimal, platform-owned Worker handler.
Tenants control asset contents; the platform controls the runtime. This
enforces the governed boundary and matches the static-app-starter template
contract. A future template variant that allows arbitrary Worker code would
require a different upload strategy.

## Namespace topology: one production dispatch namespace

All tenant User Workers live in a shared WFP production dispatch namespace,
following Cloudflare's documented best practice. The prototype can add a separate
staging namespace later when we need safe pre-production routing tests.

Tenant and app isolation are represented by control-plane records, stable script
names, and WFP script tags rather than namespace boundaries. This avoids
redeploying the router Worker whenever a tenant is added, keeps the router
binding static, and matches the platform model where a dispatch namespace is the
container for dynamically uploaded customer Workers.

Script names within the shared namespace should be stable and globally unique,
for example `tenant-${tenantId}-app-${appId}`. The human-facing app slug remains
part of routing and `Deployment.url`, but should not be the only script identity.

## URL shape: subdomain-per-app routing

**Update (#16, 2026-06-23): the path-based shortcut is retired.** Apps are now
served subdomain-per-app at `https://<slug>.apps.example.com/`. The `app-router`
resolves the slug from the request hostname label and serves the full path
through (no `/apps/<slug>` prefix rewrite), which also gives each app real
browser-origin isolation. The zone dependency is resolved: a proxied wildcard
CNAME `*.apps.example.com` → `apps.example.com` plus Advanced Certificate
Manager coverage for `*.apps.example.com` terminate TLS (see
`docs/deployment.md`, "Subdomain Routing"). Preview and deploy now share one
subdomain routing convention. `Deployment.url` reflects the subdomain shape.

The original prototype decision is retained below for history.

---

A dedicated `app-router` Worker handles `/apps/<slug>/*` path-based routing via
the shared dispatch namespace. App URLs take the form
`https://<router>.workers.dev/apps/<slug>/`. This avoids the need for a zone
and wildcard DNS. The `Deployment.url` field is updated to reflect this shape.

**This is a prototype shortcut.** The target URL shape is
`https://<slug>.apps.<platform-domain>` (subdomain per app), which requires a
real zone with a wildcard route pointing to the router Worker. Subdomain routing
is the right production shape; path-based routing is used here solely to avoid
a zone dependency.

**Note on the preview-URL divergence.** A parallel session implemented Sandbox
_preview_ URLs using a configurable wildcard subdomain
(`SANDBOX_PREVIEW_HOSTNAME`). That is a different surface (transient build
previews, not deployed apps) and does not override this decision. The Deploy
module follows the path-based shape above; reconciling preview and deploy onto
a single routing convention is deferred.

## Policy seam: deploy is a side effect of build-promotion

The existing `build-promotion` policy gate authorizes promotion and deployment
together (see `@gda/policy` and `evaluateBuildPromotionPolicy`) after the
preview has been approved. Human approval and policy are separate gates:
`approveBuild` resumes the waiting Workflow, then build-promotion policy decides
whether the immutable `AppVersion` and production `Deployment` may be written.
The `Deployment` record carries a `policyDecisionId` linking it to that decision.

No separate deploy policy gate is added now. A future `deploy` policy dimension
(environment-specific gates, deploy-target restrictions) would be a new policy
operation in `@gda/policy` and a new `PolicyDecision` record, not a change to the
existing promotion gate.

## Dev story: Deployer port + StubDeployer, mirroring BuildRunner

The deploy module is structured as a `Deployer` port (interface in
`src/deploy/deployer.ts`). Today only `StubDeployer` (`SHIM(deploy)`) is wired;
it verifies that the artifact archive exists and returns a synthetic URL without
making API calls. `resolve-deployer.ts` currently always returns the stub.

The planned `WfpDeployer` will call the Cloudflare Workers REST API and should be
imported lazily from `resolve-deployer.ts` once WFP credentials and the shared
production dispatch namespace are provisioned, mirroring the `BuildRunner` /
`resolveBuildRunner` pattern. Node tests and `pnpm smoke` should keep running
against the stub; `smoke:live` can exercise the real adapter only after the
account-side serving resources exist.
