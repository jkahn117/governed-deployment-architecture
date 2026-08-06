---
name: static-app-hosting
description: Deploy static apps through the governed deployment platform. Use this when the user asks to deploy, publish, inspect versions, or check deployment status for a static app.
---

# Static App Hosting

Use this skill to guide a model through the platform deployment workflow. The
skill helps collect intent, validate local readiness, and call the control plane,
but it is not the enforcement layer. The control plane owns policy decisions,
quotas, provisioning, and audit records.

Use `docs/glossary.md` for canonical platform terms.

## Deployment Contract

Deploy only static apps that match a platform-supported template contract.

- Prefer the platform-owned static app starter for the prototype phase.
- Do not invent arbitrary build, routing, Worker, or asset layouts.
- Keep deployment metadata in a platform-owned config file once that filename is
  defined.
- Treat template id and template version as part of every immutable `AppVersion`.
- Record both source identity and artifact identity for every `AppVersion`.
- Treat the user-selected `slug` as the only app route identity. Generated
  project/repository names are infrastructure handles, not alternate app slugs.
- Prefer Cloudflare Artifacts for managed Git-compatible source snapshots and
  versioned build artifact file trees.
- Submit source by Git push to the app's Artifacts repository, not by uploading a
  source archive or prebuilt artifact.
- Treat local builds as model feedback only. The control plane owns the
  canonical build that creates the deployable artifact for an `AppVersion`.
- Deploy to the app's single deployment target during the prototype phase.
- Use the platform-assigned subdomain for the app's public URL.
- Treat D1, R2, auth, and migration metadata as explicit template variants, not
  baseline static app requirements.
- Let the control plane own real Cloudflare resource creation and deployment
  wiring.

## Project Resolution

Before deployment, resolve the app and tenant context.

1. Read the local project metadata if it exists.
2. Confirm the authenticated human actor and tenant context.
3. If a remote app id exists, use that app for deployment.
4. If no remote app id exists, ask the control plane to create one using the
   selected template, tenant context, and user-selected slug.
5. If the slug is unavailable, ask the user for another slug or use a control
   plane suggestion when one is available.
6. Avoid creating duplicate apps unless the user explicitly asks for a new app.

## Source Submission

Before deployment, push the source to the app's control-plane managed Artifacts
repository.

1. Ask the control plane for the app's source repository remote and a short-lived
   write credential. Use `prepare_source_repository` only for initial repository
   setup; use `mint_source_repository_credential` to refresh an expired token for
   an already-prepared repository.
2. Push the source to the expected branch or ref.
3. Capture the pushed commit SHA as source identity.
4. Ask the control plane to deploy that source identity, or poll for the build
   attempt started by the Artifacts push event and Workflow orchestration.
5. Never include the write credential in source files, logs, summaries, or Git
   remote configuration that may be persisted.

## Local Readiness

Before creating an `AppVersion`, check the local project.

1. Confirm the selected template id and version.
2. Run the template's validation command when available.
3. Optionally run the template's normal build command for fast local feedback.
4. Report local failures directly and fix them before deployment when the user
   asked the model to complete the deploy.

Local checks improve feedback, but passing them does not grant permission to
deploy and does not create the deployable artifact. The control plane must
revalidate the template contract, run the canonical build, record artifact
identity, and apply policy.

## Control Plane Workflow

Use the platform control plane for every hosted deployment operation.

1. List templates when the project does not already identify one.
2. Validate the app against the selected template contract.
3. List existing apps and resolve the requested slug before creating anything.
   If an app with that slug already exists, reuse its app id; do not create a
   duplicate app.
4. Create the app only when no existing app has the requested slug.
5. Request deployment instructions and inspect
   `needsSourceRepositoryPreparation` before preparing source access.
6. Prepare the source repository only when deployment instructions say it is
   needed, and wait for preparation to complete before pushing.
7. If the repository is already prepared but no usable write token is available,
   mint a fresh short-lived credential instead of re-running preparation.
8. Before the first live Git push for a prepared repository, ensure the caller or
   workflow has handled any external Artifacts event-subscription prerequisites.
9. Clone or reuse the prepared repository **with the credential already in hand**.
   The short-lived credential from `prepare_source_repository` (or
   `mint_source_repository_credential`) is valid for `clone`/`pull`/`push`, so the
   clone must authenticate with it and succeed — it should never prompt and never
   fail for auth. Obtain the credential first, then apply it as a per-command Git
   auth header on the clone itself; do not run a bare `git clone <url>` (that is
   what triggers the username prompt). Never put the token in the remote URL,
   `.git/config`, files, logs, or summaries.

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
   credential directory before retrying.

10. Make static-app source changes only under editable paths reported by
    `list_templates` (typically `app/` and `public/`), commit, and push to the
    deploy branch. Capture the pushed commit SHA. Do not rename the app slug;
    repository names returned by source preparation are not public app routes.
11. Poll `find_build_attempt_by_source` or use `watch_build` for that commit.
12. If the canonical build fails, report the failure and stop; no production
    deployment advances.
13. **Human approval gate:** after preview-ready, promotion and deploy wait for
    explicit human approval in the dashboard. The agent cannot approve on its
    own: report the app id, build attempt id, preview URL when present, and stop
    until a human approves. Do not loop forever waiting for an active deployment.
    Do not run any local approval command, `pnpm` script, smoke script, or
    operation named `approveBuild` / `approve_build`. Approval is dashboard-only.
14. After the human approves, poll deployment instructions for the active
    deployment and report the public URL.

Do not parallelize control-plane operations when a later step depends on records
or policy decisions created by an earlier step.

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

`approve_build` is human-only and intentionally not an agent tool. The
`simulate_source_push` shim is not part of the normal MCP flow; use real Git push
to the prepared Artifacts repository.

## Environment And Secrets

Runtime environment values are managed by the control plane, not by the skill.

- Inspect required runtime keys through the control plane when available.
- Keep local `.env` and `.env.example` aligned for development only.
- Never write secrets into platform metadata, source files, generated docs, or
  user-facing summaries.
- Redeploy after runtime environment changes when the control plane requires it.

## User-Facing Output

When deployment succeeds, report the public URL, deployed version, and any access
restrictions. When deployment fails, report the failing phase and the control
plane reason without exposing secrets or internal tokens.
