# AI capability: governed LLM access for tenant apps (Bucket B)

## Status

Accepted. Implemented: `apps/ai-gatekeeper` Worker with `AiGatekeeperEntrypoint` (RPC `run`/`initQuota`/`getUsage`) and `AiQuotaObject` DO, `orchestrator/provisioners/ai-gateway.ts`, `service` binding injection with `props: { appId }`, `"ai"` in `supportedCapabilities`, `aiRequestCount` quota dimension, and `worker-app-starter` template declares `capabilities: ["d1", "ai"]`.

## Context

ADR-0005 introduced the generalized capability-grant model and identified
governed AI/LLM access (Bucket B) as the first new capability to implement
after the model itself landed. This ADR specifies the implementation.

The goal is to let a tenant app call an LLM at runtime through a
platform-owned binding — `env.AI` — while the platform enforces which models
are available and how much usage a tenant can consume. Observability (who
called what model, how often) must be visible to the platform; tenants see
their own quota usage in the dashboard.

The constraint that shapes everything: the platform owns `wrangler.jsonc` for
every tenant app. It can inject whatever bindings it chooses at deploy time.
The tenant's editable surface is `src/` and `migrations/` only.

## Decision

Implement the AI capability using a **single shared gatekeeper Worker**
(`ai-gatekeeper`) that wraps the platform's Workers AI binding and AI Gateway.
Every tenant app granted the `"ai"` capability receives one platform-injected
binding: a service binding to the gatekeeper (`env.AI`) with `props: { appId }`
set by the platform. No `AI_APP_ID` variable, per-tenant AI Gateway, or direct
Workers AI binding is provisioned.

### 1. Why a gatekeeper Worker instead of a direct Workers AI binding

A direct Workers AI binding injected into the tenant Worker would give the
tenant unrestricted access to all models and no per-app quota enforcement. The
platform would have no intercept point for:

- enforcing a platform-defined model allowlist
- tracking per-app request counts for the quota widget
- forwarding per-request metadata (`appId`, `tenantId`) to AI Gateway for
  observability

A gatekeeper Worker is the intercept point. The tenant calls `env.AI.run(...)`;
the platform's Worker executes; quota and routing decisions happen there before
anything reaches the model.

### 2. Why a service binding, not an HTTP binding

The tenant's `env.AI` is a Workers service binding (RPC), not an HTTP fetch
to a public URL. This means:

- The call never leaves Cloudflare's network.
- No auth token is needed; the binding itself is the capability.
- The call is lower-latency than an HTTP round-trip.
- The gatekeeper's RPC interface can be strongly typed and validated without
  HTTP parsing overhead.

### 3. Caller identity: `ctx.props` on the service binding

The Workers RPC system does not expose caller script name or identity to the
callee. The gatekeeper cannot self-discover which app is calling via any
runtime introspection.

The platform uses `ctx.props` — a platform-authenticated per-binding property
object — to carry the `appId` to the gatekeeper. `ctx.props` is the right
mechanism here for three reasons:

1. **Platform-owned, not tenant-visible.** `ctx.props` is declared in
   `wrangler.jsonc` on the service binding, which the platform owns entirely.
   Tenant code lives in `src/` only; there is no way for a tenant to read,
   override, or spoof `ctx.props` values set by the platform.
2. **Authenticated by the Workers runtime.** From the docs: "The Workers
   platform is designed to ensure that `ctx.props` can only be set by someone
   who has permission to edit and deploy the worker to which it is being
   delivered." The gatekeeper can trust `this.ctx.props.appId` without
   cryptographic verification or secret keys — the runtime guarantees its
   authenticity.
3. **No tenant-facing identity surface.** Alternatives such as a plain text
   env var (`AI_APP_ID`) or passing `appId` as an explicit RPC argument both
   require the tenant's generated code to handle the value. `ctx.props` keeps
   identity entirely out of `src/` — the tenant's call is simply
   `env.AI.run(model, input)` with no awareness of how identity is conveyed.

The platform sets `props: { appId: "<app.id>" }` on the `AI` service binding
declaration in the tenant's `wrangler.jsonc` at deploy time. The gatekeeper
reads `this.ctx.props.appId` on every call — authenticated by the platform
and never accessible to tenant code.

The tenant's call surface is simply:

```ts
// env.AI is platform-injected. Call it directly; no identity argument needed.
const result = await env.AI.run(model, input);
```

The gatekeeper's RPC method signature:

```ts
// appId is read from this.ctx.props.appId, not from caller arguments.
run(model: string, input: unknown): Promise<unknown>
```

### 4. Model allowlist: platform-level, not per-app

Models are a flat platform-level allowlist defined as a constant in the
gatekeeper Worker. Every tenant app granted `"ai"` gets access to the same
set of models. This is the simplest policy that is still enforceable:

- No per-tenant configuration to manage.
- A model not on the list is rejected by the gatekeeper before the AI binding
  is called (early, cheap rejection).
- Expanding the allowlist is a gatekeeper redeploy, not a per-tenant change.

The allowlist is exported from a `models.ts` module in the gatekeeper package
and documented in the tenant-facing skill so the LLM knows which models to
use.

The implemented prototype allowlist starts with:

- `@cf/meta/llama-3.1-8b-instruct-fast`

This list is the tenant-visible answer to "which models are available". Tenant
apps cannot discover or use models outside this list through the governed
binding.

Per-tenant or per-template model grants are explicitly deferred — the
capability-grant `resourceRef` field (ADR-0005 section 2) can carry a
model-allowlist override in a future iteration without changing the gatekeeper
interface.

### 5. Quota: per-app request count, enforced in a Durable Object

The gatekeeper enforces per-app request count using a Durable Object counter
keyed on `appId`. Request count is chosen over token count because:

- Token counting requires parsing the AI Gateway response body on every call —
  latency and complexity cost not justified for a prototype.
- Request count is enough to demonstrate quota enforcement and surface it in
  the dashboard widget.

The upgrade path to token-based quota is: change the counter increment from
`1` to the token count parsed from the response, with no interface change to
the quota dimension or the widget. Document the upgrade path in a comment.

The DO counter (`AiQuotaObject`) lives in the gatekeeper Worker (`apps/ai-gatekeeper/`).
It is keyed by `appId` (one DO instance per app). On each `run` call:

1. Load the counter for `appId`.
2. Compare against the provisioned limit (stored on the DO or passed from the
   provisioner — see section 7).
3. Deny with a structured error if at or above limit.
4. Increment and proceed.

The limit is written to the DO by the provisioner at grant time (section 7).
The current count is readable via a `getUsage(appId)` method on the gatekeeper,
called by the control-plane's quota-usage operation to populate the dashboard
widget.

### 6. AI Gateway: observability, not enforcement

The gatekeeper Worker has its own Workers AI binding (`env.WORKERS_AI`) and
routes through one platform-owned AI Gateway instance. The gateway id is read
from the gatekeeper Worker var `AI_GATEWAY_ID`; if the var is absent or blank,
the gatekeeper uses Cloudflare AI Gateway's `default` gateway. Every forwarded
request carries `appId` and `tenantId` as AI Gateway custom metadata. This gives
the platform:

- Per-app model usage visibility in the AI Gateway dashboard.
- A secondary cost-cap safety net (one or two coarse gateway-level spend
  limits: e.g. a global per-day cap).

AI Gateway is **not** the primary quota enforcement point. ADR-0005 section 6
documents why: AI Gateway supports at most 20 spend-limit rules per gateway,
insufficient for per-app enforcement at any real tenant count. The DO counter
(section 5) is the enforcement gate; AI Gateway is the observability layer.

### 7. Provisioner: `orchestrator/provisioners/ai-gateway.ts`

The provisioner implements the `CapabilityProvisioner` port from ADR-0005
section 3. On first promotion for an app that declares `capabilities: ["ai"]`:

1. Calls `getAiGatekeeperBinding(env)` to get the gatekeeper Worker's service
   binding.
2. Calls `gatekeeper.initQuota(appId, tenantId, defaultAiRequestLimit)` to write
   the initial limit and tenant metadata to the `AiQuotaObject` DO for this app.
3. Returns `{ resourceRef: appId }` — the app's own id is the opaque
   identifier. No new resource is provisioned; the DO is the only state.

`defaultAiRequestLimit` comes from `config.ts` alongside the existing
`prototypeQuotaLimits`. It is a prototype constant, not a per-tenant plan
value (the entitlement data model is out of scope, per ADR-0005 open
questions).

If `initQuota` is called again (e.g. re-promotion after a grant reset), it is
idempotent: it resets the limit to the current default without touching the
existing counter. Document this clearly — resetting the limit is not the same
as resetting usage (that requires an explicit operator action).

### 8. Binding injection: `deploy/wfp-worker-deployer.ts`

Add one new binding type to the `WfpWorkerBinding` union:

- `{ type: "service"; name: string; service: string; entrypoint: string; props: Record<string, unknown> }` — the `env.AI` service binding pointing at the gatekeeper Worker's script name and RPC entrypoint, with `props: { appId }` carrying the platform-authenticated app identity (section 3).

The binding-injection loop already iterates `app.capabilityGrants`; adding
the `"ai"` case means:

```ts
case "ai":
  bindings.push({
    type: "service",
    name: "AI",
    service: AI_GATEKEEPER_SCRIPT_NAME,
    props: { appId: app.id },
  });
  break;
```

No second binding for `AI_APP_ID` is needed — identity flows through
`ctx.props` on the service binding itself, invisible to tenant code.

`AI_GATEKEEPER_SCRIPT_NAME` is a constant (`"gda-ai-gatekeeper"`) in a new
`ai-gatekeeper-identity.ts` module under `deploy/`, mirroring
`wfp-serving-identity.ts`.

### 9. Policy: `"ai"` added to `supportedCapabilities`

Add `"ai"` to the `supportedCapabilities` array in `packages/policy/src/index.ts`.
This lifts the `SHIM(capability-entitlement)` placeholder for this capability:
the `"ai"` capability is now a real supported capability, unconditionally
available to all tenants (no plan-gating in the prototype). The SHIM comment
remains accurate for any capability not yet in the list.

No new policy evaluator is needed — `evaluateCapabilityEntitlement` already
checks the allowlist and the all-or-nothing promotion deny logic is already
wired.

### 10. Quota widget (`getTenantQuotaUsageResponse`)

Add `aiRequestCount` to `getTenantQuotaUsageResponseSchema` in
`packages/contracts/src/index.ts`, using the same `quotaUsageDimensionSchema`
shape as `appCount` and `deploymentCount`:

```ts
aiRequestCount: quotaUsageDimensionSchema.optional();
```

Optional because the field is only present for tenants who have at least one
app with an `"ai"` capability grant. The control-plane's quota-usage handler
queries the gatekeeper's `getUsage` for each AI-granted app and sums across
apps for the tenant-level view.

### 11. Template

Add a new template version (or a new template `worker-app-with-ai`) with
`capabilities: ["ai"]`. For the prototype, a new template is cleaner than
mutating `worker-app-starter`'s existing version: it keeps the existing
demo unaffected by the entitlement check and makes the AI capability opt-in
at template selection time. The template's starter `src/index.ts` includes a
commented example of calling `env.AI.run(...)` and a typed `Env` interface
that documents `AI` only. No identity binding is exposed to tenant code.

### 12. Skill guidance

Add a section to the `worker-app-building` skill:

> **AI inference:** call `env.AI.run(model, input)` where
> `model` is one of the platform-allowed models (listed below). Do not import
> a third-party model SDK or add an API key — the binding is platform-provided.
> `env.AI` is declared in `Env` and injected at deploy time; do not add it to
> `wrangler.jsonc`. App identity is carried by platform-owned service-binding
> `ctx.props`, not by tenant code.

## Practical plan (sequencing)

1. **Contracts** — add `"ai"` to `capabilityKindSchema`; add `aiRequestCount`
   to `getTenantQuotaUsageResponseSchema`.
2. **Policy** — add `"ai"` to `supportedCapabilities`.
3. **Gatekeeper Worker** (`apps/ai-gatekeeper/`) — new package. `AiQuotaObject`
   DO, `AiGatekeeperEntrypoint` WorkerEntrypoint (`run`, `initQuota`,
   `getUsage`), platform model allowlist, `wrangler.jsonc` with Workers AI
   binding, AI Gateway route, and DO migration.
4. **Provisioner** (`orchestrator/provisioners/ai-gateway.ts`) — implements
   `CapabilityProvisioner`, calls `initQuota` on the gatekeeper DO.
5. **Binding injection** — `service` union member in `WfpWorkerBinding`; `"ai"`
   case in the binding loop sets `props: { appId }`.
6. **Quota widget** — control-plane quota-usage handler queries gatekeeper
   `getUsage`; dashboard surfaces `aiRequestCount`.
7. **Template** — new template variant with `capabilities: ["ai"]`, starter
   code with typed `Env` and example call.
8. **Skill** — add AI inference section to `worker-app-building`.

## Out of scope

- Per-tenant or per-template model allowlists (platform-level list only).
- Token-based quota (request count only; upgrade path documented in comments).
- Plan-gated AI entitlement (unconditionally available; entitlement data model
  is an ADR-0005 open question).
- Credential rotation without redeploy.
- Tenant-visible quota reset (operator action, no UI path in the prototype).
- AI Gateway virtual keys per app (one shared gateway, per-app metadata only).

## Open questions

- **Gatekeeper script name constant:** `"gda-ai-gatekeeper"` assumed. Confirm
  against the deployment runbook naming convention before implementing step 3.
- **`props` in WFP upload-worker API:** verified in the implemented vertical
  slice as the only identity path. If a live WFP smoke later proves the upload
  API rejects `props` on `service` bindings, stop and revise this ADR rather
  than silently adding an `AI_APP_ID` fallback.

## Consequences

- A tenant app with `capabilities: ["ai"]` gets `env.AI` injected by the
  platform. The tenant's generated code calls `env.AI.run(model, input)` with
  no identity argument — `appId` flows through `ctx.props` on the binding,
  invisible to tenant code and authenticated by the platform.
- The gatekeeper Worker is a new runtime dependency of every AI-capable tenant
  app. Its availability is in the critical path for those apps' AI calls.
  A gatekeeper outage degrades AI inference but does not affect non-AI requests.
- Adding a second capability after `"ai"` follows the same pattern: one
  provisioner, one binding-loop case, one quota dimension. The model does not
  need to change.
- The `SHIM(capability-entitlement)` comment in `@gda/policy` remains accurate
  as a description of the entitlement data model gap; it is not removed by this
  ADR, only narrowed (AI is now a real supported capability, not a placeholder).
