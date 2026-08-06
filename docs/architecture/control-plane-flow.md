# Control Plane Flow And Dependencies

This document describes the control-plane dependency shape, request flow, and
policy boundaries for the prototype.

## Package Roles

- `@gda/contracts` owns shared Zod schemas and inferred TypeScript types for
  domain records and API payloads.
- `@gda/template-registry` owns the platform-supported template catalog and
  template version metadata.
- `@gda/policy` owns pure allow/deny policy and quota evaluation.
- `apps/control-plane` owns HTTP handlers, MCP adapters, authentication,
  persistence, Cloudflare service calls, and durable side effects.

Dependency direction should stay one-way:

```text
apps/control-plane
  -> @gda/contracts
  -> @gda/template-registry
  -> @gda/policy

@gda/template-registry -> @gda/contracts
@gda/policy            -> @gda/contracts
```

`@gda/policy` should not import the control plane, database package, Wrangler
configuration, Cloudflare bindings, or runtime service clients.

## Identity and Authentication

Callers never assert their own tenant or actor in the request body. Identity is
resolved once, at the request boundary, by the auth middleware mounted on every
`/operations/*` route (`apps/control-plane/src/http/auth.ts` +
`identity.ts`). Handlers then read the trusted caller via `getCaller(context)`.

- **Access mode (deployed):** when `TEAM_DOMAIN` and `POLICY_AUD` are configured,
  the middleware verifies the Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`)
  against the team's JWKS (checking issuer and audience) and derives identity from
  the verified claims. Missing or invalid tokens are rejected before any service
  runs.
- **Dev mode (local/test):** local tooling explicitly sets
  `ENABLE_DEV_IDENTITY=true`; identity then comes from `x-gda-tenant-id` /
  `x-gda-actor-id` headers, defaulting to a fixed prototype identity. Other
  missing or incomplete identity configuration fails closed.

Prototype assumption: a **1:1 relationship between a human user and a tenant**, so
a verified user subject deterministically yields both the tenant and actor id.
Consequently, request contracts in `@gda/contracts` do **not** include
`tenantId`/`actorId` fields. Two callers reuse this seam without re-asserting
identity: the **MCP** adapter forwards the caller's Access or development headers onto its internal API calls. The direct Artifacts Workflow trigger has no human caller, so build intake attributes the event to a stable system actor.

## Request Flow

For write operations, the control plane should follow the same sequence:

1. Resolve the caller (tenant/actor) via the auth middleware; reject if it cannot
   be authenticated.
2. Validate the request payload with `@gda/contracts` schemas.
3. Load current app, template, quota, and usage state from persistence.
4. Resolve template metadata from `@gda/template-registry`.
5. Call the relevant `@gda/policy` evaluator.
6. Persist the returned `PolicyDecision` for audit.
7. Stop immediately when the decision is `deny`.
8. Perform the requested side effect only after an `allow` decision.
9. Persist the resulting domain record and return a contract-shaped response.

Policy functions return decisions only. They do not perform side effects.

## Operation Mapping

### `listTemplates`

- Requires an authenticated caller (tenant context comes from the middleware, not
  the body).
- Return the catalog from `@gda/template-registry`.
- No policy call is required for the first prototype pass because it is read-only.

### `createApp`

- Validate `createAppRequestSchema`.
- Resolve the requested template and version.
- Load tenant app count and quota limits.
- Call `evaluateCreateAppPolicy`.
- On allow, create the `App` record with no source repository yet.

### `getAppDeploymentInstructions`

- Validate `getAppDeploymentInstructionsRequestSchema`.
- Load the app and latest deployment.
- Return whether source repository preparation is needed.
- This operation is read-oriented; future versions may add policy if template or
  tenant visibility becomes more complex.

### `prepareSourceRepository`

- Validate `prepareSourceRepositoryRequestSchema`.
- Load the app, template, and template version.
- Call `evaluatePrepareSourceRepositoryPolicy`.
- On allow, create or resolve the Artifacts source repository, initialize the
  template baseline if needed, and issue a short-lived Git credential.

### Artifacts Push Event

- A namespace-wide Artifacts trigger starts the canonical Workflow directly.
- Ignore non-deploy-branch refs before creating build records.
- Load the app, template, template version, quota limits, and source usage.
- Call `evaluateSourceChangePolicy` with changed paths and repository size when
  that metadata is available.
- On allow, atomically claim the canonical `BuildAttempt` for the running Workflow
  instance and resolve the build session.

### Build Promotion

- Workflow runs the canonical build, stores the built archive through
  `ArtifactStore`, and serves a preview.
- The Workflow waits for a `build-approved` event from `approveBuild`; timeout
  marks the build failed and cleans up the sandbox.
- `approveBuild` validates the build belongs to the caller's tenant and sends the
  approval event to the Workflow. It must be called by a verified human actor, not
  by an LLM tool asserting identity.
- After approval, validate source against the template contract and use the
  produced artifact identity for promotion facts.
- Load quota usage for retained versions, deployments, audit events, artifact
  size, and build duration.
- Call `evaluateBuildPromotionPolicy`. This includes per-capability entitlement
  checks (ADR-0005): every capability declared on the app's template must be in
  `supportedCapabilities` or the whole promotion is denied.
- On allow, create the immutable `AppVersion`, run the capability provisioner
  loop (`orchestrator/provisioners/` — D1 and AI gateway today), call the Deploy
  module through the `Deployer` port, purge the route-resolution cache
  (ADR-0006), and record an active or failed production `Deployment`.

## Template Policy Boundary

The policy package exposes generic operation-level evaluators, while
template-specific source and artifact boundaries come from the selected
`TemplateVersion` metadata in `@gda/template-registry`.

Current template enforcement:

- Tenants may edit only the template's declared `editablePaths`: `app/`,
  `components/`, and `public/` for `static-app-starter`; `src/` and
  `migrations/` for `worker-app-starter`.
- Tenant changes outside editable paths are denied. Real Artifacts push events do
  not carry changed paths, so event-driven builds enforce this after checkout by
  diffing `before..after` in the Sandbox runner.
- `package.json`, dependency changes, `wrangler.jsonc`, custom deploy wiring, and
  tenant-defined build commands remain unsupported.
- Canonical builds must use the template-declared `pnpm run build` command and
  `dist` output directory.
- The produced `dist` tree must satisfy the template's `artifactContract` before archive or deploy: the static/content starter requires Vinext's `server/index.js` runtime and client assets, while worker apps require `_worker.js`, `index.html`, and carried migration files.
- Only the app deploy branch can trigger build orchestration.
- Successful builds become preview-ready. A verified human approval is required
  before build-promotion policy can create the `AppVersion` and deploy to the
  single `production` target.

## Service Extraction

Policy is intentionally implemented as an imported library for the prototype. A
separate policy service would add network, deployment, and versioning overhead
before the control-plane boundaries are proven.

Future extraction is possible if multiple independently deployed services need a
shared policy authority. If that happens, the library API should become the
service contract rather than duplicating rules in each caller.
