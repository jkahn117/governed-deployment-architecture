# Governed Deployment Architecture

Prototype of a multi-tenant deployment architecture with a focus on the control plane architecture that enforces policy and allows tenants to deploy versioned applications to the Cloudflare platform.

Remember that this is a prototype. Defer functionality that is not required for a prototype. Our focus is exploration.

This is a monorepo containing web services and CLI tools.
Use pnpm workspaces to manage dependencies.
See each package's AGENTS.md for specific guidelines.

## Project References

- Domain terms: `docs/glossary.md` — fetch only when terminology is unclear
- Architecture decisions: `docs/adr/*.md` — read individually by number
- Knowledge management convention: `docs/conventions/decision-artifacts.md` — read at session start; defines where artifacts live, ADR-worthy criteria, and the promotion pipeline
- Control plane structure: `apps/control-plane/AGENTS.md` — read when working in that package
- Deployment runbook: `docs/deployment.md` — read only when deploying to live environment

## Coding

- Follow YAGNI principles.
- Tailwind v4 + shadcn for UI. Zod v4 for validation. Drizzle for ORM.
- Include concise comments explaining purpose. New exported APIs, route handlers, in-memory prototype state, policy boundaries, and side-effect placeholders must describe what the code does and why it exists in the prototype. All code modules must include higher-level framing comments so the module's role in the system is clear; trivial blocks may be skipped if the caller documents their purpose.
- Always use `wrangler types` to generate types for Cloudflare projects, only use `wrangler-types` project if absolutely needed, but explain why.

## Cloudflare Resource Access

- **Manager pattern.** Wrap Cloudflare bindings behind manager facades (`*Manager` interface + `create*Manager` + `resolve*Manager` factories), not direct `env` access. The single composition root (`compose.ts` in each app) is the only importer of `bindings.ts` and `resolve-*`; domain code takes `Services`.
- **Binding-only.** Managers delegate binding-native operations directly to the binding handle — no REST/account-API-token fallback. A fallback adds an unrelated auth dependency, can mask the real binding failure, and carries other considerations (token scope/rotation, audit attribution, rate limits, network egress). If a binding genuinely lacks an operation, confine the REST adapter to its own module with a comment explaining why, and record it in an ADR if it crosses a policy boundary.
- **No duck-typing.** Trust the generated `wrangler types` contract and call binding methods directly. Binding handles are often callable RPC stubs, so `typeof handle === "function"` — guarding them with `isRecord`/`typeof === "object"` silently rejects valid stubs (see commit 77ee9af and the Artifacts repo-token false-negative).

## Workflow

- Read `docs/glossary.md` only when terminology questions arise (not at session start).
- Read `docs/conventions/decision-artifacts.md` at session start — it defines where artifacts live (`.scratch/` vs `docs/` vs `docs/adr/`), ADR-worthy criteria, and the soft-gate promotion pipeline. Planning and wayfinding work goes in `.scratch/`, never `docs/`.
- Use `apps/control-plane/AGENTS.md` module map to navigate control plane code without reading files speculatively.
- Before filing ADRs or changing policy boundaries, check existing ADRs first: `docs/adr/0001` (WFP deploy), `0002` (artifact store), `0003` (D1 lifecycle), `0004` (Artifacts repos).
- Archive non-durable work (handoffs, runbooks that are superseded) to `docs/archive/` instead of deleting.

## Work Style

- For multi-step or non-trivial tasks, state your plan before executing.
- When touching policy boundaries (identity, quota, audit sequencing), explicitly confirm the constraint applies before implementing.
- Fix-commit pattern: commits labeled `fix(scope): stabilize X` usually indicate prototype stabilization work, not new features; focus on verification and minimal changes.
- When replacing SHIMs, verify the replacement meets the same contract as the shim before removing the marker.

## Git Hygiene

- Do not stage or commit session handoff files, including `docs/session-handoff.md`, unless the user explicitly asks to commit that exact file.
