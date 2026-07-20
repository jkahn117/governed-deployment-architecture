# Dashboard

Read-only governance dashboard for tenant app creation, deployment status, build
session views, and app-router metrics.

## Metrics Configuration

The dashboard reads app-router metrics directly from Workers Analytics Engine
using the Cloudflare Analytics Engine SQL API. App-router only writes metrics;
dashboard owns reporting reads.

Required dashboard configuration:

- `APP_ROUTER_METRICS_DATASET`: Workers Analytics Engine dataset name. Defaults
  to `gda_app_router_metrics` in `wrangler.jsonc`.
- `CLOUDFLARE_ACCOUNT_ID`: Cloudflare account ID that owns the Analytics Engine
  dataset.
- `CLOUDFLARE_API_TOKEN`: Worker secret used by dashboard server code to query
  Analytics Engine.

The API token must be a Cloudflare custom API token with:

- Permission: `Account` → `Account Analytics` → `Read`.
- Account Resources: scoped to the account in `CLOUDFLARE_ACCOUNT_ID`.
- Optional restrictions: IP allowlist and TTL are fine if they match the deployed
  dashboard runtime.

Create the token in the Cloudflare dashboard under **My Profile → API Tokens →
Create Token → Create Custom Token**. Do not commit the token. Store it as a
Worker secret:

```bash
pnpm --filter @gda/dashboard exec wrangler secret put CLOUDFLARE_API_TOKEN -c wrangler.jsonc
```

When `CLOUDFLARE_ACCOUNT_ID` or `CLOUDFLARE_API_TOKEN` is missing, the dashboard
renders the metrics cards as `not configured` instead of failing the page.

If the cards show a query error, check the message returned by Analytics Engine.
Common causes:

- The dataset table does not exist yet because app-router has not been deployed
  with the Analytics Engine binding or has not written its first datapoint.
- `APP_ROUTER_METRICS_DATASET` does not match app-router's dataset binding.
- The token is missing `Account Analytics Read` or is scoped to a different
  account than `CLOUDFLARE_ACCOUNT_ID`.
- The dashboard account ID does not own the Analytics Engine dataset.

## Metrics Scope

Platform metrics aggregate across all app slugs. App detail metrics filter by the
resolved public `app_slug`, which is the route identity observed by app-router.

Current edge-observed metrics include:

- Page views: successful `GET` HTML responses through app-router.
- Requests: all parsed app-router request outcomes.
- Errors: app-router outcomes with status `>= 500`.
- Avg latency: app-router dispatch latency to response headers.

SPA client-side route transitions are not visible to app-router because no HTTP
request reaches the edge. Capturing those requires app-side instrumentation, such
as a template-provided analytics hook, an injected client script, or a future
tenant-app analytics SDK.
