# Direct Artifacts-to-CI Workflow delivery and canonical build ownership

## Status

Accepted.

## Context

ADR-0004 established per-app Artifacts repositories forked from platform-owned golden repositories, Git push as the sole canonical build trigger, exact checkout of the pushed commit, and source-change policy enforcement after checkout. It selected per-repository Artifacts Event Subscriptions delivering push events through a Queue to a canonical Workers Workflow.

Cloudflare now supports direct `cf.artifacts.repo.pushed` triggers into Workflows. Primary-source research and disposable live validation established that a matching push can directly create a Workflow instance with repository, ref, and before/after commit coordinates. A native instance can be addressed for event delivery and termination.

The direct integration does not supply the governed deployment contract by itself. Public documentation does not guarantee initial-event deduplication, ordering, or delivery behavior. Trigger configuration does not enforce an app's deploy branch, Git author and committer fields are not authenticated identity, and CI runner snapshots are not durable deployable artifact identity.

The Queue path can therefore be removed only if the target preserves the control plane's governance and durable ownership boundaries.

## Decision

### 1. Deliver Artifacts pushes directly to one canonical CI Workflow

Use one namespace-wide `cf.artifacts.repo.pushed` trigger to start the canonical CI Workflow directly. This replaces the per-repository Event Subscription and Queue mechanism selected by ADR-0004.

The Workflow resolves the repository to a managed, active app and enforces the configured deploy branch before checkout or tenant-controlled execution. Pushes for unmanaged repositories, archived apps, or non-deploy branches do not become canonical builds.

Git push remains the sole canonical build trigger. No second deploy-start operation is introduced.

### 2. Keep canonical identity and durable truth in the control plane

A control-plane `BuildAttempt`, keyed by app, deploy branch, and pushed commit, remains the canonical build identity.

The control plane atomically creates or recovers that identity before checkout or tenant execution. If more than one native Workflow instance starts for the same source, only the durable-claim winner continues.

The native Workflow instance ID is an operational handle for correlation, approval, cancellation, and cleanup. It does not replace `BuildAttempt` or become application-level identity.

The control plane remains authoritative for source-to-app and tenant mapping, policy, build and version records, authenticated approval, promotion, deployment, cancellation, and tenant-facing observability. Native state and logs are operational evidence, not durable governance truth.

### 3. Assign orchestration and execution to the CI Workflow

The CI Workflow owns durable orchestration, including retries, build-stage coordination, approval waiting, promotion invocation, failure handling, and terminal cleanup.

CI runners own exact checkout, platform-overlay application, source inspection, dependency installation, build execution, and manifest production. Checkout uses the immutable commit from the push event rather than the current branch head.

The final runner snapshot is restored into one retained review sandbox that exposes output facts and archive bytes to control-plane validation and storage services, hosts the preview, and remains alive for the bounded approval window. Snapshots and the review sandbox remain execution state and receive no direct durable-storage authority.

### 4. Preserve the post-checkout policy boundary

Source-change policy remains a control-plane decision evaluated from the checked-out source and persisted before any tenant-controlled command runs. Direct payload and Git metadata do not substitute for that boundary. A denial terminates the build before tenant installation or build commands.

This preserves ADR-0004's relocation of source-change enforcement to the post-checkout build path.

### 5. Preserve control-plane artifact custody

Built output continues to be validated, assigned immutable artifact identity, and persisted through `ArtifactStore` before preview or promotion. Deployment consumes the stored artifact by identity.

Runner snapshots and Workflow state do not replace durable artifact custody. ADR-0002 remains unchanged and authoritative.

### 6. Preserve repository preparation and source semantics

Per-app repositories continue to be prepared lazily by forking platform-owned golden repositories. Source coordinates, template lineage, and baseline commit remain durable control-plane records.

Repository readiness no longer depends on a per-repository Queue subscription. The namespace trigger is platform deployment configuration rather than per-app state.

ADR-0004 remains authoritative for golden-template fork seeding, recorded lineage, lazy preparation, Git push as the sole canonical trigger, exact checkout, and post-checkout source-change policy.

## Alternatives

### Retain Event Subscriptions and Queue delivery

This preserves the current transport but retains per-app subscription lifecycle management, Queue resources, an extra event envelope, and a separate Workflow handoff. Direct triggering removes that plumbing without changing governed source or build meaning.

### Treat each native Workflow instance as canonical

This delegates identity and deduplication to platform behavior for which ordering and duplicate-delivery guarantees are undocumented. It also moves application truth into operational Workflow retention. `BuildAttempt` therefore remains canonical.

### Use runner snapshots as the artifact store

Snapshots support execution handoff and caching but do not satisfy the immutable application artifact contract established by ADR-0002.

### Run Queue and direct triggers concurrently

Two active canonical paths can independently execute the same push and create divergent policy, audit, or deployment outcomes. Migration may preserve the old path dormant for reversal, but only one path actively receives pushes.

## Consequences

- Per-repository Event Subscription and Queue plumbing can be retired after governed validation.
- Repository preparation no longer requires per-app event-delivery configuration.
- Every matching namespace push may start a native instance, including pushes later rejected by repository or branch policy.
- Duplicate instances may consume limited orchestration before the durable claim identifies the winner, but they cannot reach checkout or tenant execution.
- Approval and cancellation rely operationally on the persisted native instance ID while control-plane records remain canonical.
- Native diagnostics serve operators; durable records continue to serve governance and tenant observability.
- Git author and committer metadata remain untrusted. Human approval continues through the control-plane identity boundary.
- CI execution receives only credentials required for its responsibility. Deployment and durable storage authority remain behind control-plane boundaries.
- Executable application rollback remains a pre-existing gap. This decision preserves prior versions, archives, deployment history, and deployer inputs but claims no rollback support.
- Delivery retry, duplication, ordering, and backpressure semantics remain undocumented. Correctness does not depend on stronger guarantees.

## Validation

Primary-source research established direct Artifacts-to-Workflow triggers, source coordinates, CI runner composition, standard Workflow controls, and the absence of documented branch filtering, delivery deduplication, ordering, authenticated pusher identity, or durable artifact publication.

A disposable live validation on 2026-08-04 observed:

- Pushes to the default and a feature branch directly created Workflow instances.
- The payload contained namespace, repository, ref, and exact before/after commits.
- Event identity matched the current native instance ID in the tested configuration.
- A waiting event-triggered instance could receive an event.
- Another instance could be terminated by native instance ID.

These observations validate the integration boundary, not undocumented delivery guarantees.

Implementation acceptance requires direct push through governed build, approval, artifact storage, and deployment without Queue activity; rejection before checkout for non-deploy or unmanaged events; atomic duplicate claiming; exact checkout; policy denial before tenant execution; archive-before-preview ordering; and durable cleanup on approval, cancellation, failure, and completion.

## Supersession Relationship

This ADR supersedes only ADR-0004 section 2, "Drive builds from real Artifacts `pushed` events," where it selects per-repository Event Subscriptions and Queue delivery. It also replaces Queue-specific readiness and mock-path consequences that follow from that mechanism.

ADR-0004 remains authoritative for golden-repository forks, lineage, lazy preparation, Git push as the sole canonical trigger, exact checkout, and post-checkout source-change policy.

ADR-0002 remains unchanged and authoritative for durable custody of built output through `ArtifactStore`.

The complete target and migration sequence is specified in the CI Workflows Migration planning artifacts under `.scratch/ci-workflows-migration/` (disposable after implementation).
