import {
  createEventSubscriptionsManager,
  type EventSubscriptionsManager,
} from "./event-subscriptions-manager.js";
import type { ControlPlaneAccountApiConfig } from "../../config.js";
import type {
  ArtifactsCommit,
  ArtifactsContentRepo,
  ArtifactsTreeEntry,
} from "./artifacts-content.js";

/** Product facade for all runtime Artifacts repository operations. */
export interface ArtifactsManager {
  createRepository(
    name: string,
    options?: Parameters<Artifacts["create"]>[1],
  ): Promise<ArtifactsCreateRepoResult>;
  getRepository(name: string): Promise<ArtifactsRepo>;
  forkRepository(input: {
    sourceRepositoryName: string;
    targetRepositoryName: string;
    options?: Parameters<ArtifactsRepo["fork"]>[1];
  }): Promise<ArtifactsCreateRepoResult>;
  createRepositoryToken(input: {
    repositoryName: string;
    scope: "read" | "write";
    ttlSeconds: number;
  }): Promise<ArtifactsCreateTokenResult>;
  deleteRepository(name: string): Promise<boolean>;
  getRepositoryContent(name: string): Promise<ArtifactsContentRepo>;
  readLatestCommitSha(input: {
    repositoryName: string;
    branch: string;
  }): Promise<string | undefined>;
  ensureRepositoryPushSubscription(input: {
    namespace: string;
    repositoryName: string;
  }): Promise<void>;
  deleteRepositoryPushSubscription(input: {
    repositoryName: string;
  }): Promise<void>;
}

/** Creates an Artifacts facade backed directly by the generated binding. */
export function createArtifactsManager(input: {
  binding: Artifacts;
  eventSubscriptions?: EventSubscriptionsManager;
  pushQueueName?: string;
}): ArtifactsManager {
  return {
    createRepository(name, options) {
      return input.binding.create(name, options);
    },
    getRepository(name) {
      return input.binding.get(name);
    },
    async forkRepository(forkInput) {
      const sourceRepository = await input.binding.get(forkInput.sourceRepositoryName);
      return sourceRepository.fork(
        forkInput.targetRepositoryName,
        forkInput.options,
      );
    },
    async createRepositoryToken(tokenInput) {
      const repository = await input.binding.get(tokenInput.repositoryName);
      return repository.createToken(tokenInput.scope, tokenInput.ttlSeconds);
    },
    deleteRepository(name) {
      return input.binding.delete(name);
    },
    async getRepositoryContent(name) {
      const repository = await input.binding.get(name);

      // Wrangler's generated ArtifactsRepo currently omits the binding's content
      // methods. The live RPC contract exposes them; call them directly without
      // runtime shape checks or a REST fallback.
      return repository as ArtifactsRepo & {
        readCommit(hash: string): Promise<ArtifactsCommit>;
        readTree(hash: string): Promise<ArtifactsTreeEntry[]>;
        readBlob(hash: string): Promise<unknown>;
      };
    },
    async readLatestCommitSha(logInput) {
      const repository = await input.binding.get(logInput.repositoryName);

      // Repository log is binding-native but not yet present in Wrangler's
      // generated ArtifactsRepo type. Invoke the known RPC method directly.
      const result = await (repository as ArtifactsRepo & {
        log(options: { ref: string; limit: number }): Promise<{
          commits: Array<{ id?: string; hash?: string }>;
        }>;
      }).log({ ref: logInput.branch, limit: 1 });
      const head = result.commits[0];
      return head?.id ?? head?.hash;
    },
    ensureRepositoryPushSubscription(subscriptionInput) {
      if (input.eventSubscriptions === undefined || input.pushQueueName === undefined) {
        throw new Error("Artifacts push subscription configuration is unavailable");
      }
      return input.eventSubscriptions.ensureArtifactsRepoPushSubscription({
        ...subscriptionInput,
        queueName: input.pushQueueName,
      });
    },
    deleteRepositoryPushSubscription(subscriptionInput) {
      if (input.eventSubscriptions === undefined) {
        throw new Error("Artifacts push subscription configuration is unavailable");
      }
      return input.eventSubscriptions.deleteArtifactsRepoPushSubscription(subscriptionInput);
    },
  };
}

/**
 * Resolves the runtime facade from resolved binding values and management config.
 *
 * Receives the Artifacts binding, account API config, and push queue name
 * directly (compose.ts reads the bindings); no env access here. The push queue
 * name defaults to the prototype convention when undefined. The binding is
 * accepted as `unknown` and cast to `Artifacts` internally, mirroring the original
 * `getArtifactsBinding` accessor which read the binding via a raw cast (the
 * generated `Artifacts` type is a callable RPC stub that test doubles only
 * partially implement).
 */
export function resolveArtifactsManager(
  artifactsBinding: unknown,
  accountApiConfig?: ControlPlaneAccountApiConfig,
  pushQueueName?: string,
): ArtifactsManager | undefined {
  if (artifactsBinding === undefined) {
    return undefined;
  }

  const binding = artifactsBinding as Artifacts;
  const eventSubscriptions = accountApiConfig === undefined
    ? undefined
    : createEventSubscriptionsManager(accountApiConfig);

  return createArtifactsManager({
    binding,
    ...(eventSubscriptions !== undefined ? { eventSubscriptions } : {}),
    pushQueueName: pushQueueName ?? "gda-artifacts-push-events",
  });
}
