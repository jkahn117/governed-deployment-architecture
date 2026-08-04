import type { ControlPlaneRepository } from "../../platforms/repository/repository.js";

/** Stable stage identities persisted for cleanup progress and dashboard failures. */
export const archiveCleanupStageNames = [
  "purge-route-cache",
  "cancel-builds",
  "delete-push-subscription",
  "delete-user-script",
  "delete-source-repository",
  "deprovision-capabilities",
  "delete-artifact-archives",
] as const;

/** One durable archive cleanup checkpoint. */
export type ArchiveCleanupStageName = typeof archiveCleanupStageNames[number];

/** Idempotent side effect associated with a cleanup checkpoint. */
export type ArchiveCleanupStage = {
  name: ArchiveCleanupStageName;
  run(): Promise<void>;
};

/** Runs idempotent cleanup stages in order and persists lifecycle checkpoints. */
export async function runArchiveCleanupStages(input: {
  repository: ControlPlaneRepository;
  appId: string;
  workflowInstanceId: string;
  stages: ArchiveCleanupStage[];
  runStep(name: string, action: () => Promise<void>): Promise<void>;
  now?: () => string;
}): Promise<void> {
  const now = input.now ?? (() => new Date().toISOString());
  let appRecord = await input.repository.getApp(input.appId);

  if (appRecord === undefined || appRecord.status !== "archived") {
    throw new Error(`archived app was not found: ${input.appId}`);
  }

  appRecord = {
    ...appRecord,
    archiveCleanup: {
      status: "running",
      workflowInstanceId: input.workflowInstanceId,
      updatedAt: now(),
    },
    updatedAt: now(),
  };
  await input.repository.saveApp(appRecord);

  for (const stage of input.stages) {
    try {
      await input.runStep(stage.name, stage.run);
      const updatedAt = now();
      appRecord = {
        ...appRecord,
        archiveCleanup: {
          status: "running",
          workflowInstanceId: input.workflowInstanceId,
          lastCompletedStage: stage.name,
          updatedAt,
        },
        updatedAt,
      };
      await input.repository.saveApp(appRecord);
    } catch (error) {
      const updatedAt = now();
      appRecord = {
        ...appRecord,
        archiveCleanup: {
          status: "failed",
          workflowInstanceId: input.workflowInstanceId,
          ...(appRecord.archiveCleanup?.lastCompletedStage === undefined
            ? {}
            : { lastCompletedStage: appRecord.archiveCleanup.lastCompletedStage }),
          failedStage: stage.name,
          error: error instanceof Error ? error.message : String(error),
          updatedAt,
        },
        updatedAt,
      };
      await input.repository.saveApp(appRecord);
      throw error;
    }
  }

  const updatedAt = now();
  await input.repository.saveApp({
    ...appRecord,
    archiveCleanup: {
      status: "complete",
      workflowInstanceId: input.workflowInstanceId,
      lastCompletedStage: archiveCleanupStageNames.at(-1)!,
      updatedAt,
    },
    updatedAt,
  });
}
