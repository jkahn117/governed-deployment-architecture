# Built Artifacts Capability

Owns durable storage of built output archives after a canonical build succeeds
and before the serving runtime deploys them.

## Entry Modules

- `artifact-store.ts` defines the ArtifactStore port and content-addressed archive
  key helper.
- `r2-artifact-store.ts` is the durable prototype adapter for Worker runs with an
  `ARTIFACT_ARCHIVES` bucket binding.
- `in-memory-artifact-store.ts` is the local/test shim for Node tests, smoke, and
  binding-absent dev.

## Side Effects

- Build phase writes archive bytes keyed by artifact identity.
- Serving-runtime deployers read archives by artifact identity.

## Does Not Own

- Source repository operations; see `../apps/source-repositories.ts` and
  `../artifacts/artifacts-gateway.ts`.
- Build execution and artifact contract validation; see `../builds/build-phase.ts`.
- Deploy publishing; see `../deploy/`.
