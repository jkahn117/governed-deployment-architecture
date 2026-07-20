---
name: static-app-building
description: Create or modify static apps that fit the platform-owned starter. Use this only for simple sites with no durable data, database, API, server logic, or AI/chatbot feature. For new GDA apps, obtain the starter by creating/reusing the app through MCP, preparing its source repository, and cloning the platform-seeded repository; do not create a custom framework, Worker, Vite, or deployment setup from scratch.
---

# Static App Building

Use this skill to guide a model toward apps that fit the initial governed
deployment surface. The goal is a narrow, repeatable path for static or simple
server-rendered apps. The prototype implementation uses `vinext`, Cloudflare's
Vite implementation of the Next.js API surface, but users do not need to know
that detail.

## Build Contract

Build apps that stay inside the platform-owned static app starter contract.

- Start by selecting the static app starter through `list_templates`. For a new
  hosted app, create/reuse the app, run `prepare_source_repository`, then clone
  the prepared source repository; that repository is already forked from the
  platform-owned static app starter.
- If MCP auth is missing or the GDA tools are unavailable, stop and ask the user
  to run `opencode mcp auth gda`. Do not build a local substitute.
- Preserve the selected starter's structure instead of replacing it with a new
  shell.
- Keep app code within the supported Next.js-compatible surface.
- Avoid custom Vite, Worker, or deployment wiring during the prototype phase.
- Do not add D1, Drizzle, R2, auth, or artifact-staging metadata to the base
  starter unless the user is explicitly working on a template variant.
- Let the governed deployment platform own Cloudflare resource creation,
  bindings, routing, and deployment.
- Do not add npm dependencies, run package-manager install commands, or create
  workspace files such as `pnpm-workspace.yaml`. If a requested feature appears
  to require a package that is not already available, stop and ask for a
  platform/template update instead of changing dependency files.

## Editable Surface

Source-change policy denies pushes that touch platform-owned files. Keep changes
inside the selected template's editable paths and the shared docs allowlist.

- Do not edit `package.json`, lockfiles, `pnpm-workspace.yaml`, `wrangler.jsonc`,
  build config, or generated output.
- Before committing or pushing, run `git diff --name-only` and confirm every
  changed path is in the template editable surface or one of `README.md`,
  `docs/`, `LICENSE`, `.gitignore`. If any other path appears, revert only your
  own unsupported change before continuing.

## Starting A Project

When creating a new app:

1. Choose the static app starter before making structural changes.
2. Use the starter's default layout, scripts, and runtime assumptions.
3. Add only the product code needed for the user's requested app.
4. Keep the first version simple enough to validate and deploy through the
   governed path.

When modifying an existing app, preserve its current structure unless the user
explicitly asks for a larger rework. If the app cannot fit the static app starter
contract, report the mismatch instead of forcing deployment compatibility.

## Shaping The App

Default to a simple content-led or server-rendered app unless the requested
workflow needs durable state, files, identity, or background work.

- Use React simply and rely on the starter's tooling.
- Avoid unnecessary client state and speculative abstractions.
- Build the first viewport around the requested product, not generic dashboard
  chrome.
- Keep copy concrete and product-specific.
- When the operator asks for a visible demo change, make the change obvious in
  the first viewport: update headline/body copy, add a clearly labeled section,
  or change prominent visual content. Avoid tiny metric/card/version-label edits
  that are hard to verify in a smoke test.
- Add full-stack features only for requested workflows.
- Keep server boundaries narrow and easy for the platform to validate.

## Persistence And Storage

Do not add storage speculatively.

- Use browser storage only for device-local preferences and temporary UI state.
- Use platform-backed storage only after the product needs durable data.
- Treat R2, KV, Durable Objects, and other bindings as future template extensions
  until the control plane exposes their governed contracts.

## Authentication

Do not add authentication speculatively.

- Use a platform-provided identity signal only when the governed runtime defines
  one.
- Use external OAuth or public sign-in only when the user explicitly asks for it
  and the platform supports the required template variant.
- Keep authorization decisions in server-side code.

## Local Validation

Before handing off to deployment:

1. Run the app's normal build command for local feedback.
2. Run the starter's validation command when available.
3. Start the local dev server when the model environment supports previewing.
4. Test the relevant user flows manually when a browser is available.
5. Fix build failures, broken routes, and visible runtime issues before calling
   the app ready.

This local validation does not create the deployable artifact of record. The
control plane performs the canonical build during the hosting workflow.

## Handoff To Deployment

When the user asks to deploy, publish, inspect versions, or manage production
status, finish local validation and then use the `static-app-hosting` workflow.
