# Built output is persisted through an ArtifactStore

## Status

Accepted.

## Context

ADR-0001 selects Workers for Platforms as the serving target, but the governed
build pipeline only produced an `ArtifactIdentity`: source coordinates plus a
`manifestHash`. The built `dist/` bytes lived inside the build sandbox and were
destroyed when the sandbox was cleaned up.

That is not enough for a real deployer. Deployment, rollback, and redeploy need
the immutable built bytes to outlive the sandbox and Workflow step boundaries.
Cloudflare Workflow step results are checkpointed, so artifact bytes should not be
returned through `executeBuild` or passed through `waitForEvent`.

## Decision

Add an `ArtifactStore` port for built artifact archives.

The build phase archives the output directory while the sandbox is still alive,
persists the archive to `ArtifactStore` keyed by `manifestHash`, and returns only
the `ArtifactIdentity`. The promotion/deploy phase receives the identity and the
deployer reads the archive from `ArtifactStore`.

Use R2 as the durable prototype adapter, with an in-memory adapter for Node tests
and smoke. Keep `BuildRunner` execution-only and `Deployer` serving-only; neither
port owns both execution and storage credentials.

## Consequences

- A successful `AppVersion` can survive deploy failure because its bytes have
  already been persisted outside the sandbox.
- Rollback/redeploy can read a prior version's archive by content address.
- Workflow checkpoints stay small and serializable.
- The R2 adapter is a prototype seam; Cloudflare Artifacts can replace it later
  behind the same port when built output storage is available there.
- The in-memory fallback is only for local prototype execution in a single
  isolate. Real Worker runs should configure the R2 binding before relying on the
  deploy path.
