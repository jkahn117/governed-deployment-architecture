---
name: worker-app-hosting
description: Deploy worker-apps (Hono API plus platform-provisioned D1 plus Vite SPA) through the governed deployment platform, and run governed SQL against the app's database. Use this when the user asks to deploy, publish, check status for, or query the data of an app backed by a database — for example "deploy a product catalog app". For purely static sites, use static-app-hosting instead.
---

# Worker App Hosting

Use this skill to guide a model through deploying a **worker-app** and accessing
its database through the governed control plane. The control plane owns policy
decisions, quotas, D1 provisioning, schema migration, and audit records; this
skill collects intent and calls the platform. It does not enforce policy.

Use `docs/glossary.md` for canonical platform terms. For purely static apps,
use the `static-app-hosting` skill instead.

## Deployment Contract

Deploy only worker-apps that match a platform-supported template contract.

- Select the platform-owned **worker app starter** (`kind: "worker-app"`,
  `deployTarget: "wfp-worker"`). Confirm it with `list_templates`; do not invent
  a build, Worker, asset, or binding layout.
- Treat template id and template version as part of every immutable
  `AppVersion`, and record both source identity and artifact identity.
- Treat the user-selected `slug` as the only app route identity. Generated
  project/repository names are infrastructure handles, not alternate app slugs.
- Submit source by Git push to the app's Artifacts repository — never by
  uploading a prebuilt artifact.
- Treat local builds as feedback only. The control plane owns the canonical
  build that produces the deployable artifact.
- The platform owns all Cloudflare resource creation, including the D1 database
  and the `DB` binding. Tenant code never chooses or sees the database id.

## The D1 Database Lifecycle

A worker-app's database is platform-owned and provisioned lazily.

- The control plane provisions an **isolated D1 database per app at first
  deploy** and binds it onto the deployed Worker as `DB`. There is no database
  before the first successful deploy.
- After provisioning and before deploy, the control plane applies the artifact's
  `migrations/*.sql` in filename order, running each exactly once. Re-deploys
  apply only new migrations; seed data in a migration loads once.
- A migration failure fails the deploy like any deploy failure: the `AppVersion`
  is still saved and a failed `Deployment` records the reason. Report the failed
  phase and stop.
- Because the database is created at first deploy, **querying data before the
  first successful deploy is refused** (the app has no provisioned database yet).
  Deploy first, then query.

## Source Submission

- Ask the control plane for the app's source repository remote and a short-lived
  write credential; never persist or print that credential. Use
  `prepare_source_repository` only for initial repository setup; use
  `mint_source_repository_credential` to refresh an expired token for an
  already-prepared repository.
- Push source to the deploy branch and capture the pushed commit SHA as source
  identity.
- **Editable paths for a worker-app are `src/` and `migrations/` only.** When a
  push reports changed paths, every changed path must fall under `src/` or
  `migrations/`. Pushing an `app/...` path (the static-app convention) is denied
  by source-change policy — do not use it here.

## Control Plane Workflow

Use the platform control plane for every hosted deployment operation, in order;
do not parallelize steps that depend on earlier records or policy decisions.

1. `list_templates` and select the worker app starter.
2. `list_apps` and resolve the requested slug before creating anything. If an app
   with that slug already exists, reuse its app id; do not create a duplicate app.
3. Create the app with `create_app` only when no existing app has the requested
   slug. If the slug is unavailable, ask for another.
4. `get_deployment_instructions` and inspect `needsSourceRepositoryPreparation`.
5. `prepare_source_repository` only when instructions say it is needed; wait for
    it to complete before pushing.
6. If the repository is already prepared but no usable write token is available,
   mint a fresh short-lived credential instead of re-running preparation.
7. Before the first live Git push for a prepared repository, ensure the caller or
   workflow has handled any external Artifacts event-subscription prerequisites.
8. Clone or reuse the prepared repository **with the credential already in hand**.
   The short-lived credential from `prepare_source_repository` (or
   `mint_source_repository_credential`) is valid for `clone`/`pull`/`push`, so the
   clone must authenticate with it and succeed — it should never prompt and never
   fail for auth. Obtain the credential first, then apply it as a per-command Git
   auth header; do not run a bare `git clone <url>` (that triggers the username
   prompt). Never put the token in the remote URL, `.git/config`, files, logs, or
   summaries.

   Do **not** paste the password into a shell assignment or command line. The
   password may contain shell-special characters. Use a temporary askpass helper
   and put the username/password in files with single-quoted heredocs so the shell
   does not expand the credential:

   ```sh
   # From the prepare/mint tool response (short-lived; never print):
   #   REPO_URL = sourceRepository.gitRemoteUrl
   credential_dir="$(mktemp -d)"
   cat > "$credential_dir/user" <<'GDA_USERNAME'
   <credential.username>
   GDA_USERNAME
   cat > "$credential_dir/pass" <<'GDA_PASSWORD'
   <credential.password>
   GDA_PASSWORD
   cat > "$credential_dir/askpass.sh" <<'GDA_ASKPASS'
   #!/bin/sh
   case "$1" in
     *Username*) cat "$GDA_CREDENTIAL_DIR/user" ;;
     *Password*) cat "$GDA_CREDENTIAL_DIR/pass" ;;
   esac
   GDA_ASKPASS
   chmod 700 "$credential_dir/askpass.sh"
   GDA_CREDENTIAL_DIR="$credential_dir" \
     GIT_ASKPASS="$credential_dir/askpass.sh" \
     GIT_TERMINAL_PROMPT=0 \
     git clone "$REPO_URL" app-repo
   rm -rf "$credential_dir"
   ```

   Reuse the same `GIT_ASKPASS` pattern for every fetch/pull/push that needs the
   short-lived credential. Never put the token in the remote URL, `.git/config`,
   shell history, logs, or summaries. If a command fails, remove the temp
   credential directory before retrying. Make changes under `src/`/`migrations/`
   only, commit, push to the deploy branch, and capture the pushed commit SHA. Do
   not rename the app slug; repository names returned by source preparation are
   not public app routes. The `simulate_source_push` shim is not part of the
   normal MCP flow; use real Git push to the prepared Artifacts repository.
9. Poll `find_build_attempt_by_source` for the build the push started.
10. If the canonical build fails (including a template-contract violation or a
     migration failure), report the failing phase and the control plane reason,
     and stop. No deployment advances.
11. **Human approval gate:** after the build reaches a preview, promotion and
     deploy wait for explicit human approval (`approve_build`). This is a
      **human-only** operation and is **not exposed as an agent tool**. The agent
      cannot approve on its own: report that the build is awaiting approval, give
      the app id and build attempt id, and stop until a human approves through the
      dashboard. Do not loop forever waiting for an active deployment. Do not run
      any local approval command, `pnpm` script, smoke script, or operation named
      `approveBuild` / `approve_build`. Approval is dashboard-only.
12. After a human approves, the control plane provisions D1, applies migrations,
     deploys, and records the active `Deployment`. Poll deployment instructions
     for the active deployment and report its URL.

## Querying The App Database

The control plane is the only credentialed path to the per-app, isolated D1
database, exposed as the governed `query_app_database` operation (the dashboard
SQL console and an MCP tool drive the same operation).

- A tenant may query only its own app's database; another tenant's app reads as
  not found. The blast radius is the tenant's own data.
- Reads and writes both flow through this operation; arbitrary SQL is allowed
  against the tenant's own database in the prototype (no statement-level policy
  yet).
- Querying before the first successful deploy is refused (no provisioned
  database). Querying a live database requires the deployed environment's
  account credentials, which the control plane holds; a local/stub control plane
  cannot reach a real database and will say so.

## Expected Control Plane Operations

Use the governed deployment MCP tools exposed by the configured remote GDA MCP
server:

- `list_templates`
- `create_app`
- `get_deployment_instructions`
- `prepare_source_repository`
- `mint_source_repository_credential`
- `find_build_attempt_by_source`
- `watch_build`
- `query_app_database`

`approve_build` is human-only and intentionally not an agent tool — a human
approves the preview before promotion and deploy.
The `simulate_source_push` shim is not part of the normal MCP flow; use real Git
push to the prepared Artifacts repository.

## User-Facing Output

When deployment succeeds, report the public URL, the deployed version, and the
provisioned database state (schema applied). When the flow stops at the approval
gate, say so clearly and report the ids a human needs to approve. When anything
fails, report the failing phase and the control plane reason without exposing
secrets or write credentials.
