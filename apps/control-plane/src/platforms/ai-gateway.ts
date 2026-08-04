import { defaultAiRequestLimit } from "../config.js";

/** Current per-app AI usage as reported by the gatekeeper quota object. */
export type AiQuotaUsage = {
  appId: string;
  tenantId: string;
  used: number;
  limit: number;
};

/** RPC surface the control plane uses on the platform-owned gatekeeper Worker. */
export type AiGatekeeperBinding = Service & {
  initQuota(appId: string, tenantId: string, limit: number): Promise<AiQuotaUsage>;
  getUsage(appId: string): Promise<AiQuotaUsage | undefined>;
  deleteQuota(appId: string): Promise<void>;
};

export type ProvisionAiCapabilityInput = {
  appId: string;
  tenantId: string;
};

export type ProvisionAiCapabilityResult = {
  // Opaque capability resource reference; for AI it is the app id itself.
  resourceRef: string;
};

/** Capability provisioner for governed AI access. */
export interface AiCapabilityProvisioner {
  provision(input: ProvisionAiCapabilityInput): Promise<ProvisionAiCapabilityResult>;
}

export type DeprovisionAiCapabilityInput = {
  resourceRef: string;
};

/** Service-binding cleanup capability for one app's gatekeeper quota state. */
export interface AiCapabilityDeprovisioner {
  deprovision(input: DeprovisionAiCapabilityInput): Promise<void>;
}

/**
 * Gatekeeper-backed AI provisioner.
 *
 * The side effect is intentionally small: initialize or update the app's quota
 * limit in the gatekeeper Durable Object. Re-running provisioning resets the
 * limit to the current prototype default without resetting usage.
 */
export function createGatekeeperAiCapabilityProvisioner(
  gatekeeper: AiGatekeeperBinding,
  requestLimit = defaultAiRequestLimit,
): AiCapabilityProvisioner {
  return {
    async provision(input): Promise<ProvisionAiCapabilityResult> {
      await gatekeeper.initQuota(input.appId, input.tenantId, requestLimit);

      return { resourceRef: input.appId };
    },
  };
}

/** Creates the gatekeeper-backed AI quota cleanup adapter. */
export function createGatekeeperAiCapabilityDeprovisioner(
  gatekeeper: AiGatekeeperBinding,
): AiCapabilityDeprovisioner {
  return {
    async deprovision(input): Promise<void> {
      await gatekeeper.deleteQuota(input.resourceRef);
    },
  };
}

/**
 * Deterministic in-process provisioner for Node tests and unconfigured local dev.
 *
 * SHIM(ai-gatekeeper-binding): exercises the capability-grant path without a live
 * service binding. The real Worker binding is used whenever `AI_GATEKEEPER` is
 * available in the control-plane environment.
 */
export function createStubAiCapabilityProvisioner(): AiCapabilityProvisioner {
  return {
    async provision(input): Promise<ProvisionAiCapabilityResult> {
      return { resourceRef: input.appId };
    },
  };
}

/** Selects the AI provisioner for the current control-plane runtime. */
export function resolveAiCapabilityProvisioner(env: unknown): AiCapabilityProvisioner {
  const gatekeeper = getAiGatekeeperBinding(env);

  if (gatekeeper !== undefined) {
    return createGatekeeperAiCapabilityProvisioner(gatekeeper);
  }

  return createStubAiCapabilityProvisioner();
}

/** Reads the gatekeeper service binding without rejecting callable RPC stubs. */
export function getAiGatekeeperBinding(env: unknown): AiGatekeeperBinding | undefined {
  if (env === null || typeof env !== "object") {
    return undefined;
  }

  const binding = (env as Record<string, unknown>)["AI_GATEKEEPER"];

  return binding === undefined ? undefined : binding as AiGatekeeperBinding;
}
