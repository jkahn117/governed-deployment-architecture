import { defineConfig } from "vitest/config";

// Keeps Node-based API tests decoupled from Workers-only module resolution.
export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": new URL("./test/support/cloudflare-workers.ts", import.meta.url)
        .pathname,
    },
  },
});
