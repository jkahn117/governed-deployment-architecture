# Build Lifecycle Package

`@gda/build-lifecycle` is the pure model of the canonical build lifecycle for the
governed deployment prototype.

It is **not** an orchestrator: it has no side effects and touches no Cloudflare
bindings. It only constructs build-domain records and progress events from facts
the control plane supplies — build attempts, build sessions, stage progress
events, terminal updates, and the Workflow payload/result types. The actual
orchestration (calling the Workflow, persisting records, writing to the Durable
Object, evaluating promotion policy) lives in the control-plane Worker under
`apps/control-plane/src/orchestrator/`.

Because it is pure, both the Workflow entrypoint (Workers runtime) and the Node
test suite import the same factories without needing the Workers runtime.

Public surface — per-stage transition factories the orchestrator composes as a
build actually runs:

- `createQueuedBuildLifecycle` — the initial queued attempt, open build session,
  and queue-build event.
- `createBuildStageProgressEvent` / `createBuildStageFailureEvent` — per-stage
  running/completed and failed progress events.
- `createSuccessfulBuildUpdate` / `createFailedBuildUpdate` — terminal attempt +
  session updates.
- `createPromotionCompletedEvent` — the production promotion progress event.
- `createSourceIdentity` / `createArtifactIdentity` — immutable identity builders
  (the artifact identity carries the runner's real output manifest hash).
- `prototypeCanonicalBuildStages` — the stage vocabulary.
- `CanonicalBuildWorkflowPayload` (the facts the canonical-build Workflow runs a
  build from, including the attributed `actorId`) / `CanonicalBuildWorkflowResult`
  (the terminal build attempt id + status) and the lifecycle types shared with the
  control-plane resource class.

The lowest-level event builder is an internal composition detail, not exported.

Runtime ownership stays in `apps/control-plane/src/` until service boundaries
justify extraction into a separate Worker.
