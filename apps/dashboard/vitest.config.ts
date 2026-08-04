import { defineConfig } from "vitest/config";

// Dashboard contract tests are pure Node tests and must not load the Vinext
// Cloudflare environments used by the application build.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
  },
});
