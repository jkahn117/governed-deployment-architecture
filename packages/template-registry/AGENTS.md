# Template Registry Package

- Template catalog metadata and validation contracts belong here once implementation begins.
- Two template kinds exist: the `static-app` Vinext static/content starter and the
  `worker-app` starter (Hono API + D1 + Vite React SPA). Both currently use the
  `wfp-worker` deploy target. The static starter's Vinext runtime is platform-owned;
  the worker-app module contains tenant-authored API code while deployment wiring
  and capability bindings remain platform-owned.
- Each catalog entry must declare its `artifactContract`, the platform-owned
  `buildCommand` (`pnpm run build`), and `outputDirectory` (`dist`). The template
  README should explain the tenant-facing contract without duplicating package pins.
- Do not add arbitrary framework detection during the prototype phase.
