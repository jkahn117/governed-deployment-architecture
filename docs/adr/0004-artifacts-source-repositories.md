# Artifacts source repositories: fork seeding, event-driven builds, and the source-change boundary

## Status

Accepted. Delivery mechanism in section 2 is superseded by
[ADR-0009](0009-direct-artifacts-to-ci-workflow-delivery.md); other decisions remain.

## Context

Artifacts is now enabled on the account, so the prototype can replace the
placeholders that stood in while it was unavailable. Three seams were shimmed
(`apps/control-plane/README.md` "Shims to replace"):

1. **Source-repo preparation** (`source-repositories.ts`, `SHIM(artifacts)`)
   created an _empty_ repo (or a deterministic local placeholder). It never
   seeded the selected template, so a model/developer cloning the repo found
   nothing to edit.
2. **Push delivery** (`enqueue-mock-artifacts-push.ts`, `builds/artifacts-push-queue.ts`,
   `SHIM(artifacts)`) used a hand-rolled mock event shape because real Artifacts
   push events were not available.
3. **Build source** (`Dockerfile`, `sandbox-build-runner.ts`,
   `SHIM(artifacts-source)`) built the template baseline baked into the runner
   image, so tenant edits pushed to the repo were never actually built.

Two new platform capabilities make the real path possible:

- The Artifacts Workers binding exposes `create`, `get`, `import`, `fork`, and
  repo-handle methods (`createToken`, `log`, `readCommit`, `readTree`).
- Artifacts emits lifecycle events that can be consumed from a Worker through
  Queues event subscriptions. Pushes are repository-level `artifacts.repo` events,
  so the control plane creates the per-repo subscription after each app repository
  is prepared. The push
  event carries `{ ref, before, after, commits[] }` — but **not** the changed
  file paths or repository size that the synchronous source-change policy gate
  in `simulateSourcePush` currently depends on.

## Decision

### 1. Seed per-app repos by forking platform-owned golden template repos

Each supported template has a single platform-owned **golden repository** in
Artifacts (named `template-<templateId>`, e.g. `template-worker-app-starter`)
holding that template's baseline tree. `prepareSourceRepository` creates a new
app repo by `fork()`-ing the golden repo (instead of `create()`-ing an empty
one), so the prepared repo already contains the starter tree a model/developer
can edit.

Forking — rather than importing or pushing — was chosen because:

- It establishes **lineage**: every app repo traces back to its golden template
  repo and the baseline commit it was forked from. We persist that lineage on
  the app's `SourceRepository` record.
- It gives the tenant's first push a real `before` commit (the baseline parent),
  which the build runner needs to diff `before..after` (see decision 3).
- It needs no externally hosted git mirror (unlike `import`) and no in-Worker git
  client (unlike a control-plane push).

The golden repos are produced by a one-time bootstrap step that pushes each
`templates/<id>` tree into Artifacts. This is account-side tooling, not part of
the request path.

### 2. Drive builds from real Artifacts `pushed` events

A Queues event subscription delivers Artifacts `pushed` events from each prepared
repo to the existing `gda-artifacts-push-events` queue. The consumer resolves the
app by the event's `source.namespace` + `source.repoName`, ignores unmanaged repos,
takes the commit from `payload.after` and the ref from `payload.ref`, and hands off
to the same governed build path the mock used.

The mock entry points (`enqueueMockArtifactsPush`, the `simulateSourcePush`
operation, and `mockArtifactsPushEventSchema`) are retained **behind a dev-only
flag** so Node tests and in-process smoke keep working until `smoke:live` proves
the real event path, then they are deleted.

### 3. Move source-change enforcement to the build runner

Because the real `pushed` event omits changed paths, the source-change policy
decision (which paths a tenant may edit) is enforced **after checkout in the
build runner**, not at the synchronous push gate. After cloning the pushed
commit, the runner computes `git diff --name-only <before>..<after>` and the
control plane evaluates `evaluateSourceChangePolicy` against that path set,
recording the decision and failing the build on denial — the same durable
outcome model as any other build-stage failure (the `AppVersion` is not created;
a failed build records the reason).

The mock/explicit `simulateSourcePush` path keeps its synchronous gate (it still
supplies `changedPaths`), so the two paths converge on the same policy function
at different points. Repository-size quota usage, also absent from the event, is
deferred for the event path (marked as a follow-up).

### 4. Real Artifacts checkout in the build runner

The runner's `checkout-source` stage clones the app repo at the pushed commit
using a short-lived **read** token minted by the control plane (the build sandbox
runs tenant code and must not hold account-wide credentials; a repo-scoped,
short-TTL token is the least-privilege fit). The baked-baseline build is removed;
the Dockerfile no longer bakes per-template source, though it may still pre-warm a
dependency cache.

### 5. Keep repository preparation lazy and Git push as the single build trigger

App creation does not create an Artifacts repository. `prepareSourceRepository`
forks the golden repository only when a caller is ready to work with source,
avoiding account resources for apps that are never deployed. Preparation is
idempotent and returns the repository coordinates plus a short-lived credential.

A push to the configured deploy branch is the only canonical build trigger. The
client does not call a second deploy-start operation after pushing; this avoids
two paths that could produce different policy, source identity, or audit results.
Because Queue delivery is asynchronous, the client discovers the resulting build
with `find_build_attempt_by_source` using the app and pushed source identity, then
watches the returned build attempt through its preview and approval states.

## Consequences

- A prepared repo is immediately useful: it contains the starter, and edits
  pushed to it are what actually get built and deployed.
- Apps that never prepare source consume no per-app Artifacts repository, and
  every canonical build remains attributable to one pushed source identity.
- Build lineage is auditable, and a future **template-update propagation** job
  can use the recorded lineage to fan a new golden baseline out to existing app
  repos. Forks are independent (no live upstream link), so propagation is a
  deliberate merge/rebase operation per repo with conflict handling — explicitly
  **deferred**, not implemented here.
- The source-change policy boundary moves from the push gate to the build runner
  for event-driven pushes. This is a deliberate relocation of a policy decision;
  it stays the same `evaluateSourceChangePolicy` function and is still persisted.
- New/remaining prototype seams to keep marked: the golden-repo bootstrap
  tooling, the event-subscription configuration (account-side), the deferred
  repo-size quota for event pushes, and live verification (`smoke:live`) of the
  fork → clone → build path against the real account.
- Until the golden repos are bootstrapped and prepare-time event-subscription
  creation is proven live, the dev-flagged mock path remains the working
  local/test path.
