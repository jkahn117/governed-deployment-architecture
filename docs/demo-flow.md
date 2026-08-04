# Model-Driven Static Site Deployment

This is the end-user demo flow: ask an LLM client to build and deploy a static site, and let the client use the governed deployment MCP server to operate the control plane.

## Prerequisites

Complete `docs/deployment.md` first. The platform must already expose `https://control-plane.example.com/mcp` behind Cloudflare Access Managed OAuth, and the LLM client must support remote MCP authorization with RFC 8707 resource indicators. The dashboard must issue an Access JWT with the same audience the control plane verifies; a separate Access application with the same policy is not equivalent.

## OpenCode Project Setup

Create a clean project directory for the demo:

```sh
mkdir acme-static-demo
cd acme-static-demo
```

Install the two static-app skills into OpenCode's project skill directory:

- `static-app-building`
- `static-app-hosting`

For this prototype, the source skills live in this repo at:

```text
skills/static-app-building/SKILL.md
skills/static-app-hosting/SKILL.md
```

The hosting skill also uses the project glossary. Copy all three files into the demo project. Replace `../governed-deployment-architecture` with the path to this repo if needed:

```sh
GDA_REPO="../governed-deployment-architecture"
mkdir -p .opencode/skills/static-app-building .opencode/skills/static-app-hosting
mkdir -p docs
cp "$GDA_REPO/skills/static-app-building/SKILL.md" \
  .opencode/skills/static-app-building/SKILL.md
cp "$GDA_REPO/skills/static-app-hosting/SKILL.md" \
  .opencode/skills/static-app-hosting/SKILL.md
cp "$GDA_REPO/docs/glossary.md" docs/glossary.md
```

OpenCode also discovers `.claude/skills/<name>/SKILL.md` and `.agents/skills/<name>/SKILL.md`, but `.opencode/skills/...` is the clearest path for demo operators using OpenCode.

## OpenCode MCP Setup

Create project-local `opencode.json`:

```sh
touch opencode.json
```

Use this config:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "gda": {
      "type": "remote",
      "url": "https://control-plane.example.com/mcp"
    }
  }
}
```

Authenticate the remote MCP server:

```sh
opencode mcp auth gda
```

OpenCode should open a browser for Cloudflare Access login. After login, it stores the MCP OAuth grant and discovers the GDA tools.

Direct remote MCP exposes each GDA tool definition to the model. If context usage is too high, use a Cloudflare MCP server portal in front of the GDA MCP server and connect OpenCode to the portal URL with code mode, for example:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "gda": {
      "type": "remote",
      "url": "https://<portal-host>/mcp?codemode=search_and_execute"
    }
  }
}
```

Code mode and `optimize_context=search_and_execute` are Cloudflare MCP portal features. They are not provided by the direct `https://control-plane.example.com/mcp` Worker endpoint.

The direct server advertises raw tool names such as `list_templates`. OpenCode normally prefixes those with the configured server name, for example `gda_list_templates`. A portal using Code Mode exposes the portal's search and execute tools instead of every GDA tool directly.

## Demo Prompt

Ask for the outcome directly:

```text
Build a static site for Acme Widgets and deploy it.
```

The skills tell the model how to stay inside the supported static-app starter contract. MCP exposes the governed control plane to the model as typed tools, so the model can create or reuse an app, prepare source access, push source, then discover and watch the event-triggered canonical build without receiving tenant or actor ids from the user.

## What The Demo Shows

1. The model uses MCP to list templates and apps, then creates or reuses the app whose slug matches the user's request.
2. The control plane resolves the authenticated human through Cloudflare Access; the model never supplies `tenantId` or `actorId`.
3. The model reads deployment instructions and prepares the source repository. Preparation returns the first short-lived credential. For an existing repo or an expired token, the model mints a fresh credential instead.
4. The model clones the platform-seeded starter, edits it within the template contract, and may run a local build for feedback. The server-side build remains canonical.
5. The model commits and pushes through the short-lived Artifacts credential without storing it in Git configuration.
6. The push event reaches the control-plane Queue. The model uses `find_build_attempt_by_source` and `watch_build` to discover the resulting build and follow it to preview-ready.
7. The model reports the app id, build attempt id, preview URL, and dashboard URL, then stops for human review.
8. After the human approves and resumes or re-prompts the model, it reads deployment instructions until the active deployment appears and reports the public URL.

The raw direct-MCP tools involved are typically `list_templates`, `list_apps`, `create_app`, `get_deployment_instructions`, `prepare_source_repository`, optionally `mint_source_repository_credential`, `find_build_attempt_by_source`, and `watch_build`.

## Human Approval

The HTTP operation `approveBuild` is intentionally excluded from the MCP tool surface and exposed through the dashboard flow. The control plane verifies tenant ownership and preview-ready state before accepting approval. The model should report the app id, build attempt id, preview URL, and dashboard URL, then stop until the user approves.

## App Event Wiring

Source repository preparation provisions the Artifacts repo push-event wiring automatically after the prepared repository coordinates are saved. Preparation reports success only after the subscription is confirmed. Missing configuration or an account API failure returns a retryable `503`; rerunning preparation reuses the durable repository coordinates and completes the missing wiring.

Do not make the end user reason through queue subscription setup during the demo. If event wiring is missing, confirm the deployed control plane has `CONTROL_PLANE_ACCOUNT_ID`, `CONTROL_PLANE_API_TOKEN` with the Queue and event subscription permissions described in `docs/deployment.md`, and the correct `ARTIFACTS_PUSH_QUEUE_NAME`. Then inspect the control-plane subscription logs.

As an operator repair path when automatic setup fails repeatedly, try the helper below. The pinned Wrangler does not currently expose `artifacts.repo` as a supported subscription source, so the helper may direct you to the dashboard:

```sh
pnpm --filter @gda/control-plane run ensure:artifacts-push-subscription -- \
  --repository-name <repository-name>
```

If Wrangler does not support the source yet, create the subscription in the dashboard or use the real Artifacts event smoke from `docs/deployment.md` to validate the event path directly.

## Troubleshooting

### MCP Login Returns HTML

Managed OAuth is not active for the Access application, or the request is hitting the wrong Access app. Verify:

```sh
curl -i "https://control-plane.example.com/mcp"
```

Expected unauthenticated result: `401 Unauthorized` with a `WWW-Authenticate` header.

### Build Not Starting

If Git push succeeds but no build appears, the app repository probably does not have push-event wiring yet. Repair the subscription, then push a new commit so a fresh `pushed` event is emitted.

### Dashboard Approval Is Unauthorized

The dashboard forwards its inbound Access JWT to the control plane over a service binding. Confirm the token's audience matches the control plane's `POLICY_AUD`. Using separate Access applications with identical user policies still produces different audience tags.

### Wrong App Or Slug

The model should treat the user-selected slug as the only route identity. Generated repository names are infrastructure handles, not public app slugs. Ask the model to list apps and reuse the app whose slug matches the user's request.
