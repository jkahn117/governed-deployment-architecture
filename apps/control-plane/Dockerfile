# Build runner image for the canonical app build pipeline.
#
# Extends the Cloudflare Sandbox base image (its tag must match the
# @cloudflare/sandbox SDK version the Worker imports).
#
# Tenant APP SOURCE is checked out from Artifacts at build time — it is never
# baked here. What IS baked is the golden TEMPLATE BASELINE, which serves two
# distinct purposes the Artifacts checkout cannot:
#   1. platformOwnedTemplateOverlayCommand (source-checkout.ts) refreshes every
#      platform-owned file in a long-lived tenant fork from the CURRENT baseline
#      on each build, so platform fixes reach existing forks. That overlay is
#      guarded on `test -d /templates/<templateId>` and silently no-ops when the
#      baseline is absent, leaving forks pinned to their fork-time build config.
#   2. Apps with no source repository build from `template-baseline`
#      (source-selection.ts), whose checkout asserts this path exists.
FROM docker.io/cloudflare/sandbox:0.12.1

# pnpm is the workspace package manager; pin to the repo's version for parity.
# The base image ships Node + npm but not corepack, so install pnpm via npm.
RUN npm install -g pnpm@11.3.0

# Bake each golden template baseline. Directory names MUST match the template ids
# in @gda/template-registry, because the runner resolves /templates/<templateId>
# from the app's template id. The build context is the repo root (see
# image_build_context in wrangler.jsonc), so these paths are repo-relative.
#
# Source only: .dockerignore already strips node_modules/dist/.next/.vinext, and
# the build's install-dependencies stage runs pnpm install in the workspace, so
# there is deliberately no pnpm install here — it would only pre-warm a cache
# while inflating the image the registry has to carry.
COPY templates/static-app-starter /templates/static-app-starter
COPY templates/worker-app-starter /templates/worker-app-starter
