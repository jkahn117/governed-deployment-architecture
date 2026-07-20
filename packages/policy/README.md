# Policy Package

`@gda/policy` contains pure policy and quota evaluators for the governed
deployment prototype.

The package is a library imported by the control plane. It does not read from
storage, call Cloudflare services, issue credentials, or start builds. The control
plane supplies current state, quota usage, template metadata, decision ids, and
timestamps; policy returns an auditable `PolicyDecision`.

Architecture intent:

- Keep write authorization deterministic and testable.
- Expose operation-level functions shared by every template.
- Run shared tenant, app, target, and quota checks before template-specific
  checks.
- Deny quota overflow instead of pruning retained records.

Current operations:

- `evaluateCreateAppPolicy`
- `evaluatePrepareSourceRepositoryPolicy`
- `evaluateSourceChangePolicy`
- `evaluateBuildPromotionPolicy`

Template contract checks currently enforce:

- Template kind must be supported (`static-app` or `worker-app`).
- The kind's declared deploy target must match the supported runtime map. Both
  current kinds use `wfp-worker`: static apps carry a platform-owned Vinext
  runtime, while worker apps carry a tenant-authored module plus platform bindings.
- Build command must remain `pnpm run build` for every kind.
- Output directory must remain `dist` for every kind.
- Source changes must stay under the template editable paths.
- Only the app deploy branch can trigger the build path.
- Only the single `production` deployment target is supported.

The build command, output directory, and kind->deploy-target map are
platform-owned: tenants pick a template but never its build shape or serving
target. New template kinds reuse the same exported operation functions and add
their entry to the kind->deploy-target map behind the same policy boundary.
