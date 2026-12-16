import { isDeepStrictEqual } from 'node:util';
import { readAppliedNanoHostPhysicalEpochFence } from '../storage/command-request-records.js';
import { type CoreDb, readWorkspaceLifecycle, type WorkspaceDb } from '../storage/db.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import { readJournalCreateSubject } from './nanohost-create-settlement.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';
import {
  getWorkerBackendSession,
  readNanoHostCreatorForSession,
  readNanoHostOriginalPlacement,
} from './worker-backend-session-records.js';

/** The qualified successor that proves one older-origin resident physically absent. */
export interface PriorEpochQualification {
  readonly fenceRef: string;
  readonly coveredGeneration: number;
  readonly observingGeneration: number;
}

/** The ready target that observes an older-origin resident. */
export interface PriorEpochObserver {
  readonly identityId: string;
  readonly targetId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string | null;
  readonly connectionGeneration: number;
}

/**
 * Reads the qualified replacement for one older-origin resident on its own target.
 * The origin Epoch's closure must cover the resident's Create and precede the observer.
 */
export function readPriorEpochQualification(
  {
    core,
    sqlite,
    workspaceDb,
  }: { core: CoreDb; sqlite: CoreDb['sqlite']; workspaceDb: WorkspaceDb },
  workspaceId: string,
  creator: WorkerBackendSessionRecord,
  observer: PriorEpochObserver
): PriorEpochQualification | null {
  if (
    workspaceId !== creator.workspaceId ||
    workspaceId !== workspaceDb.workspaceId ||
    !isDeepStrictEqual(getWorkerBackendSession({ sqlite }, creator.attemptId), creator) ||
    readNanoHostCreatorForSession({ sqlite }, creator)?.attemptId !== creator.attemptId
  )
    return null;
  if (
    creator.originPhysicalEpoch === observer.physicalEpoch ||
    creator.runtimeTargetId !== observer.targetId ||
    creator.deploymentId !== observer.deploymentId
  )
    return null;
  const fence = readAppliedNanoHostPhysicalEpochFence(
    {
      deploymentId: observer.deploymentId,
      runtimeTargetId: observer.targetId,
      physicalEpoch: creator.originPhysicalEpoch,
      minimumGeneration: 1,
    },
    null,
    sqlite
  );
  if (!fence || fence.coveredGeneration >= observer.connectionGeneration) return null;
  const attempt = requireSchedulerExecutionAttempt(core, creator.attemptId);
  const { create } =
    readJournalCreateSubject(workspaceDb, attempt, creator, observer, {
      generation: readWorkspaceLifecycle(core.sqlite, workspaceId)?.generation,
      original: readNanoHostOriginalPlacement(
        { sqlite },
        `worker_backend_sessions:${creator.attemptId}`
      ),
    }) ?? {};
  if (!create || create.connectionGeneration > fence.coveredGeneration) return null;
  return {
    fenceRef: fence.receipt.receiptDigest,
    coveredGeneration: fence.coveredGeneration,
    observingGeneration: observer.connectionGeneration,
  };
}
