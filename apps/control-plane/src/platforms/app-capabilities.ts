import type {
  App,
  ArtifactIdentity,
  CapabilityGrant,
  CapabilityKind,
} from "@gda/contracts";
import {
  AI_GATEKEEPER_ENTRYPOINT,
  AI_GATEKEEPER_SCRIPT_NAME,
} from "./deploy/identities.js";
import type { WfpWorkerBinding } from "./deploy/wfp-worker-deployer.js";
import {
  createStubMigrationApplier,
  type MigrationApplier,
} from "./apply-migrations.js";
import {
  createStubAiCapabilityProvisioner,
  type AiCapabilityProvisioner,
} from "./ai-gateway.js";
import {
  createStubDatabaseProvisioner,
  type DatabaseProvisioner,
} from "./d1-provisioner.js";

const supportedCapabilityKinds = ["d1", "ai"] as const satisfies readonly CapabilityKind[];

type ProvisionCapabilityInput = {
  app: Pick<App, "id" | "tenantId" | "slug">;
  grantedAt: string;
};

type FollowUpCapabilityInput = {
  appId: string;
  grant: CapabilityGrant;
  artifactIdentity: ArtifactIdentity;
};

/** One App capability's provisioning, binding, and post-provision behavior. */
export type AppCapability = {
  capability: CapabilityKind;
  provision(input: ProvisionCapabilityInput): Promise<CapabilityGrant>;
  createBinding(input: { appId: string; grant: CapabilityGrant }): WfpWorkerBinding;
  followUp?: (input: FollowUpCapabilityInput) => Promise<void>;
  followUpFailureMessage?: string;
};

/** Complete capability registry consumed by promotion without kind-specific ports. */
export type AppCapabilities = Readonly<Record<CapabilityKind, AppCapability>>;

type AppCapabilityDependencies = {
  databaseProvisioner: DatabaseProvisioner;
  aiCapabilityProvisioner: AiCapabilityProvisioner;
  migrationApplier: MigrationApplier;
};

const capabilityBindings = {
  d1: ({ grant }: { appId: string; grant: CapabilityGrant }): WfpWorkerBinding => ({
    type: "d1",
    name: "DB",
    // Raw WFP script metadata calls this field `id`, unlike wrangler's `database_id`.
    id: grant.resourceRef,
  }),
  ai: ({ appId }: { appId: string; grant: CapabilityGrant }): WfpWorkerBinding => ({
    type: "service",
    name: "AI",
    service: AI_GATEKEEPER_SCRIPT_NAME,
    entrypoint: AI_GATEKEEPER_ENTRYPOINT,
    props: { appId },
  }),
} satisfies Record<CapabilityKind, AppCapability["createBinding"]>;

/** Builds the supported capability registry around environment-specific side-effect ports. */
export function createAppCapabilities(
  dependencies: AppCapabilityDependencies,
): AppCapabilities {
  return {
    d1: {
      capability: "d1",
      async provision({ app, grantedAt }) {
        const provisioned = await dependencies.databaseProvisioner.provision({
          appId: app.id,
          tenantId: app.tenantId,
          appSlug: app.slug,
        });

        return {
          capability: "d1",
          resourceRef: provisioned.databaseId,
          status: "enabled",
          grantedAt,
        };
      },
      createBinding: capabilityBindings.d1,
      async followUp({ appId, grant, artifactIdentity }) {
        await dependencies.migrationApplier.apply({
          appId,
          databaseId: grant.resourceRef,
          artifactIdentity,
        });
      },
      followUpFailureMessage: "database migration failed",
    },
    ai: {
      capability: "ai",
      async provision({ app, grantedAt }) {
        const provisioned = await dependencies.aiCapabilityProvisioner.provision({
          appId: app.id,
          tenantId: app.tenantId,
        });

        return {
          capability: "ai",
          resourceRef: provisioned.resourceRef,
          status: "enabled",
          grantedAt,
        };
      },
      createBinding: capabilityBindings.ai,
    },
  };
}

/** Deterministic capability registry for Node tests, smoke, and local development. */
export function createStubAppCapabilities(
  migrationApplier: MigrationApplier = createStubMigrationApplier(),
): AppCapabilities {
  return createAppCapabilities({
    databaseProvisioner: createStubDatabaseProvisioner(),
    aiCapabilityProvisioner: createStubAiCapabilityProvisioner(),
    migrationApplier,
  });
}

/** Translates enabled grants into their Cloudflare binding metadata in stable kind order. */
export function createCapabilityBindings(input: {
  appId: string;
  capabilityGrants: CapabilityGrant[];
}): WfpWorkerBinding[] {
  const bindings: WfpWorkerBinding[] = [];

  for (const capabilityKind of supportedCapabilityKinds) {
    const grant = input.capabilityGrants.find(
      (candidate) => candidate.capability === capabilityKind && candidate.status === "enabled",
    );

    if (grant !== undefined) {
      bindings.push(capabilityBindings[capabilityKind]({ appId: input.appId, grant }));
    }
  }

  return bindings;
}
