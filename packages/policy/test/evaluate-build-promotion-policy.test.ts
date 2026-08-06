import type {
  App,
  ArtifactIdentity,
  BuildAttempt,
  CapabilityKind,
  QuotaDimensions,
  Template,
  TemplateVersion,
} from "@gda/contracts";
import { describe, expect, it } from "vitest";

import { evaluateBuildPromotionPolicy, prototypeDeploymentTarget } from "../src/index.js";

/**
 * Covers ADR-0005 section 7: evaluateBuildPromotionPolicy denies the whole
 * promotion when a template declares a capability the platform's supported
 * allowlist does not cover, and allows it when every declared capability is
 * supported.
 */

const quotaLimits: QuotaDimensions = {
  maxAppsPerTenant: 10,
  maxRetainedAppVersionsPerApp: 10,
  maxSourceRepositorySizeBytes: 10_000_000,
  maxBuiltArtifactSizeBytes: 10_000_000,
  maxCanonicalBuildDurationSeconds: 600,
  maxRetainedDeploymentsPerApp: 10,
  maxRetainedAuditEventsPerApp: 100,
};

const quotaUsage = {
  builtArtifactSizeBytes: 1024,
  canonicalBuildDurationSeconds: 1,
  retainedAppVersionCountForApp: 0,
  retainedDeploymentCountForApp: 0,
  retainedAuditEventCountForApp: 0,
};

function buildTemplate(): Template {
  return {
    id: "template-1",
    kind: "worker-app",
    name: "Worker App",
    description: "A worker-app template.",
    latestVersionId: "template-1@0.1.0",
  };
}

function buildTemplateVersion(capabilities: CapabilityKind[]): TemplateVersion {
  return {
    id: "template-1@0.1.0",
    templateId: "template-1",
    version: "0.1.0",
    baselineCommitSha: "0123456789abcdef0123456789abcdef01234567",
    buildCommand: "pnpm run build",
    outputDirectory: "dist",
    editablePaths: [],
    artifactContract: {
      deployTarget: "wfp-worker",
      requiredFiles: [],
      forbiddenPaths: [],
    },
    capabilities,
    createdAt: "2026-06-15T00:00:00.000Z",
  };
}

function buildApp(): App {
  return {
    id: "app-1",
    tenantId: "tenant-1",
    slug: "catalog",
    name: "Catalog",
    templateId: "template-1",
    templateVersionId: "template-1@0.1.0",
    platformHostname: "catalog.apps.gda.local",
    status: "active",
    capabilityGrants: [],
    createdAt: "2026-06-15T00:00:00.000Z",
    updatedAt: "2026-06-15T00:00:00.000Z",
  };
}

function buildArtifactIdentity(): ArtifactIdentity {
  return {
    artifactsNamespace: "gda",
    repositoryName: "catalog-repo",
    ref: "refs/heads/main",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
    manifestHash: "manifest-hash-1",
    templateId: "template-1",
    templateVersionId: "template-1@0.1.0",
  };
}

function buildBuildAttempt(app: App): BuildAttempt {
  return {
    id: "build-1",
    appId: app.id,
    tenantId: app.tenantId,
    sourceIdentity: {
      artifactsNamespace: "gda",
      repositoryName: "catalog-repo",
      ref: "refs/heads/main",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      deployBranch: "main",
    },
    status: "succeeded",
    createdAt: "2026-06-15T00:00:00.000Z",
  };
}

function evaluate(templateVersion: TemplateVersion, app = buildApp()) {
  const template = buildTemplate();

  return evaluateBuildPromotionPolicy({
    context: {
      decisionId: "policy-1",
      tenantId: app.tenantId,
      actorId: "actor-1",
      operation: "test.buildPromotion",
      appId: app.id,
      createdAt: "2026-06-15T00:00:00.000Z",
    },
    app,
    template,
    templateVersion,
    buildAttempt: buildBuildAttempt(app),
    artifactIdentity: buildArtifactIdentity(),
    buildCommand: templateVersion.buildCommand,
    outputDirectory: templateVersion.outputDirectory,
    target: prototypeDeploymentTarget,
    quotaLimits,
    quotaUsage,
  });
}

describe("evaluateBuildPromotionPolicy capability entitlement", () => {
  it("allows promotion when the template declares only supported capabilities", () => {
    const decision = evaluate(buildTemplateVersion(["d1"]));

    expect(decision.decision).toBe("allow");
  });

  it("denies promotion with a reason naming the capability when the template declares one the platform does not support yet", () => {
    // Simulates a template version whose declared capability list has drifted
    // ahead of the platform's supported-capability allowlist (e.g. a capability
    // kind added to the closed enum before its entitlement/provisioner landed).
    const templateVersion = buildTemplateVersion(["kv"] as unknown as CapabilityKind[]);

    const decision = evaluate(templateVersion);

    expect(decision.decision).toBe("deny");
    expect(decision.reasons).toContain("template declares unsupported capability: kv");
  });

  it("denies promotion for an archived app", () => {
    const decision = evaluate(buildTemplateVersion([]), {
      ...buildApp(),
      status: "archived",
      archivedAt: "2026-07-29T00:00:00.000Z",
    });

    expect(decision.decision).toBe("deny");
    expect(decision.reasons).toContain("app is archived");
  });
});
