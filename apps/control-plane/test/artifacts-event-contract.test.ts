import { artifactsRepoPushedEventSchema } from "@gda/contracts";
import { describe, expect, it } from "vitest";

/**
 * Real Artifacts event contract accepted by direct Workflow intake.
 *
 * The event shape comes from Queues event subscriptions. Regression coverage is
 * important because the mock push event intentionally has a different local-only
 * shape, and a real event must not fall through to that parser.
 */
describe("artifactsRepoPushedEventSchema", () => {
  it("accepts documented repository-level pushed events", () => {
    const parsed = artifactsRepoPushedEventSchema.parse({
      type: "cf.artifacts.repo.pushed",
      source: {
        type: "artifacts.repo",
        namespace: "gda",
        repoName: "tenant-tenant-1-app-app-1",
      },
      payload: {
        ref: "refs/heads/main",
        before: "1111111111111111111111111111111111111111",
        after: "2222222222222222222222222222222222222222",
        commits: [],
        totalCommitsCount: 1,
        commitsTruncated: false,
      },
      metadata: {
        eventSubscriptionId: "subscription-1",
      },
    });

    expect(parsed.source.type).toBe("artifacts.repo");
    expect(parsed.payload.after).toBe("2222222222222222222222222222222222222222");
  });
});
