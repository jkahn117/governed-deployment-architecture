# Build Lifecycle Package

- Pure model of the canonical build lifecycle: record/event factories and the
  stage state machine for Queue/Workflow-driven builds.
- No side effects and no Cloudflare bindings; orchestration lives in the
  control-plane Worker (`apps/control-plane/src/builds/`, with outbound
  adapters under `apps/control-plane/src/platforms/`).
- Keep canonical build state distinct from transient build-session state.
- Do not add executable build runners until the runtime choice is made.
