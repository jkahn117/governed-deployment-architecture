import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import vinext from "vinext";

// Vite config for the vinext App Router on Cloudflare Workers.
// - vinext() auto-registers @vitejs/plugin-rsc when an app/ dir is present, so we
//   must NOT register rsc() ourselves (that doubles the build).
// - @cloudflare/vite-plugin runs the RSC environment in workerd so server code can
//   read the CONTROL_PLANE service binding via `import { env } from "cloudflare:workers"`.
// - Tailwind v4 is wired through its first-party Vite plugin (no PostCSS config).
export default defineConfig({
  plugins: [
    vinext(),
    cloudflare({
      // Public builds use the sanitized example; deploy explicitly selects the
      // ignored operator config through GDA_WRANGLER_CONFIG.
      configPath: process.env.GDA_WRANGLER_CONFIG ?? "wrangler.example.jsonc",
      viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
    }),
    tailwindcss(),
  ],
});
