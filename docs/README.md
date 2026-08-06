# Documentation Index

Active docs stay focused on the current deployment prototype and demo path. Architecture Decision Records under `docs/adr/` capture durable decisions; operational guidance belongs in the runbooks below.

## Runbooks

- [`deployment.md`](deployment.md): Cloudflare account resources, Worker config, secrets, Access Managed OAuth setup, deploy commands, app-router setup, and live smoke.
- [`local-live-test.md`](local-live-test.md): local Worker development and verification workflow.
- [`demo-flow.md`](demo-flow.md): end-user remote MCP flow for model-driven app deployment.

## Model Skills

- [`../skills/`](../skills/): canonical project skills copied into OpenCode or another MCP-capable client for model-driven app building and hosting.

## Architecture References

- [`architecture/control-plane-flow.md`](architecture/control-plane-flow.md): control-plane dependencies, identity, request flow, and policy boundaries.
- [`architecture/build-pipeline.md`](architecture/build-pipeline.md): canonical build stages, platform-owned overlay, artifact contract, preview gate, and promotion.
- [`glossary.md`](glossary.md): shared project terminology.

## Architecture Decisions

- [`adr/0001-deploy-module-workers-for-platforms.md`](adr/0001-deploy-module-workers-for-platforms.md): deploy module target and routing shape.
- [`adr/0002-artifact-store-for-built-output.md`](adr/0002-artifact-store-for-built-output.md): built artifact archive persistence through `ArtifactStore`.
- [`adr/0003-worker-app-database-lifecycle.md`](adr/0003-worker-app-database-lifecycle.md): worker-app D1 migrations and governed SQL access.
- [`adr/0004-artifacts-source-repositories.md`](adr/0004-artifacts-source-repositories.md): golden repository forks, Artifacts push events, and post-checkout source policy.
- [`adr/0005-app-capability-grants.md`](adr/0005-app-capability-grants.md): generalized capability grants and provisioners.
- [`adr/0006-app-router-route-cache.md`](adr/0006-app-router-route-cache.md): cached app-route resolution and promotion invalidation.
- [`adr/0007-ai-capability.md`](adr/0007-ai-capability.md): governed tenant AI through a shared gatekeeper.
- [`adr/0008-control-plane-canonical-log-line.md`](adr/0008-control-plane-canonical-log-line.md): one structured canonical log line per governed operation via `@workers-powertools/logger`.
