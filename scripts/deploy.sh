#!/usr/bin/env bash

set -euo pipefail

# Deploys all platform apps in the required order:
#   1. ai-gatekeeper  — must exist before control-plane service binding resolves
#   2. control-plane  — must exist before app-router service binding resolves
#   3. tail-worker    — must exist before app-router declares it as a tail consumer
#   4. app-router     — depends on control-plane (service binding) + tail-worker
#   5. dashboard      — built first (Vinext requires a build step before deploy)
#
# Run from the repo root:
#   pnpm run deploy

deploy_configs=(
  "apps/ai-gatekeeper/wrangler.jsonc"
  "apps/app-router/wrangler.jsonc"
  "apps/control-plane/wrangler.jsonc"
  "apps/dashboard/wrangler.jsonc"
  "apps/tail-worker/wrangler.jsonc"
)

for deploy_config in "${deploy_configs[@]}"; do
  if [[ ! -f "$deploy_config" ]]; then
    echo "Missing $deploy_config; copy the adjacent wrangler.example.jsonc and configure it." >&2
    exit 1
  fi
done

echo "==> Building dashboard..."
GDA_WRANGLER_CONFIG=wrangler.jsonc pnpm --filter @gda/dashboard run build

echo "==> Deploying ai-gatekeeper..."
pnpm --filter @gda/ai-gatekeeper run deploy

echo "==> Deploying control-plane..."
pnpm --filter @gda/control-plane exec wrangler deploy -c wrangler.jsonc

echo "==> Deploying tail-worker..."
pnpm --filter @gda/tail-worker run deploy

echo "==> Deploying app-router..."
pnpm --filter @gda/app-router run deploy

echo "==> Deploying dashboard..."
pnpm --filter @gda/dashboard run deploy

echo "==> All apps deployed."
