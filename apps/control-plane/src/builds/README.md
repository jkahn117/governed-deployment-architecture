# Builds Capability

Owns canonical build intake, Workflow handoff, build execution, promotion, and
terminal build state handling.

## Entry Modules

- `direct-artifacts-push.ts` validates direct Artifacts push events, enforces
  deploy-branch rejection, attributes the system actor, and claims one
  canonical BuildAttempt (ADR-0009).
- `workflow-manager.ts` is the manager facade for native Workflow approval,
  status, and termination.
- `enqueue-build.ts` atomically claims the source-keyed BuildAttempt and opens
  the live session owned by the native Workflow instance.
- `runtime.ts` resolves per-step Workflow dependencies without caching them across
  Workflow checkpoints.
- `canonical-build-workflow.ts` owns official CI runner sequencing and retained
  review-sandbox handoff.
- `build-phase.ts` owns durable source policy, artifact validation/custody, and
  preview readiness around those runners.
- `promotion-phase.ts` runs human-approved promotion, D1 side effects, deploy, and
  deployment record writes.

## State Helpers

- `build-event-writer.ts` keeps repository progress events and the live
  BuildSessionObject stream in sync.
- `terminal-failure.ts` owns terminal failure writes and sandbox cleanup.

## Policy Gates

- Artifacts pushes call source-change policy in `build-phase.ts` after the
  source-inspection runner reports changed paths.
- Promotion calls `evaluateBuildPromotionPolicy` in `promotion-phase.ts`.

## Does Not Own

- Persistence-backed shared store state; see `../platforms/repository/`.
- CI command and retained-review adapters; see `../platforms/ci/`.
- Deploy adapters; see `../platforms/deploy/`.
