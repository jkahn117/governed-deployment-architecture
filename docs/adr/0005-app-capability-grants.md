# App capability grants: a generalized model for runtime-bound platform resources

## Status

Accepted. Implemented: `capabilityGrants` on `App`, `capabilities` on `TemplateVersion`, `CapabilityProvisioner` port with `provisioners/d1.ts` and `provisioners/ai-gateway.ts`, data-driven binding injection, and per-capability entitlement checks in `evaluateBuildPromotionPolicy`.

## Context

worker-app templates get exactly one platform-provisioned runtime binding today:
D1 (ADR-0003). It is modeled as a single ad hoc optional field on `App`
(`d1DatabaseId`), a dedicated provisioner (`orchestrator/provision-d1.ts`), a
hardcoded conditional in the binding list (`deploy/wfp-worker-deployer.ts`:
`if (input.d1DatabaseId !== undefined) bindings.push({type: "d1", ...})`), and a
hardcoded rule in the `worker-app-building` skill ("the binding name `DB` is the
contract").

While scoping what else tenant apps should be able to reach at runtime (an
LLM-authored app tried to add email support with no governed path to do so),
several more platform-provided capabilities came up as real candidates:

- **Bucket A** — object storage (R2), KV, Queues, Vectorize. These mirror D1's
  shape exactly (platform-owned resource, isolated per app, no external
  identity, quota-only governance) and are treated as structurally solved by
  this ADR — see Consequences.
- **Bucket B** — governed AI/LLM access via Cloudflare AI Gateway. Unlike D1,
  there is no per-app backend resource to provision: the platform runs one
  shared gateway, and per-app identity and quota have to be established a
  different way (see Decision, section 6). This is the next capability
  actually targeted for implementation, after this ADR.
- **Buckets C and D** — pinned-destination outbound (webhooks/notifications)
  and tenant-BYO-credential connectors (Slack, Salesforce, Stripe, ...) need a
  connect/revoke flow closer to a full production gatekeeper pattern.
  Out of scope here; see "Out of scope" below.

The problem this ADR addresses: if each new platform-owned capability is added
the way D1 was — its own `App` field, its own provisioner, its own binding-list
conditional, its own ad hoc audit trail, kill switch, and usage metric — then
audit logging, revoke/pause, and usage/cost accounting get reinvented once per
capability instead of built once. That is invisible at n=1 (D1, today). It stops
being invisible the moment Bucket B is implemented, because at that point
someone has either consciously generalized or silently locked in "copy the D1
shape" as the pattern for every capability after it.

## Decision

Introduce a generalized capability-grant model that every platform-owned
runtime binding — including the existing D1 binding — is expressed through,
instead of one ad hoc field per capability. D1 migrates into this model as the
reference implementation; no new tenant-facing behavior comes from that
migration.

### 1. Declare capabilities on the template

Add `capabilities: CapabilityKind[]` to `TemplateVersion` (`@gda/contracts`),
enumerating which platform-provisioned bindings a template requires (`"d1"`
today; `"ai"` for Bucket B; `"r2" | "kv" | "queue" | "vectorize"` for Bucket A).
`worker-app-starter` starts with `capabilities: ["d1"]` — a refactor of
existing wiring, not new behavior.

### 2. Track grants on the app generically

Replace `App.d1DatabaseId` with `App.capabilityGrants: CapabilityGrant[]`,
where each grant is `{ capability: CapabilityKind, resourceRef: string, status:
"enabled" | "paused", grantedAt: timestamp }`. `resourceRef` is the
capability-specific identifier — this is the one place per-capability
specificity still leaks through deliberately; only the envelope around it
generalizes. It takes one of two shapes, depending on which of two provisioning
patterns the capability falls into (see section 6):

- **Dedicated resource per app** (D1 today; R2/KV/Queues/Vectorize in Bucket
  A): `resourceRef` is the actual Cloudflare resource id (a D1 database id, an
  R2 bucket name, ...), and the binding points directly at that resource.
- **Centralized gatekeeper, shared backend** (AI in Bucket B, and likely most
  future backend-mediated capabilities): there is no per-app Cloudflare
  resource. `resourceRef` is the app's own `id` — identity reaches the
  gatekeeper via `ctx.props` on the service binding (see section 6), not via
  a minted credential. No opaque token needs to be issued or rotated.

### 3. One provisioning contract, one provisioner per capability

Keep a `CapabilityProvisioner` port per capability, nested under a
`provisioners/` directory so the purpose of each file is legible at a glance:
`orchestrator/provisioners/d1.ts` (the existing D1 provisioner, moved and
adapted to the port rather than rewritten) and, later,
`orchestrator/provisioners/ai-gateway.ts`. `promotion-phase.ts` gets a single
loop that provisions every capability the app's template declares, instead of
a hand-wired D1-specific step (and, later, a parallel hand-wired AI-specific
step next to it). "Provisioning" means different things per the two patterns
in section 2 — creating a resource for the dedicated-resource pattern, minting
a credential and a quota record for the centralized-gatekeeper pattern — but
the port signature (`provision(input) -> { resourceRef }`) stays the same.

### 4. One binding-injection seam

`WfpWorkerBinding` in `wfp-worker-deployer.ts` stays a closed union — each
Cloudflare binding type is genuinely different and that does not generalize —
but the loop that builds the bindings array becomes data-driven off
`App.capabilityGrants` instead of today's one-off `d1DatabaseId` conditional.
Adding Bucket B means adding one union member and one provisioner, not a
second copy of the D1 conditional.

### 5. One audit / quota / revoke scaffold

- **Audit**: one record shape (`capability`, `appId`, `tenantId`, `resourceRef`,
  outcome), written the same way regardless of which capability produced it.
- **Revoke/pause**: a status flip on the `CapabilityGrant` (`"paused"`),
  enforced at the binding-injection seam (a paused grant drops out of the next
  deploy's bindings) — one kill-switch mechanism, not one per capability. For
  the centralized-gatekeeper pattern, pausing can also take effect immediately
  (the gatekeeper Worker checks grant status on every call) without waiting for
  a redeploy.
- **Usage/cost**: extend `QuotaUsage` / `QuotaDimensions` (`@gda/contracts`,
  `@gda/policy`) with a generic per-capability usage dimension, following the
  existing "phase-one quota dimensions" pattern in `docs/glossary.md`, instead
  of a bespoke metric per capability.

### 6. Centralized gatekeeper Worker for shared-backend capabilities

Do not provision a dedicated backend instance per app (e.g., one AI Gateway per
tenant). For AI, and for any future capability that brokers access to one
shared backend rather than N dedicated resources, the pattern is:

- The platform deploys **one small Worker per capability** (e.g.
  `ai-gatekeeper`), once, not per app or per tenant. Every app granted that
  capability gets a `service` binding (e.g. `env.AI`) pointing at this single
  shared script — this generalizes the same platform-Worker-as-boundary idea
  ADR-0003 already applies to D1, and mirrors a production Gatekeeper Worker
  pattern (reviewed separately).
- Identity is not self-reported by tenant code. The platform uses `ctx.props`
  on the service binding declaration in the tenant's `wrangler.jsonc` to carry
  `appId` to the gatekeeper — e.g. `props: { appId: "<app.id>" }`. The
  Workers platform guarantees that `ctx.props` can only be set by someone with
  permission to deploy the callee Worker; the gatekeeper can trust
  `this.ctx.props.appId` without cryptographic verification. Tenant code in
  `src/` has no access to `ctx.props` and no way to override it. This is the
  standard identity mechanism for all gatekeeper-pattern capabilities (first
  applied in ADR-0007). The `resourceRef` field on `CapabilityGrant` (section
  2) for gatekeeper capabilities therefore stores `appId` directly — no
  opaque credential needs to be minted or rotated.
- Quota is enforced **inside the gatekeeper Worker**, not solely relied on from
  the shared backend. This matters concretely for AI Gateway: it supports
  request-level custom metadata (up to five string/number/boolean entries) and
  metadata-scoped spend limits, but a gateway supports at most 20 spend-limit
  rules — nowhere near enough for one rule per app at any real tenant count.
  The gatekeeper Worker's own per-app counter (a Durable Object mirroring a
  production per-tenant account object) is therefore the primary enforcement
  point; AI Gateway's own metadata tagging (`appId`/`tenantId` attached to each
  forwarded request) and a small number of coarse, gateway-level spend limits
  are a secondary safety net for cost visibility and analytics, not the
  primary control.
- This generalizes beyond AI: any future capability that brokers a single
  shared backend (rather than provisioning one dedicated resource per app)
  should default to "one gatekeeper Worker, `ctx.props` for per-app identity,
  quota enforced locally" rather than "one backend instance per app," unless
  the backend genuinely supports cheap per-tenant instantiation the way
  D1/R2/KV do.

### 7. Policy gate on capability grants

Today, capability access is not policy-gated at all: any app of
`kind: "worker-app"` gets D1 unconditionally once `evaluateBuildPromotionPolicy`
allows the promotion — there is no separate check for "may this tenant have
this capability." That gap should close as part of this ADR, not be inherited
into Bucket B unexamined.

Extend `evaluateBuildPromotionPolicy` (`@gda/policy`) with additional deny
reasons, one per declared template capability, evaluated against the app's
tenant (e.g., plan/entitlement, or a per-capability quota dimension such as
"AI-enabled app count for tenant"). This stays inside the existing
single-decision-per-promotion model (`packages/policy/src/index.ts`) — a flat
list of reasons, deny if any are present — rather than introducing a separate
capability-specific `PolicyDecision`.

Capability grants are **all-or-nothing per promotion**: if a template declares
a capability the tenant is not entitled to, the whole promotion is denied with
a clear reason, the same way a quota breach denies it today. Partial grants
(deploying with some declared capabilities bound and others silently omitted)
are explicitly not supported — a template's declared capability list is a hard
requirement, not a set of optional extras.

## Practical plan (sequencing)

1. **Resolve the capability model first** — this ADR's deliverable. Land the
   contracts changes (`capabilities` on `TemplateVersion`, `capabilityGrants`
   on `App`), migrate `orchestrator/provision-d1.ts` to
   `orchestrator/provisioners/d1.ts` behind the `CapabilityProvisioner` port,
   migrate the `wfp-worker-deployer.ts` binding loop, add the generic
   audit/usage/revoke scaffold, and extend `evaluateBuildPromotionPolicy` with
   the per-capability entitlement check (section 7). No new tenant-facing
   capability yet — this phase only proves the model against the one
   capability that already exists.
2. **Bucket A plugs in with no further model work.** R2/KV/Queues/Vectorize
   each need their own `provisioners/*.ts` file and binding-union member and
   skill guidance, but ride the scaffolding from step 1 with no new governance
   design. Treated as solved by this ADR, not implemented by it.
3. **Bucket B (AI Gateway) is the first capability built after this ADR**, and
   the real test of the model beyond D1 — specifically the first capability to
   use the centralized-gatekeeper pattern (section 6) instead of the
   dedicated-resource pattern:
   - The platform deploys one shared `ai-gatekeeper` Worker (not one per app or
     tenant) fronting one AI Gateway.
   - `orchestrator/provisioners/ai-gateway.ts` mints a per-app opaque
     credential and a quota record in the gatekeeper's own store — it does not
     create a new AI Gateway or virtual key per app.
   - A new `WfpWorkerBinding` member: a `service` binding to the shared
     `ai-gatekeeper` Worker, with the minted credential injected as an
     accompanying binding value at deploy time.
   - `capabilities: ["ai"]` opt-in on whichever template version wants it
     (a new template variant vs. an addition to `worker-app-starter` is
     an open question, not resolved here), gated by the policy check in
     section 7.
   - Per-app AI spend visibility falls out of the generic quota dimension from
     step 1, backed by the gatekeeper Worker's own per-app counter (not AI
     Gateway's native spend limits, which cap at 20 rules per gateway).
   - A skill addition telling the LLM to call the bound `AI` capability
     instead of reaching for a third-party model API directly — mirrors
     `worker-app-building`'s existing `DB`-binding rule.
4. **Buckets C and D are explicitly deferred.** Pinned-destination outbound and
   tenant-BYO connectors need a connect/revoke flow closer to a full production
   gatekeeper pattern — a heavier addition to this model, not a variant of it.
   Not designed here.

## Out of scope

- Any capability requiring a per-tenant external identity or a connect/OAuth
  flow (Buckets C, D). This ADR only covers platform-owned resources with no
  external account behind them.
- Choosing which template(s) get `"ai"` in step 3 — a product decision, not a
  model decision.

## Open questions

- **Credential issuance/rotation for the centralized-gatekeeper pattern.** The
  per-app `resourceRef` credential injected for AI (section 6) needs a format
  and a rotation story (what happens on suspected leak — does revoke rely on
  the gatekeeper's grant-status check alone, or does the credential itself
  need to be rotatable without a redeploy?). Not resolved here.
- **Per-capability entitlement source.** Section 7 assumes tenants can be
  differentially entitled to capabilities (e.g., AI gated by plan), but the
  prototype has no plan/entitlement concept today — this ADR only adds the
  policy seam, not the entitlement data model behind it.

## Consequences

- `provision-d1.ts` moves to `provisioners/d1.ts` and its call sites change
  shape before any new capability is added: a small, mechanical cost paid
  once. Known touch points from `d1DatabaseId`'s current usage:
  `apps/query-app-database.ts`, `deploy/deployer.ts`,
  `deploy/wfp-worker-deployer.ts`, `builds/promotion-phase.ts`.
- `App`'s schema gains `capabilityGrants` and loses `d1DatabaseId` as a named
  field — a breaking contract change for the prototype's existing D1 wiring,
  not an additive one.
- `evaluateBuildPromotionPolicy` gains per-capability entitlement reasons —
  every existing promotion (D1-only) must still pass once real entitlement data
  exists, or that data model needs a permissive default.
- Implementing Bucket B becomes "write one provisioner, deploy one gatekeeper
  Worker, add one binding member, one skill section" instead of "design a new
  governance model" — the point of sequencing step 1 before step 3. It also
  does not become "provision N AI Gateways" — the centralized-gatekeeper
  pattern in section 6 is a deliberate, cheaper alternative to that.
- Buckets C and D remain unblocked and undesigned; nothing here presupposes
  their shape.
