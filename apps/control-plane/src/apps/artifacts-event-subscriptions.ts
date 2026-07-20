import { getControlPlaneAccountApiConfig } from "../bindings.js";
import { logger } from "../util/logger.js";
import { isRecord } from "../util/records.js";

/**
 * Account-side Artifacts event-subscription provisioner.
 *
 * SHIM(artifacts-events-binding): the Artifacts Workers binding does not expose
 * repo event-subscription management yet, so the control plane calls the
 * Cloudflare account REST API after it creates/forks each app repo. Replace this
 * adapter with a first-class binding call if/when the binding can create
 * `artifacts.repo:pushed` subscriptions directly.
 */

// Scoped sub-logger so every log entry from this module carries component identity.
const log = logger.withComponent("artifacts-subscriptions");

const defaultArtifactsPushQueueName = "gda-artifacts-push-events";
const eventSubscriptionsPath = "event_subscriptions/subscriptions";

export type EnsureArtifactsRepoPushSubscriptionInput = {
  env: unknown;
  namespace: string;
  repositoryName: string;
  queueName?: string;
  fetcher?: typeof fetch;
};

// Best-effort setup for the queue subscription that turns Git pushes into builds.
export async function ensureArtifactsRepoPushSubscription(
  input: EnsureArtifactsRepoPushSubscriptionInput,
): Promise<void> {
  const accountApiConfig = getControlPlaneAccountApiConfig(input.env);

  if (accountApiConfig === undefined) {
    log.warn("artifacts push subscription skipped: account API credentials unavailable", {
      namespace: input.namespace,
      repositoryName: input.repositoryName,
      reason:
        "CONTROL_PLANE_ACCOUNT_ID or CONTROL_PLANE_API_TOKEN is missing; subscription cannot be managed via the account REST API",
    });

    return;
  }

  // The global `fetch` must keep its `this` bound to `globalThis`; assigning it
  // to a bare variable and calling it strips `this` and throws "Illegal
  // invocation" in Workers. Bind the default so the production path is safe.
  const fetcher = input.fetcher ?? fetch.bind(globalThis);
  const queueName = input.queueName ?? readArtifactsPushQueueName(input.env);

  log.info("artifacts push subscription: resolving queue id", {
    namespace: input.namespace,
    repositoryName: input.repositoryName,
    queueName,
    accountId: accountApiConfig.accountId,
  });

  const queueId = await readQueueIdByName({
    ...accountApiConfig,
    queueName,
    fetcher,
    namespace: input.namespace,
    repositoryName: input.repositoryName,
  });

  const subscriptionName = createArtifactsRepoPushSubscriptionName(input.repositoryName);

  log.info("artifacts push subscription: checking for existing subscription", {
    namespace: input.namespace,
    repositoryName: input.repositoryName,
    subscriptionName,
    accountId: accountApiConfig.accountId,
  });

  const alreadyExists = await hasSubscriptionNamed({
    ...accountApiConfig,
    subscriptionName,
    fetcher,
    namespace: input.namespace,
    repositoryName: input.repositoryName,
  });

  if (alreadyExists) {
    log.info("artifacts push subscription: already exists", {
      namespace: input.namespace,
      repositoryName: input.repositoryName,
      subscriptionName,
    });

    return;
  }

  log.info("artifacts push subscription: creating", {
    namespace: input.namespace,
    repositoryName: input.repositoryName,
    subscriptionName,
    queueName,
    queueId,
    accountId: accountApiConfig.accountId,
  });

  const response = await fetcher(
    cloudflareApiUrl(accountApiConfig.accountId, eventSubscriptionsPath),
    {
      method: "POST",
      headers: apiHeaders(accountApiConfig.apiToken),
      body: JSON.stringify({
        name: subscriptionName,
        enabled: true,
        destination: {
          type: "queues.queue",
          queue_id: queueId,
        },
        source: {
          type: "artifacts.repo",
          namespace: input.namespace,
          repo_name: input.repositoryName,
        },
        events: ["pushed"],
      }),
    },
  );
  const body = await readJsonBody(response);

  if (response.status === 409 || isAlreadyExistsResponse(body)) {
    log.info("artifacts push subscription: create returned already-exists", {
      namespace: input.namespace,
      repositoryName: input.repositoryName,
      subscriptionName,
      status: response.status,
    });

    return;
  }

  if (!response.ok || !isSuccessEnvelope(body)) {
    log.error("artifacts push subscription: create failed", {
      namespace: input.namespace,
      repositoryName: input.repositoryName,
      subscriptionName,
      queueName,
      queueId,
      status: response.status,
      responseBody: body,
    });

    throw new Error(
      `Artifacts push subscription create failed for ${input.repositoryName}${describeFailure(body)}`,
    );
  }

  log.info("artifacts push subscription: created", {
    namespace: input.namespace,
    repositoryName: input.repositoryName,
    subscriptionName,
    queueName,
    queueId,
    responseBody: body,
  });
}

function readArtifactsPushQueueName(env: unknown): string {
  if (!isRecord(env)) {
    return defaultArtifactsPushQueueName;
  }

  const queueName = env["ARTIFACTS_PUSH_QUEUE_NAME"];

  return typeof queueName === "string" && queueName.length > 0
    ? queueName
    : defaultArtifactsPushQueueName;
}

// Deterministic names make repeated prepare calls safe and easy to inspect.
export function createArtifactsRepoPushSubscriptionName(repositoryName: string): string {
  return `gda-artifacts-push-${repositoryName}`;
}

async function readQueueIdByName(input: {
  accountId: string;
  apiToken: string;
  queueName: string;
  fetcher: typeof fetch;
  namespace: string;
  repositoryName: string;
}): Promise<string> {
  const response = await input.fetcher(cloudflareApiUrl(input.accountId, "queues"), {
    headers: apiHeaders(input.apiToken),
  });
  const body = await readJsonBody(response);

  if (!response.ok || !isSuccessEnvelope(body)) {
    log.error("artifacts push subscription: queue list failed", {
      namespace: input.namespace,
      repositoryName: input.repositoryName,
      queueName: input.queueName,
      accountId: input.accountId,
      status: response.status,
      responseBody: body,
    });

    throw new Error(`Cloudflare Queues list failed${describeFailure(body)}`);
  }

  const queues = isRecord(body) && Array.isArray(body["result"]) ? body["result"] : [];
  const queue = queues.find((candidate) => {
    return isRecord(candidate) && candidate["queue_name"] === input.queueName;
  });
  const queueId = isRecord(queue) && typeof queue["queue_id"] === "string"
    ? queue["queue_id"]
    : undefined;

  if (queueId === undefined || queueId.length === 0) {
    log.error("artifacts push subscription: queue not found", {
      namespace: input.namespace,
      repositoryName: input.repositoryName,
      queueName: input.queueName,
      accountId: input.accountId,
      availableQueueNames: queues
        .filter((candidate): candidate is Record<string, unknown> => isRecord(candidate))
        .map((candidate) => candidate["queue_name"])
        .filter((name): name is string => typeof name === "string"),
    });

    throw new Error(`Cloudflare Queue not found: ${input.queueName}`);
  }

  log.info("artifacts push subscription: resolved queue id", {
    namespace: input.namespace,
    repositoryName: input.repositoryName,
    queueName: input.queueName,
    queueId,
  });

  return queueId;
}

async function hasSubscriptionNamed(input: {
  accountId: string;
  apiToken: string;
  subscriptionName: string;
  fetcher: typeof fetch;
  namespace: string;
  repositoryName: string;
}): Promise<boolean> {
  const response = await input.fetcher(
    cloudflareApiUrl(input.accountId, eventSubscriptionsPath),
    { headers: apiHeaders(input.apiToken) },
  );
  const body = await readJsonBody(response);

  if (!response.ok || !isSuccessEnvelope(body)) {
    // A list failure is not a hard stop because the subsequent create call will
    // surface any real permission problem with a clearer error. Log it so the
    // operator can see why the existence check was skipped.
    log.warn("artifacts push subscription: subscription list failed", {
      namespace: input.namespace,
      repositoryName: input.repositoryName,
      subscriptionName: input.subscriptionName,
      accountId: input.accountId,
      status: response.status,
      responseBody: body,
    });

    return false;
  }

  const subscriptions = isRecord(body) && Array.isArray(body["result"]) ? body["result"] : [];
  const exists = subscriptions.some((candidate) => {
    return isRecord(candidate) && candidate["name"] === input.subscriptionName;
  });

  log.info("artifacts push subscription: subscription list result", {
    namespace: input.namespace,
    repositoryName: input.repositoryName,
    subscriptionName: input.subscriptionName,
    exists,
    listedCount: subscriptions.length,
  });

  return exists;
}

function cloudflareApiUrl(accountId: string, path: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/${path}`;
}

function apiHeaders(apiToken: string): HeadersInit {
  return {
    authorization: `Bearer ${apiToken}`,
    "content-type": "application/json",
  };
}

async function readJsonBody(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined) as Promise<unknown>;
}

function isSuccessEnvelope(body: unknown): boolean {
  return isRecord(body) && body["success"] === true;
}

function isAlreadyExistsResponse(body: unknown): boolean {
  if (!isRecord(body)) {
    return false;
  }

  const details = [body["errors"], body["messages"]]
    .filter(Array.isArray)
    .flat()
    .map((entry) => isRecord(entry) ? String(entry["message"] ?? "") : String(entry));

  return details.some((message) => /already exists|duplicate/i.test(message));
}

function describeFailure(body: unknown): string {
  if (!isRecord(body)) {
    return "";
  }

  const detail = [body["errors"], body["messages"]]
    .filter(Array.isArray)
    .flat()
    .map((entry) => {
      if (!isRecord(entry)) {
        return String(entry);
      }

      const code = typeof entry["code"] === "number" ? `${entry["code"]}: ` : "";
      const message = typeof entry["message"] === "string" ? entry["message"] : "";

      return `${code}${message}`.trim();
    })
    .filter((message) => message.length > 0)
    .join(", ");

  return detail.length === 0 ? "" : `: ${detail}`;
}
