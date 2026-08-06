# Deployment

This runbook gets the live prototype into a state where an RFC-capable MCP client can authenticate through Cloudflare Access, ask an LLM to build a static site, push source through Artifacts, approve in the dashboard, and serve the deployed site through Workers for Platforms.

Use `docs/demo-flow.md` for the end-user LLM flow after this platform setup is done.

## Demo Setup Order

1. Confirm the target Cloudflare account with Wrangler.
2. Configure Access and Managed OAuth for the control plane and dashboard.
3. Run `pnpm run deployment:prepare`, then configure the ignored Wrangler files with account values and routes.
4. Run `pnpm run deployment:prepare -- --apply` to create missing shared Cloudflare resources.
5. Set Worker secrets and bootstrap the golden Artifacts template repositories.
6. Confirm DNS and TLS for the control plane, dashboard, app router, app wildcard, and sandbox preview wildcard.
7. Run `pnpm run deployment:check` to catch local drift and missing remote prerequisites.
8. Deploy the ai-gatekeeper, control plane, tail worker, app router, and dashboard with `pnpm run deploy`.
9. Run `pnpm run deployment:verify`, then opt into the real event and approval smoke when ready.
10. Configure an RFC-capable MCP client and run the model-driven demo.

## 1. Confirm Account

Run this before creating resources or secrets:

```sh
pnpm --filter @gda/control-plane exec wrangler whoami
```

Confirm the account id matches the account that owns the target zone and Workers for Platforms namespace. Do not continue if Wrangler is pointed at the wrong account.

## 2. Configure Access And Managed OAuth

The current dashboard forwards its inbound Access JWT unchanged to the control plane over a service binding, and the control plane verifies one `POLICY_AUD`. Configure Access so requests to both of these hosts receive a token with that same audience:

```text
control-plane.example.com
dashboard.example.com
```

Use one self-hosted Access application covering both hosts. A separate dashboard application with the same user policy has a different AUD and is not compatible with the current forwarding implementation.

Configure it in Zero Trust -> Access controls -> Applications:

1. Add an Access policy for the human users or groups allowed to operate the prototype.
2. Enable **Managed OAuth** in Advanced settings.
3. Enable **Allow localhost clients**.
4. Enable **Allow loopback clients**.
5. Leave **Allowed redirect URIs** empty unless a specific hosted MCP client needs an HTTPS redirect URI. Add that client's documented redirect URI if needed.
6. Set **Grant session duration** to `1 week` for the demo.
7. Set **Access token lifetime** to `10 minutes` for the demo.
8. Enable **Return 401 Response** for service authentication failures.
9. Copy the application's **AUD tag** and confirm it is the audience presented to both Workers.

The screenshot setting with Managed OAuth enabled, localhost and loopback enabled, `1 week` grant duration, and `10 minutes` access token lifetime is correct for the demo path. The **Return 401 Response** setting should also be on.

**Return 401 Response** is a useful companion setting, but it is not a replacement for Managed OAuth. Managed OAuth is what makes non-browser clients get OAuth discovery through `401` plus `WWW-Authenticate` instead of a browser-only login redirect.

Verify after deployment:

```sh
curl -i "https://control-plane.example.com/mcp"
```

Expected unauthenticated result: `401 Unauthorized` with a `WWW-Authenticate` header. A `302` or HTML login page means Managed OAuth is not active for the Access application or the request is not hitting the intended Access app.

## 3. Collect Environment Values

Set these only after Access and account resources are known.

Prepare ignored deployment configuration from the sanitized tracked examples:

```sh
pnpm run deployment:prepare
```

The command copies only missing files and reports `KEEP` for every existing operator-owned config; it never overwrites deployed values. Customize only the ignored `wrangler.jsonc` files so account, Access, route, and resource identifiers do not enter source control. Both `TEAM_DOMAIN` and `POLICY_AUD` are required for deployed control-plane requests; missing or one-sided Access configuration fails closed. Header-based development identity is enabled only by the local `pnpm dev`/`pnpm start` scripts.

| Value                         | Where it comes from                                                                           | Used by                                                               |
| ----------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `TEAM_DOMAIN`                 | Zero Trust team domain, for example `https://<team>.cloudflareaccess.com`                     | `apps/control-plane/wrangler.jsonc`                                   |
| `POLICY_AUD`                  | AUD tag from the Access app for the control-plane host                                        | `apps/control-plane/wrangler.jsonc`                                   |
| `CONTROL_PLANE_ACCOUNT_ID`    | `wrangler whoami` target account id                                                           | `apps/control-plane/wrangler.jsonc`                                   |
| `WFP_DEPLOY_ENABLED`          | Set to `"true"` only after all live publish values and the control-plane token are configured | `apps/control-plane/wrangler.jsonc`                                   |
| `WFP_DISPATCH_NAMESPACE`      | WFP namespace created below, default `gda-production`                                         | `apps/control-plane/wrangler.jsonc`, `apps/app-router/wrangler.jsonc` |
| `APP_ROUTER_BASE_URL`         | App router base origin, for example `https://apps.example.com`                                | control-plane and dashboard vars                                      |
| `APP_HOST_SUFFIX`             | Host suffix after each app slug, for example `apps.example.com`                               | `apps/app-router/wrangler.jsonc`                                      |
| `CONTROL_PLANE_PUBLIC_ORIGIN` | control plane public origin, for example `https://control-plane.example.com`                  | control-plane vars                                                    |
| `DASHBOARD_BASE_URL`          | dashboard public origin, for example `https://dashboard.example.com`                          | control-plane vars                                                    |
| `SANDBOX_PREVIEW_HOSTNAME`    | preview wildcard suffix, for example `preview.example.com`                                    | control-plane vars                                                    |
| `CLOUDFLARE_ACCOUNT_ID`       | Account containing the Analytics Engine datasets                                              | dashboard vars                                                        |
| `AI_GATEWAY_ID`               | Cloudflare AI Gateway id for the gatekeeper Worker, default `default`                         | `apps/ai-gatekeeper/wrangler.jsonc`                                   |

Tracked examples use non-routable example hostnames and disable WFP deployment. Set real values and routes only in the ignored deployment configurations. A successful deploy with `WFP_DEPLOY_ENABLED="false"` uses the stub deployer and does not prove that a User Worker was published.

## 4. Configure Routes And Live Publishing

Merge account-specific routes into the ignored Wrangler configurations. Replace `example.com` with the Cloudflare zone that owns the hostnames.

Control plane:

```jsonc
"routes": [
  { "pattern": "control-plane.example.com", "custom_domain": true },
  { "pattern": "*.preview.example.com/*", "zone_name": "example.com" },
]
```

Dashboard:

```jsonc
"routes": [
  { "pattern": "dashboard.example.com", "custom_domain": true },
]
```

App router:

```jsonc
"routes": [
  { "pattern": "apps.example.com", "custom_domain": true },
  { "pattern": "*.apps.example.com/*", "zone_name": "example.com" },
]
```

The control plane owns the preview wildcard because `proxyToSandbox()` handles those requests. The app router owns the app wildcard and dispatches each slug to the active WFP User Worker.

For a real live deployment, set all of the following before deploy:

- `WFP_DEPLOY_ENABLED` to `"true"`.
- `CONTROL_PLANE_ACCOUNT_ID` to the target account.
- `WFP_DISPATCH_NAMESPACE` to the namespace bound by the app router.
- `APP_ROUTER_BASE_URL` to the public app-router origin.
- `CONTROL_PLANE_API_TOKEN` as the control-plane Worker secret.

Leaving `WFP_DEPLOY_ENABLED` false is useful for deterministic control-plane tests, but promotion will record a stub deployment rather than publish to WFP.

## 5. Create Platform Resources

After configuring the ignored Wrangler files, explicitly allow the preparation command to create missing shared resources:

```sh
pnpm run deployment:prepare -- --apply
```

Without `--apply`, the command performs no Cloudflare mutations. With `--apply`, it first validates local configuration, inspects the configured account, and creates only a missing R2 bucket or Workers for Platforms dispatch namespace. Existing resources are preserved.

The equivalent manual commands are:

```sh
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
pnpm --filter @gda/control-plane exec wrangler r2 bucket create gda-artifact-archives
pnpm --filter @gda/control-plane exec wrangler r2 bucket create gda-ci-workspace-backups
pnpm --filter @gda/app-router exec wrangler dispatch-namespace create gda-production
```

The AI gatekeeper Worker (`apps/ai-gatekeeper`) uses a Cloudflare AI Gateway for observability. If `AI_GATEWAY_ID` in its `wrangler.jsonc` is set to `default`, the gateway is auto-created on first use. To use a named gateway, create it in the dashboard and set `AI_GATEWAY_ID` to its id before deploying.

Use the manual commands only when diagnosing the helper or intentionally provisioning resources outside its workflow. If a resource already exists, keep using it and confirm the name matches the Worker configuration.

The helper deliberately does not accept secret values or configure Access, DNS, or certificates. Those remain explicit operator steps because they cross account security and zone boundaries. Alchemy or another IaC tool may be useful later, but this narrow script is easier to audit while the prototype resource shape and Cloudflare beta features are still changing.

## 6. Set Secrets

Create one account-scoped API token in the Cloudflare dashboard after confirming the account. Store it as `CONTROL_PLANE_API_TOKEN`; this is the only account API token the control-plane Worker should hold.

The runtime control-plane token needs these account permissions:

- `Workers Scripts:Edit` to publish Workers for Platforms User Workers.
- `Workers for Platforms:Edit` to publish into the dispatch namespace and upload assets.
- `D1:Edit` to create per-app databases, apply migrations, and run governed SQL queries.
- `Account Analytics:Read` to query Workers Analytics Engine from the control plane. This permission is required for the `getAppLogs` operation, which reads tenant app logs captured by the Tail Worker from the `gda_app_logs` Analytics Engine dataset.

Artifacts repository creation and short-lived Git credentials use the Worker Artifacts binding, not a REST fallback through this token. Workers AI inference similarly uses the gatekeeper's Workers AI binding.

Store the tokens as Worker secrets only:

```sh
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
pnpm --filter @gda/control-plane exec wrangler secret put CONTROL_PLANE_API_TOKEN -c wrangler.jsonc
```

The upstream `@cloudflare/ci` snapshot implementation transfers workspace backups through R2's S3-compatible API, so the `BACKUP_BUCKET` binding alone is not sufficient. Create bucket-scoped S3 credentials for `gda-ci-workspace-backups`:

1. In the Cloudflare dashboard, open **R2 object storage**.
2. Under **Account Details**, select **Manage** next to **API Tokens**.
3. Create an account or user R2 API token with **Object Read & Write** permission.
4. Scope the token to the `gda-ci-workspace-backups` bucket only.
5. Copy both the **Access Key ID** and **Secret Access Key** when shown. The secret cannot be viewed again.

Store those values interactively as control-plane Worker secrets:

```sh
pnpm --filter @gda/control-plane exec wrangler secret put R2_ACCESS_KEY_ID -c wrangler.jsonc
pnpm --filter @gda/control-plane exec wrangler secret put R2_SECRET_ACCESS_KEY -c wrangler.jsonc
```

These are R2 S3 credentials, not the `CONTROL_PLANE_API_TOKEN`. Do not pass either value on the command line or commit them to a Wrangler configuration.

The dashboard queries Analytics Engine directly for prototype metrics. Create a separate least-privilege token with Account Analytics Read and store it on the dashboard Worker:

```sh
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
pnpm --filter @gda/dashboard exec wrangler secret put CLOUDFLARE_API_TOKEN -c wrangler.jsonc
```

Wrangler uses the Worker name from `apps/control-plane/wrangler.jsonc` (`gda-control-plane`). If Wrangler says the Worker does not exist yet and asks to create it for the secret, proceed only after re-confirming `wrangler whoami` is on the intended account.

Do not put token values in `wrangler.jsonc`, `.env`, docs, handoff files, or git.

These runtime tokens are separate from Wrangler's authenticated operator identity. The Wrangler identity also needs permission to create and deploy the configured Workers, routes, R2 bucket, dispatch namespace, Containers, Durable Objects, Workflow, Tail Worker, and Workers AI binding.

## 7. Bootstrap Golden Template Repositories

Per-app source repositories are forked from platform-owned golden repositories in Artifacts. Bootstrap them before the first model-driven app deploy:

The script uses the Artifacts REST API. For local operation, it reuses the current Wrangler login and reads the target account from `vars.CONTROL_PLANE_ACCOUNT_ID` in the ignored control-plane Wrangler config. That identity must have Cloudflare Artifacts edit access.

```sh
pnpm bootstrap:template-repos
```

CI may instead provide `CLOUDFLARE_ACCOUNT_ID` and a separate least-privilege `CLOUDFLARE_API_TOKEN`; explicit environment values override the local Wrangler identity. Do not store that bootstrap token as a Worker secret.

The current prototype requires the `gda` Artifacts namespace because the Worker binding and persisted source coordinates use that value. The bootstrap creates and pushes:

- `template-static-app-starter`
- `template-worker-app-starter`

This step is a good candidate for the setup script because it already knows the account id and Artifacts API token.

## 8. Confirm DNS And TLS

DNS and TLS are required for the demo because the MCP endpoint, dashboard, deployed app routes, and preview URLs all use custom hostnames.

Required hostnames:

| Hostname                    | Purpose                  | Requirement                                                         |
| --------------------------- | ------------------------ | ------------------------------------------------------------------- |
| `control-plane.example.com` | control plane and `/mcp` | Access app + Worker custom domain                                   |
| `dashboard.example.com`     | human approval dashboard | Same Access application/AUD as control plane + Worker custom domain |
| `apps.example.com`          | app router base host     | Worker custom domain                                                |
| `*.apps.example.com`        | deployed app slugs       | proxied wildcard DNS + cert + Worker route                          |
| `*.preview.example.com`     | sandbox preview URLs     | proxied wildcard DNS + cert + Worker route                          |

For nested wildcard hostnames, confirm your certificate covers the complete suffix. Universal SSL may not cover multiple labels below the zone. Use Advanced Certificate Manager or explicit certificate coverage for those wildcard names.

App route DNS should be:

```text
Type: CNAME
Name: *.apps
Target: apps.example.com
Proxy status: Proxied
```

Preview route DNS should be equivalent for `*.preview.example.com`.

After deploy, verify TLS and routing:

```sh
curl -I "https://customer-demo.apps.example.com/"
```

A TLS failure or `525`/`526` means certificate coverage is wrong. A plain `404` usually means the app slug is not deployed or the wildcard Worker route is not active.

## Type Generation After Binding Changes

Regenerate committed Worker runtime types after changing binding shapes in a tracked `wrangler.example.jsonc`. Variable types are intentionally generic so deployment-specific values never enter generated files:

```sh
pnpm --filter @gda/control-plane run types
pnpm --filter @gda/app-router run types
pnpm --filter @gda/tail-worker run types
pnpm --filter @gda/dashboard run types
pnpm --filter @gda/ai-gatekeeper run types
```

This is a development step, not a routine live-deployment step. Editing only operator values, resource names, or routes in ignored `wrangler.jsonc` files does not require regenerating committed types.

## 9. Validate Deployment Prerequisites

Run the deployment check after resources and secrets are configured:

```sh
pnpm run deployment:check
```

The command validates required values, live publishing, exact custom-domain and wildcard routes, account-id consistency, app-router origins, and dispatch namespaces across the ignored configs. It then performs read-only Wrangler checks for account access, both R2 buckets, the dispatch namespace, and required Worker secret names. It never reads secret values.

Failures are reported before a deploy starts:

```text
PASS control-plane and app-router dispatch namespaces match
FAIL app-router routes are configured
```

Use `pnpm run deployment:check -- --local` while editing configuration when remote resources or secrets are not ready yet.

## 10. Deploy Workers

Use the workspace deploy script to build and deploy all apps in the correct order:

```sh
pnpm run deploy
```

This validates local deployment configuration, confirms Wrangler access to `CONTROL_PLANE_ACCOUNT_ID`, exports that account as `CLOUDFLARE_ACCOUNT_ID` for every child process, builds the dashboard first (required by Vinext), then deploys in dependency order: ai-gatekeeper → control plane → tail worker → app router → dashboard. The account binding prevents a different Wrangler profile default from redirecting the deploy.

**ai-gatekeeper must be deployed before control plane.** The control plane declares a `AI_GATEKEEPER` service binding to `gda-ai-gatekeeper`; Cloudflare will reject a control-plane deploy if the named gatekeeper Worker does not exist yet.

**Tail worker must be deployed before app router.** The app router declares `gda-tail-worker` as a `tail_consumers` entry; Cloudflare will reject an app router deploy if the named tail worker does not exist yet.

To deploy individual apps manually:

```sh
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
pnpm --filter @gda/ai-gatekeeper exec wrangler deploy -c wrangler.jsonc
pnpm --filter @gda/control-plane exec wrangler deploy -c wrangler.jsonc
pnpm --filter @gda/tail-worker exec wrangler deploy -c wrangler.jsonc
pnpm --filter @gda/app-router run deploy
pnpm --filter @gda/dashboard run deploy
```

The ai-gatekeeper Worker owns its own Durable Object (`AiQuotaObject`) and Workers AI binding. No additional secrets are required; per-app identity flows through `ctx.props` on the service binding, not through tokens.

The app router uses the service binding and dispatch namespace already defined in `apps/app-router/wrangler.jsonc`; this runbook does not duplicate those internal binding details.

The dashboard uses the control-plane service binding already defined in `apps/dashboard/wrangler.jsonc`. Its caller JWT must use the same Access audience as the control plane; matching user policies across separate Access applications are not sufficient.

## 11. Verify Deployment

Start with read-only endpoint verification after infrastructure, Access, bindings, routes, and Workers are configured:

```sh
pnpm run deployment:verify
```

This checks that the MCP endpoint returns the expected `401` Managed OAuth challenge and that the dashboard and app-router origins are reachable over TLS. It does not create an app, start a build, approve a preview, or publish a User Worker.

### Real Artifacts Event Smoke

After source repository preparation succeeds, opt into the real-event smoke to prove that a Git push reaches the namespace-wide Workflow trigger and starts a canonical build:

```sh
pnpm run deployment:verify -- --smoke
```

The smoke creates prototype app, repository, and build state but stops before approval. Add `--approve` only when the operator intends to approve and publish the smoke deployment:

```sh
pnpm run deployment:verify -- --smoke --approve
```

If the control plane is protected by Access, the underlying script uses `cloudflared` for the smoke path. That is a test harness detail, not the primary MCP user flow. The `--approve` option is rejected unless `--smoke` is also present.

The script checks control-plane deployment state but does not fetch the returned URL. To verify real WFP publishing and app-router dispatch, first confirm `WFP_DEPLOY_ENABLED="true"`, then request the printed deployment URL:

```sh
curl -i "https://<slug>.apps.example.com/"
```

## 12. Run The Model-Driven Demo

Configure an RFC-capable MCP client with:

```json
{
  "servers": {
    "gda": {
      "url": "https://control-plane.example.com/mcp"
    }
  }
}
```

Install or import the `static-app-building` and `static-app-hosting` skills, then ask:

```text
Build a static site for Acme Widgets and deploy it.
```

The client should open a browser for Access login on first connection. The model should use MCP to resolve an app, clone its platform-seeded repository, edit and push source, watch the canonical build to preview-ready, then stop for human approval in the dashboard.

See `docs/demo-flow.md` for the detailed user flow.

## Current Prototype Limits

- Real Artifacts events do not contain source repository size, so the source-size quota is not enforced on that path.
- Preview URLs require wildcard DNS and certificate coverage for `*.preview.example.com`.
- Identity assumes one authenticated human maps to one tenant.
- All durable control-plane state currently shares one SQLite-backed Durable Object instance.
- Platform overview remains a prototype admin surface without a complete admin authorization model.
- Retention quotas block promotion; old app versions are not pruned automatically.
- The AI gatekeeper enforces request-count quota only; token-based quota is documented as an upgrade path but not implemented.
- AI model access is a flat platform-level allowlist (currently `@cf/meta/llama-3.1-8b-instruct-fast`); per-tenant model grants are deferred.
- Resource setup should be scripted next to reduce ordering mistakes; full IaC can wait until the resource shape stabilizes.
