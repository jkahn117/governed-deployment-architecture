/** Validates the committed Wrangler example against the official CI binding shape. */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { parse } from "jsonc-parser";
import { describe, expect, it } from "vitest";

type WranglerConfig = {
  vars?: Record<string, string>;
  secrets?: { required?: string[] };
  r2_buckets?: Array<{ binding: string; bucket_name: string }>;
  durable_objects?: { bindings?: Array<{ name: string; class_name: string }> };
  containers?: Array<{ class_name: string }>;
  migrations?: Array<{
    tag: string;
    new_sqlite_classes?: string[];
    deleted_classes?: string[];
  }>;
  workflows?: Array<{ binding: string; name: string; class_name: string }>;
  queues?: unknown;
  triggers?: {
    events?: Array<{
      type: string;
      filter?: Record<string, string>;
      targets?: Array<{ type: string; workflow_name: string }>;
    }>;
  };
};

describe("official CI Wrangler bindings", () => {
  it("declares SDK bindings and direct Artifacts Workflow delivery", async () => {
    const configPath = fileURLToPath(new URL("../wrangler.example.jsonc", import.meta.url));
    const source = await readFile(configPath, "utf8");
    const config = parse(source) as WranglerConfig;

    expect(config.durable_objects?.bindings).toContainEqual({
      name: "SANDBOX",
      class_name: "CiSandbox",
    });
    expect(config.containers).toEqual(
      expect.arrayContaining([expect.objectContaining({ class_name: "CiSandbox" })]),
    );
    expect(config.migrations).toEqual(
      expect.arrayContaining([
        { tag: "v2", new_sqlite_classes: ["Sandbox"] },
        {
          tag: "v4",
          new_sqlite_classes: ["CiSandbox"],
          deleted_classes: ["Sandbox"],
        },
      ]),
    );
    expect(config.workflows).toContainEqual({
      binding: "CI_WORKFLOW",
      name: "gda-canonical-build-workflow",
      class_name: "CanonicalBuildWorkflow",
    });
    expect(config.r2_buckets).toContainEqual({
      binding: "BACKUP_BUCKET",
      bucket_name: "gda-ci-workspace-backups",
    });
    expect(config.vars).toMatchObject({
      BACKUP_BUCKET_NAME: "gda-ci-workspace-backups",
      CLOUDFLARE_ACCOUNT_ID: "",
    });
    expect(config.secrets?.required).toEqual(
      expect.arrayContaining(["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]),
    );
    expect(config.secrets?.required).not.toContain("CF_TOKEN");
    expect(config.queues).toBeUndefined();
    expect(config.triggers?.events).toContainEqual({
      type: "cf.artifacts.repo.pushed",
      filter: { namespace: "gda" },
      targets: [{ type: "workflow", workflow_name: "gda-canonical-build-workflow" }],
    });
  });
});
