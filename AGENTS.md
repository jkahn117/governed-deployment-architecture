# Governed Deployment Architecture

Prototype of a multi-tenant deployment architecture with a focus on the control plane architecture that enforces policy and allows tenants to deploy versioned applications to the Cloudflare platform.

Remember that this is a prototype. Defer functionality that is not required for a prototype. Our focus is exploration.

This is a monorepo containing web services and CLI tools.
Use pnpm workspaces to manage dependencies.
See each package's AGENTS.md for specific guidelines.

## Project References

- Domain terms: `docs/glossary.md` (291 lines — fetch only when terminology is unclear)
- Architecture decisions: `docs/adr/*.md` (4 ADRs, read individually by number)
- Control plane structure: `apps/control-plane/AGENTS.md` (now 95 lines — read when working in that package)
- Deployment runbook: `docs/deployment.md` (446 lines — read only when deploying to live environment)

## Coding

- Always use Typescript.
- Tailwind v4 + shadcn for UI. Zod v4 for validation. Drizzle for ORM.
- Always use double quotes. Two spaces for indents, never tabs. Semicolons at end of lines.
- Always include concise, readable comments in code to explain purpose. New exported APIs, route handlers, in-memory prototype state, policy boundaries, and side-effect placeholders must have comments that describe what the code does and why it exists in the prototype.
- Always use `wrangler types` to generate types for a Cloudflare projects, only use `wrangler-types` project if absolutely needed, but explain why.
- Cloudflare bindings are the only path for an operation the binding supports. Never add a REST/account-API-token fallback (or any other fallback) for a binding-native operation unless there is an explicit, documented reason. A fallback adds an unrelated auth dependency, can mask the real binding failure, and carries other considerations (token scope/rotation, audit attribution, rate limits, network egress) beyond "just call REST". If a binding genuinely lacks an operation, confirm the gap against `wrangler types` output and record the reason in a comment (and an ADR if it crosses a policy boundary).
- Do not duck-type binding handles. Trust the generated `wrangler types` contract and call methods directly. Binding handles are often callable RPC stubs, so `typeof handle === "function"` — guarding them with an `isRecord`/`typeof === "object"` check (as `isRecord` does) silently rejects valid stubs and produces misleading "not supported" errors (see commit 77ee9af and the Artifacts repo-token false-negative).

## Workflow

- Read `docs/glossary.md` only when terminology questions arise (not at session start).
- Use `apps/control-plane/AGENTS.md` module map to navigate control plane code without reading files speculatively.
- Before filing ADRs or changing policy boundaries, check existing ADRs first: `docs/adr/0001` (WFP deploy), `0002` (artifact store), `0003` (D1 lifecycle), `0004` (Artifacts repos).
- Archive non-durable work (handoffs, runbooks that are superseded) to `docs/archive/` instead of deleting.

## Communication

- Always be concise and to the point.

## Work Style

- For multi-step or non-trivial tasks, state your plan before executing.
- When touching policy boundaries (identity, quota, audit sequencing), explicitly confirm the constraint applies before implementing.
- Fix-commit pattern: commits labeled `fix(scope): stabilize X` usually indicate prototype stabilization work, not new features; focus on verification and minimal changes.
- When replacing SHIMs, verify the replacement meets the same contract as the shim before removing the marker.

## Git Hygiene

- Do not stage or commit session handoff files, including `docs/session-handoff.md`, unless the user explicitly asks to commit that exact file.
