import { createStubAiCapabilityProvisioner } from "../../src/platforms/ai-gateway.js";
import {
  createAppCapabilities,
  type AppCapabilities,
} from "../../src/platforms/app-capabilities.js";
import type { MigrationApplier } from "../../src/platforms/apply-migrations.js";

/**
 * Deterministic AppCapabilities for Node tests.
 *
 * Accepts an optional custom MigrationApplier so tests can inject a failing one
 * to assert on migration error paths.
 */
export function createStubAppCapabilities(
  migrationApplier: MigrationApplier = { async apply() {} },
): AppCapabilities {
  return createAppCapabilities({
    databaseProvisioner: {
      async provision(input) {
        return { databaseId: `gda-${input.appSlug}` };
      },
    },
    aiCapabilityProvisioner: createStubAiCapabilityProvisioner(),
    migrationApplier,
  });
}
