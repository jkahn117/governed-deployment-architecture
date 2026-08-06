import { createQueuedBuildLifecycle, createSourceIdentity } from "@gda/build-lifecycle";
import type { SourceIdentity } from "@gda/contracts";
import { describe, expect, it } from "vitest";

import { createInMemoryControlPlaneRepository } from "../src/platforms/repository/repository.js";

/**
 * Seam: ControlPlaneRepository.claimCanonicalBuildSource
 *
 * Concurrent intake for one (app, deploy branch, source commit) must produce
 * exactly one BuildAttempt and one workflow-instance winner. Losers recover the
 * canonical records and do not create parallel lifecycle state.
 */
describe("canonical build source claim", () => {
  it("creates one attempt when the source key is free", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const sourceIdentity = testSourceIdentity();
    const proposed = proposedLifecycle({
      sourceIdentity,
      workflowInstanceId: "workflow-winner-1",
      buildAttemptId: "build_winner_1",
      buildSessionId: "build_session_winner_1",
    });

    const claim = await repository.claimCanonicalBuildSource({
      buildAttempt: proposed.buildAttempt,
      buildSession: proposed.buildSession,
      buildEvents: proposed.buildEvents,
    });

    expect(claim.role).toBe("winner");
    expect(claim.created).toBe(true);
    expect(claim.buildAttempt.id).toBe("build_winner_1");
    expect(claim.buildAttempt.workflowInstanceId).toBe("workflow-winner-1");
    expect(claim.buildSession.id).toBe("build_session_winner_1");
    await expect(repository.listBuildAttempts({})).resolves.toHaveLength(1);
  });

  it("recovers the same lifecycle when the winning instance retries", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const sourceIdentity = testSourceIdentity();
    const proposed = proposedLifecycle({
      sourceIdentity,
      workflowInstanceId: "workflow-winner-1",
      buildAttemptId: "build_winner_1",
      buildSessionId: "build_session_winner_1",
    });

    await repository.claimCanonicalBuildSource({
      buildAttempt: proposed.buildAttempt,
      buildSession: proposed.buildSession,
      buildEvents: proposed.buildEvents,
    });

    const retry = await repository.claimCanonicalBuildSource({
      buildAttempt: {
        ...proposed.buildAttempt,
        id: "build_retry_should_not_win",
        buildSessionId: "build_session_retry_should_not_win",
      },
      buildSession: {
        ...proposed.buildSession,
        id: "build_session_retry_should_not_win",
        buildAttemptId: "build_retry_should_not_win",
      },
      buildEvents: proposed.buildEvents.map((event) => ({
        ...event,
        id: "build_event_retry_should_not_win",
        buildAttemptId: "build_retry_should_not_win",
      })),
    });

    expect(retry.role).toBe("winner");
    expect(retry.created).toBe(false);
    expect(retry.buildAttempt.id).toBe("build_winner_1");
    expect(retry.buildSession.id).toBe("build_session_winner_1");
    await expect(repository.listBuildAttempts({})).resolves.toHaveLength(1);
  });

  it("returns the canonical winner to a different native instance", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const sourceIdentity = testSourceIdentity();
    const winnerProposed = proposedLifecycle({
      sourceIdentity,
      workflowInstanceId: "workflow-winner-1",
      buildAttemptId: "build_winner_1",
      buildSessionId: "build_session_winner_1",
    });
    const loserProposed = proposedLifecycle({
      sourceIdentity,
      workflowInstanceId: "workflow-loser-2",
      buildAttemptId: "build_loser_2",
      buildSessionId: "build_session_loser_2",
    });

    await repository.claimCanonicalBuildSource({
      buildAttempt: winnerProposed.buildAttempt,
      buildSession: winnerProposed.buildSession,
      buildEvents: winnerProposed.buildEvents,
    });

    const loser = await repository.claimCanonicalBuildSource({
      buildAttempt: loserProposed.buildAttempt,
      buildSession: loserProposed.buildSession,
      buildEvents: loserProposed.buildEvents,
    });

    expect(loser.role).toBe("duplicate");
    expect(loser.created).toBe(false);
    expect(loser.buildAttempt.id).toBe("build_winner_1");
    expect(loser.buildAttempt.workflowInstanceId).toBe("workflow-winner-1");
    await expect(repository.listBuildAttempts({})).resolves.toHaveLength(1);
    await expect(repository.getBuildSession("build_session_loser_2")).resolves.toBeUndefined();
  });

  it("lets only one of concurrent claimants win the source key", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const sourceIdentity = testSourceIdentity();
    const claimants = Array.from({ length: 8 }, (_, index) =>
      proposedLifecycle({
        sourceIdentity,
        workflowInstanceId: `workflow-race-${index}`,
        buildAttemptId: `build_race_${index}`,
        buildSessionId: `build_session_race_${index}`,
      }),
    );

    const results = await Promise.all(
      claimants.map((proposed) =>
        repository.claimCanonicalBuildSource({
          buildAttempt: proposed.buildAttempt,
          buildSession: proposed.buildSession,
          buildEvents: proposed.buildEvents,
        }),
      ),
    );

    const winners = results.filter((result) => result.role === "winner" && result.created);
    const recoveredOrDuplicate = results.filter(
      (result) => !(result.role === "winner" && result.created),
    );
    const canonicalIds = new Set(results.map((result) => result.buildAttempt.id));

    expect(winners).toHaveLength(1);
    expect(recoveredOrDuplicate).toHaveLength(7);
    expect(canonicalIds.size).toBe(1);
    await expect(repository.listBuildAttempts({})).resolves.toHaveLength(1);

    const winnerId = winners[0]?.buildAttempt.workflowInstanceId;
    expect(winnerId).toBeDefined();
    for (const result of results) {
      expect(result.buildAttempt.workflowInstanceId).toBe(winnerId);
    }
  });

  it("keeps BuildAttempt.id as the durable identity across claim outcomes", async () => {
    const repository = createInMemoryControlPlaneRepository();
    const sourceIdentity = testSourceIdentity();
    const proposed = proposedLifecycle({
      sourceIdentity,
      workflowInstanceId: "workflow-winner-1",
      buildAttemptId: "build_canonical_id",
      buildSessionId: "build_session_canonical",
    });

    const created = await repository.claimCanonicalBuildSource({
      buildAttempt: proposed.buildAttempt,
      buildSession: proposed.buildSession,
      buildEvents: proposed.buildEvents,
    });
    const bySource = await repository.getBuildAttemptBySource({
      appId: created.buildAttempt.appId,
      deployBranch: sourceIdentity.deployBranch,
      commitSha: sourceIdentity.commitSha,
    });

    expect(bySource?.id).toBe("build_canonical_id");
    expect(bySource?.id).toBe(created.buildAttempt.id);
  });
});

function testSourceIdentity(): SourceIdentity {
  return createSourceIdentity({
    sourceRepository: {
      artifactsNamespace: "ns-claim",
      repositoryName: "app-claim",
      gitRemoteUrl: "https://artifacts.example/ns-claim/app-claim.git",
      deployBranch: "main",
      preparationReadyAt: "2026-08-04T00:00:00.000Z",
      lineage: {
        templateRepositoryName: "template-static",
        baselineCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    },
    pushedRef: "refs/heads/main",
    commitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  });
}

function proposedLifecycle(input: {
  sourceIdentity: SourceIdentity;
  workflowInstanceId: string;
  buildAttemptId: string;
  buildSessionId: string;
}) {
  return createQueuedBuildLifecycle({
    appId: "app_claim",
    tenantId: "tenant_claim",
    sourceIdentity: input.sourceIdentity,
    buildAttemptId: input.buildAttemptId,
    buildSessionId: input.buildSessionId,
    now: "2026-08-04T12:00:00.000Z",
    sessionExpiresAt: "2026-08-04T12:15:00.000Z",
    eventId: `build_event_${input.buildAttemptId}_queueing`,
    workflowInstanceId: input.workflowInstanceId,
  });
}
