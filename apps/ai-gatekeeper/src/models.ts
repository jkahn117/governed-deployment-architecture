/**
 * Platform-level model allowlist for governed AI access.
 *
 * Every tenant app granted the AI capability can use these models through the
 * gatekeeper. Expanding this list is intentionally a platform redeploy, not a
 * tenant-controlled runtime setting, so the prototype has one clear policy seam.
 */
export const allowedAiModels = ["@cf/meta/llama-3.1-8b-instruct-fast"] as const;

export type AllowedAiModel = (typeof allowedAiModels)[number];

export function isAllowedAiModel(model: string): model is AllowedAiModel {
  return allowedAiModels.includes(model as AllowedAiModel);
}
