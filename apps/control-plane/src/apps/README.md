# Apps Capability

Owns tenant app lifecycle and app-facing control-plane operations.

## Entry Modules

- `application-manager.ts` handles `listApps`, `createApp`, deployment instructions,
  source repository preparation, and credential minting.
- `source-repositories.ts` is the app-specific Artifacts side-effect boundary.
- `query-app-database.ts` proxies governed SQL access for worker-app D1 databases.
- `app-directory.ts` resolves deployed app route metadata for the serving path.

## Policy Gates

- `createApp` calls `evaluateCreateAppPolicy`.
- `prepareSourceRepository` calls `evaluatePrepareSourceRepositoryPolicy`.
- `queryAppDatabase` checks tenant ownership; statement-level SQL policy is a
  deferred hardening seam for the prototype.

## Side Effects

- App, policy decision, and source repository records in persistence.
- Artifacts repository fork/lookup and short-lived token minting through
  `../artifacts/artifacts-gateway.ts`.
- D1 REST query calls for governed app database access.

## Does Not Own

- Canonical build execution; see `../builds/`.
- Deploy adapters; see `../deploy/`.
- Canonical build runtime classes; see `../builds/`.
- Shared store Durable Object; see `../persistence/control-plane-store-object.ts`.
