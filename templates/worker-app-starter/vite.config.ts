import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Vite build for the worker-app starter.
 *
 * The Cloudflare plugin reads `wrangler.jsonc` to learn the Worker entry
 * (`src/index.ts`, the Hono API) and the static assets binding, so a single
 * `vite build` produces both the bundled Worker module and the Vite-built SPA.
 * A post-build shaping step (`scripts/shape-dist.ts`) then flattens that output
 * into the platform-owned artifact contract (`dist/_worker.js` + `dist/index.html`
 * + `dist/assets/`) that the governed wfp-worker deployer expects.
 */
export default defineConfig({
  plugins: [react(), cloudflare()],
});
