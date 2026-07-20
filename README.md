# Governed Deployment Architecture

Building apps is fast thanks to AI-assisted development tools. But deploying those apps into an environment an organization can trust is still hard.

Whether an app is vibe coded, hand-built, or somewhere in between, putting it into an enterprise, school, university, or other institution means answering the same questions: Who created it? What data and services can it access? How is it built? Who can approve it for production? What happens when it changes? Giving every builder or AI tool direct access to cloud infrastructure may be fast, but it bypasses the controls these organizations need.

This project explores a governed deployment path that preserves the speed of modern app building while keeping identity, policy, infrastructure, and production promotion under platform control. People and AI-assisted tools can create and change applications, but the platform decides how those applications are built, what capabilities they receive, and when they can be published.

This repository is a working prototype, not a production platform. It implements a "governed deployment" model on Cloudflare through managed Git repositories, policy evaluation, canonical builds, human preview approval, and isolated tenant applications.

## The Core Challenge

AI coding tools make it easy to produce and change application code. Deployment is harder to delegate safely because it crosses identity, policy, quota, audit, and infrastructure boundaries. Institutions that want to offer hosting to their constituents need the ability to govern usage, content, and access to features on their platform. An open cloud account or off-the-shelf hosting environment is unlikely to meet their needs while allowing simple interactions, such as:

```text
Build a static site for Acme Widgets and deploy it.
```

This prototype aims to demonstrate how to use [Cloudflare Developer Platform](https://www.cloudflare.com/developer-platform/) primitives to build a flexible, governed platform to host everything from simple websites to more complex web applications in a trusted environment.

## Reference Architecture

![Governed deployment control plane and data plane](docs/reference-architecture.png)

The diagram captures the control-plane/data-plane split that motivated the prototype, not the current component inventory. It predates the Artifacts → Queue → Workflow → Sandbox → R2 build path and the SQLite-backed control-plane Durable Object; its tiered policy profiles and rich reporting surfaces remain aspirational. The implemented request and build flows are documented in [`control-plane-flow.md`](docs/architecture/control-plane-flow.md) and [`build-pipeline.md`](docs/architecture/build-pipeline.md).

## What It Shows

- **One identity boundary.** Cloudflare Access authenticates dashboard, HTTP, and remote MCP callers. The control plane derives tenant and actor identity from the verified token; operation inputs never accept those identifiers.
- **MCP as an adapter, not the authority.** A shared operation catalog defines contracts and exposure. MCP presents model-safe operations while human-only operations, including approval, remain outside the MCP tool surface.
- **Git push as the build trigger.** Each app receives a Cloudflare Artifacts repository forked from a platform-owned golden template. A repository `pushed` event enters the control plane through a Queue.
- **A canonical platform build.** A Cloudflare Workflow checks out the exact source commit in a Sandbox, computes the source diff, evaluates policy, builds the app, and stores the output archive in R2. Local output is never promoted directly.
- **Preview before production.** The build session exposes live status and a preview. The Workflow waits until an authenticated tenant user approves the preview through the dashboard.
- **Platform-owned deployment.** Promotion creates an immutable app version and publishes the archive into a Workers for Platforms dispatch namespace. The app router resolves `<slug>.apps.example.com` to the active User Worker.
- **Governed capabilities.** Worker apps can receive platform-provisioned D1 and AI bindings through explicit capability grants. Tenant AI calls pass through a shared gatekeeper that applies per-app request quotas.

## End-To-End Flow

1. A human authenticates an MCP client through Cloudflare Access.
2. The model lists templates, creates or reuses an app, and asks the control plane to prepare its Artifacts source repository.
3. The model clones the seeded repository, edits within the selected template contract, commits, and pushes with a short-lived repository credential.
4. The Artifacts push event reaches the control-plane Queue. The control plane records a build attempt and starts the canonical build Workflow.
5. Sandbox checks out the commit, evaluates source-change policy, builds the app, archives the output in R2, and exposes a preview.
6. The model reports the preview and dashboard links, then stops.
7. A human approves in the dashboard. The Workflow evaluates promotion policy, creates an immutable app version, and publishes the User Worker.
8. The app router serves the active deployment at its platform-owned hostname.

## Current Scope

- A static/content app starter whose canonical build emits a platform-owned Vinext Worker runtime and browser assets.
- A worker-app starter with a Hono API, Vite React UI, platform-provisioned D1, and optional governed Workers AI access.
- A Hono control-plane Worker with typed HTTP operations and a co-located `/mcp` endpoint.
- A dashboard for app status, build logs, preview inspection, approval, deployment state, and prototype metrics.
- A hostname-based app router backed by Workers for Platforms dispatch.
- Durable build orchestration with Workflows, Durable Objects, Sandbox, R2, Artifacts, Queues, and a transient build-session Agent.

## Prototype Boundaries

This code is intended to make the architecture discussable and testable. It is not ready to operate as a general-purpose multi-tenant service.

- Identity currently assumes one authenticated human maps to one tenant.
- Control-plane records share one SQLite-backed Durable Object instance.
- App-level Artifacts event subscription is attempted automatically but remains a best-effort account API side effect.
- The policy engine covers the prototype's template, ownership, source-change, quota, and promotion decisions; tiered plans and a full admin model are deferred.
- Platform overview and some operational surfaces still have prototype admin authorization shims.
- Retention quotas block promotion but do not automatically prune old versions.
- Framework support is limited to the two platform-owned starters.
- Live Workers for Platforms publishing is disabled in example configuration and must be explicitly enabled by an operator.
- Resource provisioning and deployment still require manual account setup.

## Repo Map

- `apps/control-plane`: governed operations, `/mcp`, policy sequencing, build workflow, Artifacts integration, D1 lifecycle, and WFP deployment adapter.
- `apps/app-router`: public app router that maps app slugs to WFP User Workers.
- `apps/dashboard`: human approval and status UI.
- `apps/ai-gatekeeper`: centralized Workers AI access and per-app quota boundary.
- `apps/tail-worker`: tenant app log capture for the dashboard.
- `skills/`: model instructions copied into OpenCode or another MCP-capable client for app building and hosting.
- `templates/`: platform-owned starter app baselines.
- `packages/`: shared contracts, operation catalog, policy, build lifecycle, DB, and template registry packages.
- `docs/`: deployment, demo, local testing, architecture, and ADR docs.

## Local Development

Prerequisites are Node.js, pnpm, and Docker when running the Sandbox-backed local Worker path.

```sh
pnpm install
```

Run the control plane and dashboard together:

```sh
pnpm run dev
```

Run repository checks:

```sh
pnpm run typecheck
pnpm -r --if-present test
```

Or work on the control plane directly:

```sh
pnpm --filter @gda/control-plane run dev
pnpm --filter @gda/control-plane run test
pnpm --filter @gda/control-plane run typecheck
```

See [`docs/local-live-test.md`](docs/local-live-test.md) for the local Worker and smoke-test workflow.

## Demo And Deployment

For the live demo path, read these in order:

1. [`docs/deployment.md`](docs/deployment.md) configures account resources, Access, DNS/TLS, secrets, golden repositories, routes, and Workers.
2. [`docs/demo-flow.md`](docs/demo-flow.md) configures an OpenCode project with the model skills and remote MCP server, then walks through the human approval flow.

## Key References

- [`docs/deployment.md`](docs/deployment.md): live platform setup and smoke tests.
- [`docs/demo-flow.md`](docs/demo-flow.md): end-user OpenCode + MCP demo flow.
- [`docs/architecture/control-plane-flow.md`](docs/architecture/control-plane-flow.md): control-plane request flow and policy boundaries.
- [`docs/architecture/build-pipeline.md`](docs/architecture/build-pipeline.md): source checkout, canonical build, approval, and promotion flow.
- [`docs/adr/`](docs/adr/): architecture decision records.
- [`docs/glossary.md`](docs/glossary.md): domain terminology.

## Useful Commands

```sh
pnpm -r --if-present build
pnpm run typecheck
pnpm -r --if-present test
pnpm --filter @gda/control-plane run types
```

## License

The project is released under the [Unlicense](UNLICENSE). See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for incorporated third-party material.
