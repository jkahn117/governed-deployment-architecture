import { Hono } from "hono";

/**
 * Tenant Worker entry for the worker-app starter template.
 *
 * Serves a small Hono JSON API at `/api/*` backed by the platform-provisioned
 * D1 database (bound as `DB`) and delegates everything else to the static
 * assets binding (`ASSETS`), which serves the Vite-built React SPA with
 * single-page-application fallback to `index.html`.
 *
 * Platform contract: the binding NAMES (`DB`, `ASSETS`) are owned by the
 * platform. The control plane provisions the isolated D1 database and binds it
 * as `DB` at deploy; tenant code never sees or chooses the database id.
 */

// Bindings the platform guarantees for this template at deploy time.
type Bindings = {
  // Isolated, platform-provisioned D1 database for this app (see migrations/).
  DB: D1Database;
  // Static assets binding serving the built SPA (configured in wrangler.jsonc).
  ASSETS: Fetcher;
};

// One row of the catalog as returned by the API and consumed by the SPA.
type ProductRow = {
  id: number;
  name: string;
  description: string;
  price_cents: number;
};

const app = new Hono<{ Bindings: Bindings }>();

// Catalog read endpoint: returns all products ordered by id. This is the only
// data path in the starter; tenants extend the API by adding routes here.
app.get("/api/products", async (context) => {
  const { results } = await context.env.DB.prepare(
    "select id, name, description, price_cents from products order by id",
  ).all<ProductRow>();

  return context.json({ products: results ?? [] });
});

// Lightweight health/readiness probe for the governed build's preview check.
app.get("/api/health", (context) => context.json({ status: "ok" }));

// SPA fallback: any non-API request is served by the static assets binding.
// With not_found_handling set to single-page-application, unknown asset paths
// resolve to index.html so client-side routing works.
app.all("*", (context) => context.env.ASSETS.fetch(context.req.raw));

export default app;
