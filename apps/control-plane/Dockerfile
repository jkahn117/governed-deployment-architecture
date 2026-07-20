# Build runner image for the canonical app build pipeline.
#
# Extends the Cloudflare Sandbox base image (its tag must match the
# @cloudflare/sandbox SDK version the Worker imports). Source is checked out from
# Artifacts at build time; the image intentionally does not bake template source.
FROM docker.io/cloudflare/sandbox:0.12.1

# pnpm is the workspace package manager; pin to the repo's version for parity.
# The base image ships Node + npm but not corepack, so install pnpm via npm.
RUN npm install -g pnpm@11.3.0
