#!/usr/bin/env bash

set -euo pipefail

# Runs the live prototype's first tenant-app flow against a deployed control
# plane. The script intentionally uses the public HTTP API so operators can debug
# the same trust boundary and queue path that the dashboard uses.

control_plane_url="${CONTROL_PLANE_URL:-}"
access_url="${ACCESS_URL:-}"
app_name="${APP_NAME:-Customer Demo}"
app_slug="${APP_SLUG:-customer-demo}"
template_id="${TEMPLATE_ID:-static-app-starter}"
template_version_id="${TEMPLATE_VERSION_ID:-static-app-starter@0.1.0}"
commit_sha="${COMMIT_SHA:-1111111111111111111111111111111111111111}"
changed_paths="${CHANGED_PATHS:-app/page.tsx}"
source_repository_size_bytes="${SOURCE_REPOSITORY_SIZE_BYTES:-1024}"
deploy_branch="${DEPLOY_BRANCH:-main}"
tenant_id="${TENANT_ID:-tenant-demo}"
actor_id="${ACTOR_ID:-actor-demo}"
auth_mode="${AUTH_MODE:-access}"
approve_build="true"
use_queue="false"
poll_timeout_seconds="${POLL_TIMEOUT_SECONDS:-300}"

usage() {
  cat <<'EOF'
Usage: scripts/live-tenant-app-smoke.sh --control-plane-url URL [options]

Creates or reuses the tenant's first app, prepares its source repository,
  enqueues the mock Artifacts push, waits for preview-ready, approves the build,
  and waits for active deployment. App routing is resolved dynamically through
  the control-plane app directory.

Options:
  --control-plane-url URL     Deployed control-plane origin.
  --access-url URL            Access app URL for cloudflared token lookup.
                              Defaults to --control-plane-url/health.
  --app-name NAME             App name. Default: Customer Demo.
  --app-slug SLUG             App slug. Default: customer-demo.
  --commit-sha SHA            40-char commit SHA. Default: 111...111.
  --auth-mode access|dev      Access JWT or dev x-gda headers. Default: access.
  --tenant-id ID              Dev-mode tenant id. Default: tenant-demo.
  --actor-id ID               Dev-mode actor id. Default: actor-demo.
  --skip-approve              Stop after preview-ready instead of approving.
  --use-queue                 Enqueue the mock Artifacts push instead of using
                              direct simulateSourcePush. Default is direct so
                              the script can observe the build attempt reliably.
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
    --commit-sha)
      commit_sha="$2"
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
    --skip-approve)
      approve_build="false"
      shift
      ;;
    --use-queue)
      use_queue="true"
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

if [[ ! "$commit_sha" =~ ^[0-9a-fA-F]{40}$ ]]; then
  echo "COMMIT_SHA must be a 40-character hex string." >&2
  exit 2
fi

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 2
  fi
}

require_command curl
require_command jq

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

echo "Listing tenant apps..." >&2
call_operation "listApps" "{}"
app_id="$(echo "$api_body" | jq -r --arg slug "$app_slug" 'first(.apps[] | select(.slug == $slug) | .id) // .apps[0].id // empty')"
source_repository_prepared="false"

if [[ -z "$app_id" ]]; then
  echo "Creating app: $app_name ($app_slug)" >&2
  create_body="$(jq -cn \
    --arg name "$app_name" \
    --arg slug "$app_slug" \
    --arg templateId "$template_id" \
    --arg templateVersionId "$template_version_id" \
    '{name:$name, slug:$slug, templateId:$templateId, templateVersionId:$templateVersionId}')"
  call_operation "createApp" "$create_body"
  app_id="$(echo "$api_body" | jq -r '.app.id')"
else
  echo "Reusing app: $app_id" >&2
  source_repository_prepared="$(echo "$api_body" | jq -r --arg appId "$app_id" '
    first(.apps[] | select(.id == $appId) | has("sourceRepository")) // false
  ')"
fi

if [[ "$source_repository_prepared" == "true" ]]; then
  echo "Source repository already prepared." >&2
else
  echo "Preparing source repository..." >&2
  call_operation "prepareSourceRepository" "$(jq -cn --arg appId "$app_id" '{appId:$appId}')"
fi

echo "Looking for existing build attempt for $commit_sha..." >&2
find_body="$(jq -cn \
  --arg appId "$app_id" \
  --arg deployBranch "$deploy_branch" \
  --arg commitSha "$commit_sha" \
  '{appId:$appId, deployBranch:$deployBranch, commitSha:$commitSha}')"
call_operation "findBuildAttemptBySource" "$find_body"
build_attempt_id="$(echo "$api_body" | jq -r '.buildAttempt.id // empty')"

if [[ -z "$build_attempt_id" ]]; then
  if [[ "$use_queue" == "true" ]]; then
    echo "Enqueuing mock Artifacts push..." >&2
    push_body="$(jq -cn \
      --arg appId "$app_id" \
      --arg commitSha "$commit_sha" \
      --arg changedPath "$changed_paths" \
      --argjson sizeBytes "$source_repository_size_bytes" \
      '{appId:$appId, commitSha:$commitSha, changedPaths:[$changedPath], sourceRepositorySizeBytes:$sizeBytes}')"
    call_operation "enqueueMockArtifactsPush" "$push_body"
  else
    echo "Starting source push directly..." >&2
    push_body="$(jq -cn \
      --arg appId "$app_id" \
      --arg pushedRef "refs/heads/$deploy_branch" \
      --arg commitSha "$commit_sha" \
      --arg changedPath "$changed_paths" \
      --argjson sizeBytes "$source_repository_size_bytes" \
      '{appId:$appId, pushedRef:$pushedRef, commitSha:$commitSha, changedPaths:[$changedPath], sourceRepositorySizeBytes:$sizeBytes}')"
    call_operation "simulateSourcePush" "$push_body"
    build_attempt_id="$(echo "$api_body" | jq -r '.buildAttempt.id // empty')"
  fi
fi

echo "Waiting for preview-ready build..." >&2
deadline=$((SECONDS + poll_timeout_seconds))
while true; do
  call_operation "findBuildAttemptBySource" "$find_body"
  build_attempt_id="$(echo "$api_body" | jq -r '.buildAttempt.id // empty')"
  build_status="$(echo "$api_body" | jq -r '.buildAttempt.status // empty')"
  preview_expires_at="$(echo "$api_body" | jq -r '.buildAttempt.previewExpiresAt // empty')"

  if [[ -n "$build_attempt_id" && "$build_status" == "failed" ]]; then
    echo "Build failed before approval: $build_attempt_id" >&2
    print_body "$api_body"
    exit 1
  fi

  if [[ -n "$build_attempt_id" && -n "$preview_expires_at" ]]; then
    break
  fi

  if (( SECONDS >= deadline )); then
    echo "Timed out waiting for preview-ready build." >&2
    print_body "$api_body"
    exit 1
  fi

  sleep 2
done

echo "Build attempt: $build_attempt_id" >&2

if [[ "$approve_build" == "false" ]]; then
  echo "Skipped approval. Re-run without --skip-approve to deploy." >&2
  exit 0
fi

echo "Approving build..." >&2
call_operation "approveBuild" "$(jq -cn --arg buildAttemptId "$build_attempt_id" '{buildAttemptId:$buildAttemptId}')"

echo "Waiting for approved build to finish promotion..." >&2
deadline=$((SECONDS + poll_timeout_seconds))
app_version_id=""
while true; do
  call_operation "findBuildAttemptBySource" "$find_body"
  build_status="$(echo "$api_body" | jq -r '.buildAttempt.status // empty')"
  app_version_id="$(echo "$api_body" | jq -r '.buildAttempt.appVersionId // empty')"

  if [[ "$build_status" == "succeeded" && -n "$app_version_id" ]]; then
    break
  fi

  if [[ "$build_status" == "failed" ]]; then
    echo "Build failed during promotion: $build_attempt_id" >&2
    print_body "$api_body"
    exit 1
  fi

  if (( SECONDS >= deadline )); then
    echo "Timed out waiting for build promotion to finish." >&2
    print_body "$api_body"
    exit 1
  fi

  sleep 2
done

echo "Waiting for active deployment for app version $app_version_id..." >&2
instructions_body="$(jq -cn --arg appId "$app_id" '{appId:$appId}')"
deadline=$((SECONDS + poll_timeout_seconds))
while true; do
  call_operation "getAppDeploymentInstructions" "$instructions_body"
  deployment_status="$(echo "$api_body" | jq -r '.latestDeployment.status // empty')"
  deployment_app_version_id="$(echo "$api_body" | jq -r '.latestDeployment.appVersionId // empty')"

  if [[ "$deployment_status" == "active" && "$deployment_app_version_id" == "$app_version_id" ]]; then
    break
  fi

  if [[ "$deployment_status" == "failed" && "$deployment_app_version_id" == "$app_version_id" ]]; then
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

echo
echo "App ID: $app_id"
echo "Build attempt ID: $build_attempt_id"
echo "Deployment ID: $(echo "$api_body" | jq -r '.latestDeployment.id')"
echo "Deployment URL: $(echo "$api_body" | jq -r '.latestDeployment.url // ""')"
echo
echo "App-router resolves $app_slug through the control-plane app directory."
echo "No ROUTE_MAP update or app-router redeploy is required for this app."
