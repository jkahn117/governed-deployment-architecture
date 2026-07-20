# Static App Starter Template

- This template is the initial tenant app contract for the prototype.
- Follow this template's `README.md` and `@gda/template-registry` metadata for the built-output contract and exclusions.
- Do not add `wrangler.jsonc`, D1, R2, Drizzle, auth, AI bindings, or custom deployment wiring to the base starter.
- If the requested app needs durable data or governed AI, use a supported worker-app template path instead of extending the static starter ad hoc.
- Do not add npm dependencies or create workspace files. Dependency changes are
  platform-owned template changes, not tenant app edits; source-change policy
  denies `package.json`, lockfile, and `pnpm-workspace.yaml` changes.
