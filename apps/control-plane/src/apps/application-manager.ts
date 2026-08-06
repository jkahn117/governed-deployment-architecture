import {
  type App,
  createAppResponseSchema,
  getAppDeploymentInstructionsResponseSchema,
  listAppsResponseSchema,
  mintSourceRepositoryCredentialResponseSchema,
  prepareSourceRepositoryResponseSchema,
  type CreateAppRequest,
  type GetAppDeploymentInstructionsRequest,
  type MintSourceRepositoryCredentialRequest,
  type PrepareSourceRepositoryRequest,
} from "@gda/contracts";
import { evaluateCreateAppPolicy, evaluatePrepareSourceRepositoryPolicy } from "@gda/policy";
import { templateVersions, templates } from "@gda/template-registry";

import { badGateway, conflict, type JsonResult, forbidden, notFound } from "../api/json.js";
import type { Services } from "../compose.js";
import { prototypeQuotaLimits } from "../config.js";
import type { CallerContext } from "../identity.js";
import { createId } from "../lib.js";
import { createSubdomainAppUrl } from "../platforms/deploy/identities.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";
import { withPolicyGate } from "../policy.js";
import { loadApp, loadOwnedApp, resolveTemplateFacts } from "./app-access.js";
import {
  mintSourceRepositoryCredentialForApp,
  prepareSourceRepositoryForApp,
} from "./source-repositories.js";

/**
 * Application Manager service for the control-plane prototype.
 *
 * Owns the app lifecycle: it resolves template facts, runs the matching policy
 * gate, records the auditable decision, then performs the durable app write or
 * source-repository side effect. Route handlers stay thin and only translate
 * HTTP <-> these operations. Persistence stays behind the repository port so a
 * PlanetScale-backed adapter can replace the in-memory prototype later.
 */

// The stable public URL the app serves once promoted: `<slug>.<router-host>`.
// Derived from the configured app-router origin so it is correct per environment
// and known before any deployment exists; the deployer computes the same value.
function resolveProductionUrl(appRouterBaseUrl: string, appSlug: string): string {
  return createSubdomainAppUrl({ routerBaseUrl: appRouterBaseUrl, appSlug });
}

// Deep link to the dashboard page where a human approves the pending build.
// Promotion is gated on that approval, so the agent hands this link to the user
// rather than approving itself (approveBuild is human-only).
function resolveDashboardUrl(dashboardBaseUrl: string, appId: string): string {
  const url = new URL(dashboardBaseUrl);
  url.pathname = `/apps/${appId}`;
  return url.toString();
}

// Returns all apps belonging to the caller's tenant. Read-only; no policy gate
// needed because tenancy is already enforced by the identity middleware.
export async function listApps(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
}): Promise<JsonResult> {
  const { repository, caller } = input;
  const apps = await repository.listAppsForTenant(caller.tenantId);

  return {
    status: 200,
    body: listAppsResponseSchema.parse({ apps }),
  };
}

// Creates an app only after resolving template facts and recording a policy decision.
export async function createApp(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: CreateAppRequest;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request } = input;
  const template = templates.find((candidate) => candidate.id === request.templateId);
  const templateVersion = templateVersions.find(
    (candidate) => candidate.id === request.templateVersionId,
  );

  if (template === undefined || templateVersion === undefined) {
    return notFound("requested template or template version was not found");
  }

  const existingSlugApp = await repository.getAppBySlug(request.slug);

  if (existingSlugApp !== undefined) {
    return conflict("app slug is already in use");
  }

  const now = new Date().toISOString();
  // Policy remains a pure package call; the control plane owns facts and audit state.
  const policyDecision = evaluateCreateAppPolicy({
    context: {
      decisionId: createId("policy"),
      tenantId: caller.tenantId,
      actorId: caller.actorId,
      operation: "createApp",
      createdAt: now,
    },
    requestedTemplateId: request.templateId,
    requestedTemplateVersionId: request.templateVersionId,
    template,
    templateVersion,
    quotaLimits: prototypeQuotaLimits,
    quotaUsage: {
      appCountForTenant: await repository.countAppsForTenant(caller.tenantId),
    },
  });

  // Route the save-then-check through the shared gate so the audit write happens
  // before we branch on the decision (audit-first sequencing, enforced structurally).
  const gate = await withPolicyGate({ repository, decision: policyDecision });

  if (!gate.allowed) {
    return forbidden("policy denied createApp", { policyDecision });
  }

  const appId = createId("app");
  // App creation is the first durable write; source repositories stay lazy.
  const appRecord: App = {
    id: appId,
    tenantId: caller.tenantId,
    slug: request.slug,
    name: request.name,
    templateId: template.id,
    templateVersionId: templateVersion.id,
    ...(caller.email !== undefined ? { createdByActorEmail: caller.email } : {}),
    status: "active",
    // No capabilities are granted at app creation; the promotion path grants
    // the template's declared capabilities (e.g. "d1") at first deploy (ADR-0005).
    capabilityGrants: [],
    createdAt: now,
    updatedAt: now,
  };

  await repository.saveApp(appRecord);

  return {
    status: 201,
    body: createAppResponseSchema.parse({ app: appRecord, policyDecision }),
  };
}

// Returns deployment setup guidance without mutating app or repository state.
export async function getAppDeploymentInstructions(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: GetAppDeploymentInstructionsRequest;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request, services } = input;
  const loaded = await loadOwnedApp({ repository, caller, appId: request.appId });

  if (!loaded.ok) {
    return loaded.response;
  }

  const appRecord = loaded.app;
  const latestDeployment = await repository.getLatestDeploymentForApp(appRecord.id);

  return {
    status: 200,
    body: getAppDeploymentInstructionsResponseSchema.parse({
      app: appRecord,
      latestDeployment,
      sourceRepository: appRecord.sourceRepository,
      needsSourceRepositoryPreparation:
        appRecord.sourceRepository?.preparationReadyAt === undefined,
      // Authoritative URLs the caller should report: where the app will go live
      // and where a human approves the build. Computed, not read from stored state.
      productionUrl: resolveProductionUrl(services.appRouterBaseUrl, appRecord.slug),
      dashboardUrl: resolveDashboardUrl(services.dashboardBaseUrl, appRecord.id),
    }),
  };
}

// Lazily prepares the source repository after ownership and template policy checks.
export async function prepareSourceRepository(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: PrepareSourceRepositoryRequest;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request, services } = input;
  // NOTE: this call site is intentionally existence-only (no tenant-ownership
  // check), unlike getAppDeploymentInstructions/mintSourceRepositoryCredential
  // which use loadOwnedApp. Preserving that asymmetry is out of scope here; do
  // not swap this for loadOwnedApp without a deliberate security review.
  const loaded = await loadApp({ repository, appId: request.appId });

  if (!loaded.ok) {
    return loaded.response;
  }

  const appRecord = loaded.app;
  const templateFacts = resolveTemplateFacts(appRecord);

  if (!templateFacts.ok) {
    return templateFacts.response;
  }

  const { template, templateVersion } = templateFacts;
  const now = new Date().toISOString();
  // Repository provisioning must remain behind policy before any side effects happen.
  const policyDecision = evaluatePrepareSourceRepositoryPolicy({
    context: {
      decisionId: createId("policy"),
      tenantId: caller.tenantId,
      actorId: caller.actorId,
      operation: "prepareSourceRepository",
      appId: request.appId,
      createdAt: now,
    },
    app: appRecord,
    template,
    templateVersion,
  });

  // Same audit-first gate: persist the decision before branching on allow/deny.
  const gate = await withPolicyGate({ repository, decision: policyDecision });

  if (!gate.allowed) {
    return forbidden("policy denied prepareSourceRepository", { policyDecision });
  }

  // Repository preparation is idempotent and can mint a fresh short-lived credential.
  const preparedRepository = await prepareSourceRepositoryForApp({
    appRecord,
    artifactsManager: services.artifactsManager,
  });
  const repositoryCoordinates = { ...preparedRepository.sourceRepository };
  delete repositoryCoordinates.preparationReadyAt;
  const updatedApp: App = {
    ...appRecord,
    // Persist durable coordinates first; readiness is stamped after this write.
    sourceRepository: repositoryCoordinates,
    updatedAt: now,
  };

  await repository.saveApp(updatedApp);
  const readyApp: App = {
    ...updatedApp,
    sourceRepository: {
      ...repositoryCoordinates,
      preparationReadyAt: now,
    },
  };

  // Coordinates + lineage are durable; readiness does not encode subscription state.
  await repository.saveApp(readyApp);

  return {
    status: 200,
    body: prepareSourceRepositoryResponseSchema.parse({
      app: readyApp,
      sourceRepository: readyApp.sourceRepository,
      credential: preparedRepository.credential,
    }),
  };
}

// Mints a fresh short-lived Git credential for an existing app source repository.
// Unlike prepareSourceRepository, this does not create/fork repos or update app state.
export async function mintSourceRepositoryCredential(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  request: MintSourceRepositoryCredentialRequest;
  services: Services;
}): Promise<JsonResult> {
  const { repository, caller, request, services } = input;
  const loaded = await loadOwnedApp({ repository, caller, appId: request.appId });

  if (!loaded.ok) {
    return loaded.response;
  }

  const appRecord = loaded.app;

  if (appRecord.sourceRepository === undefined) {
    return conflict("app source repository was not prepared");
  }

  let mintedCredential;

  try {
    mintedCredential = await mintSourceRepositoryCredentialForApp({
      sourceRepository: appRecord.sourceRepository,
      appId: appRecord.id,
      artifactsManager: services.artifactsManager,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return badGateway(`source repository credential mint failed: ${message}`);
  }

  return {
    status: 200,
    body: mintSourceRepositoryCredentialResponseSchema.parse(mintedCredential),
  };
}
