import type { App, Template, TemplateVersion } from "@gda/contracts";
import { templateVersions, templates } from "@gda/template-registry";

import { type JsonResult, notFound, serverError } from "../api/json.js";
import type { CallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

/**
 * Shared app-access helpers for the control-plane prototype.
 *
 * Several service functions repeated the same two boilerplate steps: loading an
 * app (sometimes with a tenant-ownership check) and resolving the template facts
 * bound to that app. Centralizing them here keeps each service thin and keeps the
 * status codes / message strings for these governance-sensitive checks defined in
 * exactly one place. Helpers return discriminated results so callers branch
 * cleanly instead of re-spelling the 404/500 envelopes.
 */

// Discriminated load result: the app on success, or a ready-to-return JsonResult
// (a 404) when the app cannot be exposed to the caller.
export type LoadAppResult = { ok: true; app: App } | { ok: false; response: JsonResult };

// Loads an app by id WITHOUT a tenant-ownership check: 404s only when the app is
// missing. Use only where the call site intentionally does not scope by tenant
// (see prepareSourceRepository). Prefer `loadOwnedApp` for tenant-scoped reads.
export async function loadApp(input: {
  repository: ControlPlaneRepository;
  appId: string;
}): Promise<LoadAppResult> {
  const app = await input.repository.getApp(input.appId);

  if (app === undefined) {
    return { ok: false, response: notFound("app was not found") };
  }

  return { ok: true, app };
}

// Loads an app and enforces tenant ownership. A missing app and a cross-tenant
// app both collapse to the same 404 so tenancy is never leaked as a distinct
// status. Message matches the existing "app was not found" contract exactly.
export async function loadOwnedApp(input: {
  repository: ControlPlaneRepository;
  caller: CallerContext;
  appId: string;
}): Promise<LoadAppResult> {
  const app = await input.repository.getApp(input.appId);

  if (app === undefined || app.tenantId !== input.caller.tenantId) {
    return { ok: false, response: notFound("app was not found") };
  }

  return { ok: true, app };
}

// The template + template-version pair an app is bound to.
export type TemplateFacts = { template: Template; templateVersion: TemplateVersion };

// Pure registry lookup: returns both template facts for an app, or undefined when
// either is missing. Shared by the HTTP and Workflow variants below so both branch
// on the same lookup while keeping their own (different) failure behavior.
export function findTemplateFacts(app: App): TemplateFacts | undefined {
  const template = templates.find((candidate) => candidate.id === app.templateId);
  const templateVersion = templateVersions.find(
    (candidate) => candidate.id === app.templateVersionId,
  );

  if (template === undefined || templateVersion === undefined) {
    return undefined;
  }

  return { template, templateVersion };
}

// Discriminated template-facts result for HTTP callers: on failure it carries a
// 500 JsonResult ("app template metadata was not found"), matching the existing
// prepareSourceRepository contract. Workflow code that must throw instead should
// call `findTemplateFacts` directly and throw its own error (see promotion-phase).
export type ResolveTemplateFactsResult =
  | { ok: true; template: Template; templateVersion: TemplateVersion }
  | { ok: false; response: JsonResult };

export function resolveTemplateFacts(app: App): ResolveTemplateFactsResult {
  const facts = findTemplateFacts(app);

  if (facts === undefined) {
    return { ok: false, response: serverError("app template metadata was not found") };
  }

  return { ok: true, template: facts.template, templateVersion: facts.templateVersion };
}
