import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

/**
 * Platform-owned Vinext build wiring for the governed starter.
 *
 * The template uses Vinext for App Router compatibility but exports plain files
 * into dist/client so the control plane can publish an assets-only artifact.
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
