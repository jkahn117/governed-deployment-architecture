# Apps Capability

Owns tenant app lifecycle and app-facing control-plane operations.

## Entry Modules

- `application-manager.ts` handles `listApps`, `createApp`, deployment instructions,
  source repository preparation, and credential minting.
- `source-repositories.ts` is the app-specific Artifacts side-effect boundary.
- `query-app-database.ts` proxies governed SQL access for worker-app D1 databases.
- `app-directory.ts` resolves deployed app route metadata for the serving path.

## Archive Submodule

- `archive/archive-app.ts` handles the archive-app API operation and policy gate.
- `archive/archive-app-workflow.ts` is the Workflow entrypoint that runs cleanup stages.
- `archive/archive-cleanup.ts` defines the cleanup stage type and sequential runner.
- `archive/archive-cleanup-runtime.ts` wires platform adapters into concrete cleanup stages.

## Policy Gates

- `createApp` calls `evaluateCreateAppPolicy`.
- `prepareSourceRepository` calls `evaluatePrepareSourceRepositoryPolicy`.
- `queryAppDatabase` checks tenant ownership; statement-level SQL policy is a
  deferred hardening seam for the prototype.

## Side Effects

- App, policy decision, and source repository records in persistence.
- Artifacts repository fork/lookup and short-lived token minting through
  `../platforms/artifacts/artifacts-manager.ts`.
- D1 REST query calls for governed app database access.

## Does Not Own

- Canonical build execution; see `../builds/`.
- Deploy adapters; see `../platforms/deploy/`.
- Canonical build runtime classes; see `../platforms/build-runner/`.
- Shared store Durable Object; see `../platforms/repository/control-plane-store-object.ts`.
