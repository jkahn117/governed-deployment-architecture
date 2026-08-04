import { describe, expect, it, vi } from "vitest";

import {
  createEventSubscriptionsManager,
  createArtifactsRepoPushSubscriptionName,
} from "../src/platforms/artifacts/event-subscriptions-manager.js";

// Tests the account API shim without touching Cloudflare. The real Worker uses
// this after repo preparation so Git pushes can arrive through the queue.

describe("ensureArtifactsRepoPushSubscription", () => {
  it("creates the repo-level Artifacts push subscription for the prepared repo", async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });

      if (requests.length === 1) {
        return jsonResponse({
          success: true,
          result: [{ queue_id: "queue-123", queue_name: "gda-artifacts-push-events" }],
        });
      }

      if (requests.length === 2) {
        return jsonResponse({ success: true, result: [] });
      }

      return jsonResponse({ success: true, result: { id: "subscription-123" } });
    }) as unknown as typeof fetch;

    const manager = createEventSubscriptionsManager({
      accountId: "account-123",
      apiToken: "token-123",
      fetcher,
    });
    await manager.ensureArtifactsRepoPushSubscription({
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
      queueName: "gda-artifacts-push-events",
    });

    expect(requests).toHaveLength(3);
    expect(requests[2]?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/account-123/event_subscriptions/subscriptions",
    );
    expect(requests[2]?.init).toEqual(expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(requests[2]?.init?.body))).toEqual({
      name: createArtifactsRepoPushSubscriptionName("quiet-river-12345678"),
      enabled: true,
      destination: {
        type: "queues.queue",
        queue_id: "queue-123",
      },
      source: {
        type: "artifacts.repo",
        namespace: "gda",
        repo_name: "quiet-river-12345678",
      },
      events: ["pushed"],
    });
  });

  it("uses the configured queue name when no explicit queue name is provided", async () => {
    const fetcher = vi.fn(async () => {
      return jsonResponse({
        success: true,
        result: [{ queue_id: "queue-456", queue_name: "custom-artifacts-push-events" }],
      });
    }) as unknown as typeof fetch;

    const manager = createEventSubscriptionsManager({
      accountId: "account-123",
      apiToken: "token-123",
      fetcher,
    });
    await manager.ensureArtifactsRepoPushSubscription({
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
      queueName: "custom-artifacts-push-events",
    });

    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("skips create when the deterministic subscription already exists", async () => {
    const subscriptionName = createArtifactsRepoPushSubscriptionName("quiet-river-12345678");
    let requestCount = 0;
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      requestCount += 1;

      if (requestCount === 1) {
        return jsonResponse({
          success: true,
          result: [{ queue_id: "queue-123", queue_name: "gda-artifacts-push-events" }],
        });
      }

      return jsonResponse({
        success: true,
        result: [pushSubscription(subscriptionName)],
      });
    }) as unknown as typeof fetch;

    const manager = createEventSubscriptionsManager({
      accountId: "account-123",
      apiToken: "token-123",
      fetcher,
    });
    await manager.ensureArtifactsRepoPushSubscription({
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
      queueName: "gda-artifacts-push-events",
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects a disabled same-name subscription as conflicting wiring", async () => {
    const subscriptionName = createArtifactsRepoPushSubscriptionName("quiet-river-12345678");
    let requestCount = 0;
    const fetcher = vi.fn(async () => {
      requestCount += 1;

      if (requestCount === 1) {
        return jsonResponse({
          success: true,
          result: [{ queue_id: "queue-123", queue_name: "gda-artifacts-push-events" }],
        });
      }

      return jsonResponse({
        success: true,
        result: [{ ...pushSubscription(subscriptionName), enabled: false }],
      });
    }) as unknown as typeof fetch;

    await expect(
      createEventSubscriptionsManager({
        accountId: "account-123",
        apiToken: "token-123",
        fetcher,
      }).ensureArtifactsRepoPushSubscription({
        namespace: "gda",
        repositoryName: "quiet-river-12345678",
        queueName: "gda-artifacts-push-events",
      }),
    ).rejects.toThrow("exists with conflicting wiring");
  });

  it("throws when the configured queue cannot be found", async () => {
    const fetcher = vi.fn(async () => {
      return jsonResponse({
        success: true,
        result: [{ queue_id: "queue-456", queue_name: "other-queue" }],
      });
    }) as unknown as typeof fetch;

    await expect(
      createEventSubscriptionsManager({
        accountId: "account-123",
        apiToken: "token-123",
        fetcher,
      }).ensureArtifactsRepoPushSubscription({
        namespace: "gda",
        repositoryName: "quiet-river-12345678",
        queueName: "missing-queue",
      }),
    ).rejects.toThrow("Cloudflare Queue not found: missing-queue");

  });

  it("throws when subscription creation fails", async () => {
    let requestCount = 0;
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      requestCount += 1;

      if (requestCount === 1) {
        return jsonResponse({
          success: true,
          result: [{ queue_id: "queue-123", queue_name: "gda-artifacts-push-events" }],
        });
      }

      if (requestCount === 2) {
        return jsonResponse({ success: true, result: [] });
      }

      return jsonResponse({
        success: false,
        errors: [{ code: 1000, message: "Invalid repository source" }],
      }, 400);
    }) as unknown as typeof fetch;

    await expect(
      createEventSubscriptionsManager({
        accountId: "account-123",
        apiToken: "token-123",
        fetcher,
      }).ensureArtifactsRepoPushSubscription({
        namespace: "gda",
        repositoryName: "quiet-river-12345678",
        queueName: "gda-artifacts-push-events",
      }),
    ).rejects.toThrow("Artifacts push subscription create failed for quiet-river-12345678");

  });

  it("deletes no subscription when the deterministic name is absent", async () => {
    const fetcher = vi.fn(async () => jsonResponse({ success: true, result: [] })) as unknown as typeof fetch;
    const manager = createEventSubscriptionsManager({
      accountId: "account-123",
      apiToken: "token-123",
      fetcher,
    });

    await manager.deleteArtifactsRepoPushSubscription({ repositoryName: "quiet-river-12345678" });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.cloudflare.com/client/v4/accounts/account-123/event_subscriptions/subscriptions",
      expect.any(Object),
    );
  });

  it("deletes a named subscription by id and treats a concurrent 404 as success", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        return jsonResponse({ success: false, errors: [{ message: "not found" }] }, 404);
      }

      return jsonResponse({
        success: true,
        result: [{ id: "subscription-123", name: createArtifactsRepoPushSubscriptionName("quiet-river-12345678") }],
      });
    }) as unknown as typeof fetch;
    const manager = createEventSubscriptionsManager({
      accountId: "account-123",
      apiToken: "token-123",
      fetcher,
    });

    await manager.deleteArtifactsRepoPushSubscription({ repositoryName: "quiet-river-12345678" });

    expect(fetcher).toHaveBeenLastCalledWith(
      "https://api.cloudflare.com/client/v4/accounts/account-123/event_subscriptions/subscriptions/subscription-123",
      expect.objectContaining({ method: "DELETE" }),
    );
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function pushSubscription(name: string): Record<string, unknown> {
  return {
    name,
    enabled: true,
    destination: { type: "queues.queue", queue_id: "queue-123" },
    source: {
      type: "artifacts.repo",
      namespace: "gda",
      repo_name: "quiet-river-12345678",
    },
    events: ["pushed"],
  };
}
