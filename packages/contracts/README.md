# Contracts Package

`@gda/contracts` defines the shared Zod schemas and inferred TypeScript types for
the governed deployment prototype.

The package is intentionally domain-oriented. It describes control-plane records
and API operation payloads used by the dashboard, MCP/tool adapters, policy logic,
build orchestration, and runtime transports.

Current scope:

- Tenant, actor, app, template, version, build, deployment, policy, and quota
  domain records.
- Source and artifact identity records for the Git-push build flow.
- First operation contracts for template discovery, app creation, source
  repository preparation, deployment instructions, simulated source pushes, and
  build lookup by source.
- Build progress event contracts used by the build orchestrator and build-session
  resources.

The schemas are the source of truth. Exported TypeScript types are inferred from
those schemas to keep runtime validation and compile-time contracts aligned.
