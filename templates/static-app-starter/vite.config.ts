import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

/**
 * Platform-owned Vinext build wiring for the governed starter.
 *
 * The control plane deploys the built Worker runtime plus client assets, so the
 * template uses Vinext's Cloudflare Vite path instead of a custom static export.
 */
export default defineConfig({
  plugins: [
    vinext(),
    cloudflare({
      viteEnvironment: {
        name: "rsc",
        childEnvironments: ["ssr"],
      },
    }),
  ],
});
