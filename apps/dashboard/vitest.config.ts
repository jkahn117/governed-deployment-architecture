import { defineConfig } from "vitest/config";

// Dashboard contract tests are pure Node tests and must not load the Vinext
// Cloudflare environments used by the application build. Tests live in `test/`
// (matching the control-plane and packages/policy convention), not alongside
// source in `src/`.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
  },
});
