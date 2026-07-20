import { describe, expect, it, vi } from "vitest";

import {
  createArtifactsRepoPushSubscriptionName,
  ensureArtifactsRepoPushSubscription,
} from "../src/apps/artifacts-event-subscriptions.js";

// Tests the account API shim without touching Cloudflare. The real Worker uses
// this after repo preparation so Git pushes can arrive through the queue.

describe("ensureArtifactsRepoPushSubscription", () => {
  it("does nothing when the control-plane account token is not configured", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetcher = vi.fn(async () => jsonResponse({ success: true })) as unknown as typeof fetch;

    await ensureArtifactsRepoPushSubscription({
      env: {},
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
      fetcher,
    });

    expect(fetcher).not.toHaveBeenCalled();
    // Logger emits a single JSON string; parse it to verify the message and fields.
    const warnArg = warnSpy.mock.calls[0]?.[0] as string;
    const warnEntry = JSON.parse(warnArg);
    expect(warnEntry.message).toBe(
      "artifacts push subscription skipped: account API credentials unavailable",
    );
    expect(warnEntry).toMatchObject({
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
    });
    warnSpy.mockRestore();
  });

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

    await ensureArtifactsRepoPushSubscription({
      env: {
        CONTROL_PLANE_ACCOUNT_ID: "account-123",
        CONTROL_PLANE_API_TOKEN: "token-123",
        ARTIFACTS_PUSH_QUEUE_NAME: "custom-artifacts-push-events",
      },
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
      queueName: "gda-artifacts-push-events",
      fetcher,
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

    await ensureArtifactsRepoPushSubscription({
      env: {
        CONTROL_PLANE_ACCOUNT_ID: "account-123",
        CONTROL_PLANE_API_TOKEN: "token-123",
        ARTIFACTS_PUSH_QUEUE_NAME: "custom-artifacts-push-events",
      },
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
      fetcher,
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

      return jsonResponse({ success: true, result: [{ name: subscriptionName }] });
    }) as unknown as typeof fetch;

    await ensureArtifactsRepoPushSubscription({
      env: {
        CONTROL_PLANE_ACCOUNT_ID: "account-123",
        CONTROL_PLANE_API_TOKEN: "token-123",
      },
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
      fetcher,
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("logs and throws when the configured queue cannot be found", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetcher = vi.fn(async () => {
      return jsonResponse({
        success: true,
        result: [{ queue_id: "queue-456", queue_name: "other-queue" }],
      });
    }) as unknown as typeof fetch;

    await expect(
      ensureArtifactsRepoPushSubscription({
        env: {
          CONTROL_PLANE_ACCOUNT_ID: "account-123",
          CONTROL_PLANE_API_TOKEN: "token-123",
          ARTIFACTS_PUSH_QUEUE_NAME: "missing-queue",
        },
        namespace: "gda",
        repositoryName: "quiet-river-12345678",
        fetcher,
      }),
    ).rejects.toThrow("Cloudflare Queue not found: missing-queue");

    // Logger emits a single JSON string; find the "queue not found" entry.
    const errorEntry = errorSpy.mock.calls
      .map((call) => JSON.parse(call[0] as string))
      .find((entry) => entry.message === "artifacts push subscription: queue not found");
    expect(errorEntry).toMatchObject({
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
      queueName: "missing-queue",
      availableQueueNames: ["other-queue"],
    });
    errorSpy.mockRestore();
  });

  it("logs and throws when subscription creation fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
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
        success: false,
        errors: [{ code: 1000, message: "Invalid repository source" }],
      }, 400);
    }) as unknown as typeof fetch;

    await expect(
      ensureArtifactsRepoPushSubscription({
        env: {
          CONTROL_PLANE_ACCOUNT_ID: "account-123",
          CONTROL_PLANE_API_TOKEN: "token-123",
        },
        namespace: "gda",
        repositoryName: "quiet-river-12345678",
        fetcher,
      }),
    ).rejects.toThrow("Artifacts push subscription create failed for quiet-river-12345678");

    // Logger emits a single JSON string; find the "create failed" entry.
    const errorEntry = errorSpy.mock.calls
      .map((call) => JSON.parse(call[0] as string))
      .find((entry) => entry.message === "artifacts push subscription: create failed");
    expect(errorEntry).toMatchObject({
      namespace: "gda",
      repositoryName: "quiet-river-12345678",
      status: 400,
      responseBody: expect.objectContaining({
        success: false,
        errors: [{ code: 1000, message: "Invalid repository source" }],
      }),
    });
    errorSpy.mockRestore();
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
