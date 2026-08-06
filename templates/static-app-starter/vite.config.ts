import { cloudflare } from "@cloudflare/vite-plugin";
import vinext from "vinext";
import { defineConfig } from "vite";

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
