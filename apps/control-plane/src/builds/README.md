# Builds Capability

Owns canonical build intake, Workflow handoff, build execution, promotion, and
terminal build state handling.

## Entry Modules

- `start-build.ts` handles the simulated source push operation and synchronous
  source-change policy gate.
- `artifacts-push-queue.ts` handles real and mock Artifacts push queue messages.
- `enqueue-build.ts` persists queued build lifecycle state and creates the
  canonical-build Workflow instance.
- `runtime.ts` resolves per-step Workflow dependencies without caching them across
  Workflow checkpoints.
- `build-phase.ts` runs checkout, build stages, artifact validation/archive, and
  preview readiness.
- `promotion-phase.ts` runs human-approved promotion, D1 side effects, deploy, and
  deployment record writes.

## State Helpers

- `build-event-writer.ts` keeps repository progress events and the live
  BuildSessionObject stream in sync.
- `terminal-failure.ts` owns terminal failure writes and sandbox cleanup.
- `source-selection.ts` chooses template-baseline vs. Artifacts checkout source.

## Policy Gates

- Simulated pushes call `evaluateSourceChangePolicy` in `start-build.ts`.
- Real Artifacts pushes call source-change policy from the runner hook in
  `build-phase.ts`, after checkout can provide changed paths.
- Promotion calls `evaluateBuildPromotionPolicy` in `promotion-phase.ts`.

## Does Not Own

- Persistence-backed shared store state; see `../platforms/repository/`.
- Sandbox runner implementations; see `../platforms/build-runner/`.
- Deploy adapters; see `../platforms/deploy/`.
