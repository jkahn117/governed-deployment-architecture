#!/usr/bin/env bash

set -euo pipefail

# Proves the real Artifacts push-event path: create/prepare an app repository,
# clone it with a short-lived token, push a real Git commit, then wait for the
# control plane to observe the Artifacts repo.pushed event and create a build.

run_id="${RUN_ID:-$(date +%Y%m%d%H%M%S)}"
control_plane_url="${CONTROL_PLANE_URL:-}"
access_url="${ACCESS_URL:-}"
app_name="${APP_NAME:-Artifacts Event Smoke $run_id}"
app_slug="${APP_SLUG:-artifacts-event-smoke-$run_id}"
template_id="${TEMPLATE_ID:-static-app-starter}"
template_version_id="${TEMPLATE_VERSION_ID:-static-app-starter@0.1.0}"
deploy_branch="${DEPLOY_BRANCH:-main}"
tenant_id="${TENANT_ID:-tenant-demo}"
actor_id="${ACTOR_ID:-actor-demo}"
auth_mode="${AUTH_MODE:-access}"
approve_build="${APPROVE_BUILD:-false}"
keep_workdir="false"
skip_subscription_prompt="false"
poll_timeout_seconds="${POLL_TIMEOUT_SECONDS:-300}"

usage() {
  cat <<'EOF'
Usage: scripts/live-artifacts-event-smoke.sh --control-plane-url URL [options]

Creates a static app, prepares its Artifacts repository, pushes a real commit,
waits for the real Artifacts repo.pushed event to create a build, optionally
stops at preview-ready for human approval unless --approve is provided.

Options:
  --control-plane-url URL     Deployed control-plane origin.
  --access-url URL            Access app URL for cloudflared login hints.
                              Defaults to --control-plane-url/health.
  --app-name NAME             App name. Default: Artifacts Event Smoke <run-id>.
  --app-slug SLUG             App slug. Default: artifacts-event-smoke-<run-id>.
  --auth-mode access|dev      Access JWT via cloudflared or dev x-gda headers.
                              Default: access.
  --tenant-id ID              Dev-mode tenant id. Default: tenant-demo.
  --actor-id ID               Dev-mode actor id. Default: actor-demo.
  --approve                   Approve preview and wait for active deployment.
  --skip-approve              Stop after preview-ready instead of approving.
  --skip-subscription-prompt  Do not pause to confirm the repo push subscription.
  --keep-workdir              Keep the temporary Git checkout for inspection.
  --timeout SECONDS           Poll timeout. Default: 300.
  -h, --help                  Show this help.

Environment variables with the same uppercase names can also set these values.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --)
      shift
      ;;
    --control-plane-url)
      control_plane_url="$2"
      shift 2
      ;;
    --access-url)
      access_url="$2"
      shift 2
      ;;
    --app-name)
      app_name="$2"
      shift 2
      ;;
    --app-slug)
      app_slug="$2"
      shift 2
      ;;
    --auth-mode)
      auth_mode="$2"
      shift 2
      ;;
    --tenant-id)
      tenant_id="$2"
      shift 2
      ;;
    --actor-id)
      actor_id="$2"
      shift 2
      ;;
    --approve)
      approve_build="true"
      shift
      ;;
    --skip-approve)
      approve_build="false"
      shift
      ;;
    --skip-subscription-prompt)
      skip_subscription_prompt="true"
      shift
      ;;
    --keep-workdir)
      keep_workdir="true"
      shift
      ;;
    --timeout)
      poll_timeout_seconds="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$control_plane_url" ]]; then
  echo "Missing --control-plane-url or CONTROL_PLANE_URL." >&2
  usage >&2
  exit 2
fi

control_plane_url="${control_plane_url%/}"

if [[ -z "$access_url" ]]; then
  access_url="$control_plane_url/health"
fi

access_url="${access_url%/}"

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 2
  fi
}

require_command curl
require_command git
require_command jq
require_command mktemp
require_command node

print_body() {
  if jq empty >/dev/null 2>&1 <<<"$1"; then
    jq . <<<"$1" >&2
  else
    printf '%s\n' "$1" >&2
  fi
}

headers=()

if [[ "$auth_mode" == "access" ]]; then
  require_command cloudflared
  echo "Authenticating to Cloudflare Access: $access_url" >&2
  access_status="$(cloudflared access curl "$control_plane_url/health" \
    -sS \
    -o /dev/null \
    -w '%{http_code}')"

  if [[ "$access_status" -ge 300 && "$access_status" -lt 400 ]]; then
    echo "cloudflared access curl was not accepted by the control-plane edge (HTTP $access_status)." >&2
    echo "Run 'cloudflared access login \"$access_url\"' and retry." >&2
    exit 1
  fi
elif [[ "$auth_mode" == "dev" ]]; then
  headers=(-H "x-gda-tenant-id: $tenant_id" -H "x-gda-actor-id: $actor_id")
else
  echo "--auth-mode must be either 'access' or 'dev'." >&2
  exit 2
fi

api_body=""
api_status=""

# Calls one control-plane operation and stores the JSON body/status in globals.
call_operation() {
  local operation="$1"
  local body="$2"
  local response

  if [[ "$auth_mode" == "access" ]]; then
    response="$(cloudflared access curl \
      "$control_plane_url/operations/$operation" \
      -sS \
      -w '\n%{http_code}' \
      -H "content-type: application/json" \
      --data "$body")"
  else
    response="$(curl -sS -w '\n%{http_code}' \
      "$control_plane_url/operations/$operation" \
      -H "content-type: application/json" \
      "${headers[@]}" \
      --data "$body")"
  fi

  api_status="${response##*$'\n'}"
  api_body="${response%$'\n'*}"

  if [[ "$api_status" -lt 200 || "$api_status" -ge 300 ]]; then
    echo "Operation $operation failed with HTTP $api_status:" >&2
    print_body "$api_body"
    exit 1
  fi
}

echo "Creating app: $app_name ($app_slug)" >&2
create_body="$(jq -cn \
  --arg name "$app_name" \
  --arg slug "$app_slug" \
  --arg templateId "$template_id" \
  --arg templateVersionId "$template_version_id" \
  '{name:$name, slug:$slug, templateId:$templateId, templateVersionId:$templateVersionId}')"
call_operation "createApp" "$create_body"
app_id="$(echo "$api_body" | jq -r '.app.id')"

echo "Preparing source repository and minting write token..." >&2
call_operation "prepareSourceRepository" "$(jq -cn --arg appId "$app_id" '{appId:$appId}')"
git_remote_url="$(echo "$api_body" | jq -r '.sourceRepository.gitRemoteUrl')"
repository_name="$(echo "$api_body" | jq -r '.sourceRepository.repositoryName')"
artifacts_namespace="$(echo "$api_body" | jq -r '.sourceRepository.artifactsNamespace')"
git_password="$(echo "$api_body" | jq -r '.credential.password')"
credential_expires_at="$(echo "$api_body" | jq -r '.credential.expiresAt')"

if [[ -z "$git_remote_url" || "$git_remote_url" == "null" ]]; then
  echo "prepareSourceRepository did not return sourceRepository.gitRemoteUrl." >&2
  print_body "$api_body"
  exit 1
fi

if [[ -z "$git_password" || "$git_password" == "null" ]]; then
  echo "prepareSourceRepository did not return a write credential." >&2
  print_body "$api_body"
  exit 1
fi

if [[ -z "$repository_name" || "$repository_name" == "null" ]]; then
  echo "prepareSourceRepository did not return sourceRepository.repositoryName." >&2
  print_body "$api_body"
  exit 1
fi

if [[ -z "$artifacts_namespace" || "$artifacts_namespace" == "null" ]]; then
  echo "prepareSourceRepository did not return sourceRepository.artifactsNamespace." >&2
  print_body "$api_body"
  exit 1
fi

confirm_artifacts_subscription() {
  if [[ "$skip_subscription_prompt" == "true" ]]; then
    return
  fi

  cat >&2 <<EOF

Before this smoke pushes a commit, confirm the repo-level Artifacts event
subscription exists. Push events are not replayed for subscriptions created later.

Create or verify this subscription in the Cloudflare dashboard:
  Queue:      gda-artifacts-push-events
  Source:     artifacts.repo
  Event:      pushed
  Namespace:  $artifacts_namespace
  Repository: $repository_name

Current Wrangler does not expose artifacts.repo subscriptions yet. This helper
prints the intended command/dashboard fallback:
  pnpm --filter @gda/control-plane run ensure:artifacts-push-subscription -- \\
    --namespace "$artifacts_namespace" \\
    --repository-name "$repository_name" \\
    --dry-run

EOF

  if [[ -t 0 ]]; then
    read -r -p "Press Enter once the subscription exists, or Ctrl-C to stop." _
  else
    echo "Non-interactive shell; continuing without confirmation." >&2
  fi
}

confirm_artifacts_subscription

workdir="$(mktemp -d -t gda-artifacts-event-smoke.XXXXXX)"
checkout_dir="$workdir/source"

cleanup() {
  if [[ "$keep_workdir" == "true" ]]; then
    echo "Kept workdir: $workdir" >&2
  else
    rm -rf "$workdir"
  fi
}
trap cleanup EXIT

echo "Cloning prepared repository into $checkout_dir" >&2
git -c "http.extraHeader=Authorization: Bearer $git_password" \
  clone "$git_remote_url" "$checkout_dir" >/dev/null

if [[ ! -f "$checkout_dir/app/page.tsx" ]]; then
  echo "Cloned repository does not contain app/page.tsx; golden template fork may be missing." >&2
  echo "Checkout: $checkout_dir" >&2
  keep_workdir="true"
  exit 1
fi

echo "Applying allowed static-app edit under app/page.tsx" >&2
PAGE_FILE="$checkout_dir/app/page.tsx" RUN_ID="$run_id" node <<'NODE'
const { readFileSync, writeFileSync } = require("node:fs");

const pageFile = process.env.PAGE_FILE;
const runId = process.env.RUN_ID;

if (pageFile === undefined || runId === undefined) {
  throw new Error("PAGE_FILE and RUN_ID are required");
}

const source = readFileSync(pageFile, "utf8");
const updated = source.replace(
  "Build a simple site inside a clear platform contract.",
  `Real Artifacts event smoke ${runId}.`,
);

if (updated === source) {
  throw new Error("expected static starter headline was not found");
}

writeFileSync(pageFile, updated);
NODE

git -C "$checkout_dir" status --short >&2
git -C "$checkout_dir" add app/page.tsx
git -C "$checkout_dir" \
  -c user.name="GDA Smoke" \
  -c user.email="gda-smoke@example.invalid" \
  commit -m "test: prove artifacts event delivery" >/dev/null
pushed_commit_sha="$(git -C "$checkout_dir" rev-parse HEAD)"

echo "Pushing commit $pushed_commit_sha to $deploy_branch using credential expiring at $credential_expires_at" >&2
git -C "$checkout_dir" \
  -c "http.extraHeader=Authorization: Bearer $git_password" \
  push origin "HEAD:$deploy_branch" >/dev/null

find_body="$(jq -cn \
  --arg appId "$app_id" \
  --arg deployBranch "$deploy_branch" \
  --arg commitSha "$pushed_commit_sha" \
  '{appId:$appId, deployBranch:$deployBranch, commitSha:$commitSha}')"

echo "Waiting for Artifacts event to create build attempt..." >&2
deadline=$((SECONDS + poll_timeout_seconds))
build_attempt_id=""
while true; do
  call_operation "findBuildAttemptBySource" "$find_body"
  build_attempt_id="$(echo "$api_body" | jq -r '.buildAttempt.id // empty')"
  build_status="$(echo "$api_body" | jq -r '.buildAttempt.status // empty')"

  if [[ -n "$build_attempt_id" ]]; then
    break
  fi

  if (( SECONDS >= deadline )); then
    echo "Timed out waiting for a build attempt from the real Artifacts push event." >&2
    echo "Ensure the repo-level Artifacts push subscription exists:" >&2
    echo "pnpm --filter @gda/control-plane run ensure:artifacts-push-subscription -- \\" >&2
    echo "  --namespace \"$artifacts_namespace\" \\" >&2
    echo "  --repository-name \"$repository_name\"" >&2
    print_body "$api_body"
    exit 1
  fi

  sleep 2
done

echo "Build attempt created by event: $build_attempt_id ($build_status)" >&2
echo "Waiting for preview-ready build..." >&2
deadline=$((SECONDS + poll_timeout_seconds))
preview_url=""
while true; do
  call_operation "findBuildAttemptBySource" "$find_body"
  build_status="$(echo "$api_body" | jq -r '.buildAttempt.status // empty')"
  preview_expires_at="$(echo "$api_body" | jq -r '.buildAttempt.previewExpiresAt // empty')"
  preview_url="$(echo "$api_body" | jq -r '.buildAttempt.previewUrl // empty')"

  if [[ "$build_status" == "failed" ]]; then
    echo "Build failed before approval: $build_attempt_id" >&2
    print_body "$api_body"
    exit 1
  fi

  if [[ -n "$preview_expires_at" ]]; then
    break
  fi

  if (( SECONDS >= deadline )); then
    echo "Timed out waiting for preview-ready build." >&2
    print_body "$api_body"
    exit 1
  fi

  sleep 2
done

echo "Preview ready for build $build_attempt_id" >&2
if [[ -n "$preview_url" ]]; then
  echo "Preview URL: $preview_url" >&2
fi

if [[ "$approve_build" == "false" ]]; then
  echo "Skipped approval. App id: $app_id. Build attempt id: $build_attempt_id." >&2
  exit 0
fi

echo "Approving build..." >&2
call_operation "approveBuild" "$(jq -cn --arg buildAttemptId "$build_attempt_id" '{buildAttemptId:$buildAttemptId}')"

echo "Waiting for active deployment..." >&2
instructions_body="$(jq -cn --arg appId "$app_id" '{appId:$appId}')"
deadline=$((SECONDS + poll_timeout_seconds))
while true; do
  call_operation "getAppDeploymentInstructions" "$instructions_body"
  deployment_status="$(echo "$api_body" | jq -r '.latestDeployment.status // empty')"
  deployment_url="$(echo "$api_body" | jq -r '.latestDeployment.url // empty')"

  if [[ "$deployment_status" == "active" ]]; then
    break
  fi

  if [[ "$deployment_status" == "failed" ]]; then
    echo "Deployment failed." >&2
    print_body "$api_body"
    exit 1
  fi

  if (( SECONDS >= deadline )); then
    echo "Timed out waiting for active deployment." >&2
    print_body "$api_body"
    exit 1
  fi

  sleep 2
done

echo "Real Artifacts event smoke passed." >&2
echo "App id: $app_id"
echo "Build attempt id: $build_attempt_id"
echo "Commit SHA: $pushed_commit_sha"
echo "Deployment URL: $deployment_url"
