import { isRecord } from "../../lib.js";

const eventSubscriptionsPath = "event_subscriptions/subscriptions";

/** Account-management capabilities needed for Artifacts push subscriptions. */
export interface EventSubscriptionsManager {
  ensureArtifactsRepoPushSubscription(input: {
    namespace: string;
    repositoryName: string;
    queueName: string;
  }): Promise<void>;
  deleteArtifactsRepoPushSubscription(input: {
    repositoryName: string;
  }): Promise<void>;
}

/**
 * Creates the narrow REST adapter for Event Subscriptions.
 *
 * Artifacts bindings do not expose event-subscription lifecycle methods, so
 * account credentials and fetch are confined to this management-only adapter.
 */
export function createEventSubscriptionsManager(input: {
  accountId: string;
  apiToken: string;
  fetcher?: typeof fetch;
}): EventSubscriptionsManager {
  const fetcher = input.fetcher ?? fetch.bind(globalThis);

  return {
    async ensureArtifactsRepoPushSubscription(subscriptionInput) {
      const queueId = await readQueueIdByName({
        accountId: input.accountId,
        apiToken: input.apiToken,
        queueName: subscriptionInput.queueName,
        fetcher,
      });
      const subscriptionName = createArtifactsRepoPushSubscriptionName(
        subscriptionInput.repositoryName,
      );
      const existing = await findSubscriptionByName({
        accountId: input.accountId,
        apiToken: input.apiToken,
        subscriptionName,
        fetcher,
      });

      if (existing !== undefined) {
        if (!isExpectedPushSubscription(existing, { ...subscriptionInput, queueId })) {
          throw new Error(
            `Artifacts push subscription ${subscriptionName} exists with conflicting wiring`,
          );
        }
        return;
      }

      const response = await fetcher(
        cloudflareApiUrl(input.accountId, eventSubscriptionsPath),
        {
          method: "POST",
          headers: apiHeaders(input.apiToken),
          body: JSON.stringify({
            name: subscriptionName,
            enabled: true,
            destination: { type: "queues.queue", queue_id: queueId },
            source: {
              type: "artifacts.repo",
              namespace: subscriptionInput.namespace,
              repo_name: subscriptionInput.repositoryName,
            },
            events: ["pushed"],
          }),
        },
      );
      const body = await readJsonBody(response);

      if (response.status === 409 || isAlreadyExistsResponse(body)) {
        const confirmed = await findSubscriptionByName({
          accountId: input.accountId,
          apiToken: input.apiToken,
          subscriptionName,
          fetcher,
        });
        if (confirmed !== undefined && isExpectedPushSubscription(
          confirmed,
          { ...subscriptionInput, queueId },
        )) {
          return;
        }
        throw new Error(
          `Artifacts push subscription conflict was not confirmed for ${subscriptionInput.repositoryName}`,
        );
      }

      if (!response.ok || !isSuccessEnvelope(body)) {
        throw new Error(
          `Artifacts push subscription create failed for ${subscriptionInput.repositoryName}${describeFailure(body)}`,
        );
      }
    },

    async deleteArtifactsRepoPushSubscription(subscriptionInput) {
      const subscriptionName = createArtifactsRepoPushSubscriptionName(
        subscriptionInput.repositoryName,
      );
      const existing = await findSubscriptionByName({
        accountId: input.accountId,
        apiToken: input.apiToken,
        subscriptionName,
        fetcher,
      });

      if (existing === undefined) {
        return;
      }

      const subscriptionId = readString(existing, "id");
      if (subscriptionId === undefined) {
        throw new Error(
          `Artifacts push subscription ${subscriptionName} did not include an id`,
        );
      }

      const response = await fetcher(
        cloudflareApiUrl(
          input.accountId,
          `${eventSubscriptionsPath}/${encodeURIComponent(subscriptionId)}`,
        ),
        { method: "DELETE", headers: apiHeaders(input.apiToken) },
      );

      // Deletion is idempotent when another retry removed the subscription first.
      if (response.status === 404) {
        return;
      }

      const body = await readJsonBody(response);
      if (!response.ok || !isSuccessEnvelope(body)) {
        throw new Error(
          `Artifacts push subscription delete failed for ${subscriptionInput.repositoryName}${describeFailure(body)}`,
        );
      }
    },
  };
}

/** Deterministic names make subscription ensure and deletion idempotent. */
export function createArtifactsRepoPushSubscriptionName(repositoryName: string): string {
  return `gda-artifacts-push-${repositoryName}`;
}

async function readQueueIdByName(input: {
  accountId: string;
  apiToken: string;
  queueName: string;
  fetcher: typeof fetch;
}): Promise<string> {
  const response = await input.fetcher(cloudflareApiUrl(input.accountId, "queues"), {
    headers: apiHeaders(input.apiToken),
  });
  const body = await readJsonBody(response);

  if (!response.ok || !isSuccessEnvelope(body)) {
    throw new Error(`Cloudflare Queues list failed${describeFailure(body)}`);
  }

  const queues = readResultArray(body);
  const queue = queues.find((candidate) => {
    return isRecord(candidate) && candidate["queue_name"] === input.queueName;
  });
  const queueId = readString(queue, "queue_id");

  if (queueId === undefined) {
    throw new Error(`Cloudflare Queue not found: ${input.queueName}`);
  }

  return queueId;
}

async function findSubscriptionByName(input: {
  accountId: string;
  apiToken: string;
  subscriptionName: string;
  fetcher: typeof fetch;
}): Promise<Record<string, unknown> | undefined> {
  const response = await input.fetcher(
    cloudflareApiUrl(input.accountId, eventSubscriptionsPath),
    { headers: apiHeaders(input.apiToken) },
  );
  const body = await readJsonBody(response);

  if (!response.ok || !isSuccessEnvelope(body)) {
    throw new Error(`Cloudflare Event Subscriptions list failed${describeFailure(body)}`);
  }

  return readResultArray(body).find((candidate): candidate is Record<string, unknown> => {
    return isRecord(candidate) && candidate["name"] === input.subscriptionName;
  });
}

function isExpectedPushSubscription(
  candidate: Record<string, unknown>,
  expected: {
    namespace: string;
    repositoryName: string;
    queueId: string;
  },
): boolean {
  const destination = candidate["destination"];
  const source = candidate["source"];
  const events = candidate["events"];

  return candidate["enabled"] === true
    && isRecord(destination)
    && destination["type"] === "queues.queue"
    && destination["queue_id"] === expected.queueId
    && isRecord(source)
    && source["type"] === "artifacts.repo"
    && source["namespace"] === expected.namespace
    && source["repo_name"] === expected.repositoryName
    && Array.isArray(events)
    && events.includes("pushed");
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

function readResultArray(body: unknown): unknown[] {
  return isRecord(body) && Array.isArray(body["result"]) ? body["result"] : [];
}

function readString(value: unknown, property: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const candidate = value[property];
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function isSuccessEnvelope(body: unknown): boolean {
  return isRecord(body) && body["success"] === true;
}

function isAlreadyExistsResponse(body: unknown): boolean {
  return describeFailure(body).match(/already exists|duplicate/i) !== null;
}

function describeFailure(body: unknown): string {
  if (!isRecord(body)) {
    return "";
  }

  const detail = [body["errors"], body["messages"]]
    .filter(Array.isArray)
    .flat()
    .map((entry) => isRecord(entry) ? String(entry["message"] ?? "") : String(entry))
    .filter((message) => message.length > 0)
    .join(", ");

  return detail.length === 0 ? "" : `: ${detail}`;
}
