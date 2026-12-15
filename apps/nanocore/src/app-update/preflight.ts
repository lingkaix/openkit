import { isDeepStrictEqual } from 'node:util';
import type { AppUpdatePreflightResponse } from '@openkit/app-api-schemas';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import { OperationError } from '../operation-error.js';
import { listOpenSchedulerExecutionAttempts } from '../runtime/execution-attempt-records.js';
import { listQueuedSchedulerAdmissionEntries } from '../scheduler-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';

/** Collect Native evidence first, then count current owners without yielding. */
export async function observeAppUpdatePreflight(
  dependencies: Pick<OperationInvocationDependencies, 'coreDb' | 'store' | 'inflightCommands'>,
  now: () => number = Date.now
): Promise<AppUpdatePreflightResponse> {
  const { coreDb, store, inflightCommands } = dependencies;
  if (!coreDb || !store || !inflightCommands)
    throw new OperationError(
      'app_update_unavailable',
      'Deployment work observation is unavailable.',
      503
    );
  const evidence = new Map<string, ReturnType<typeof listOpenSchedulerExecutionAttempts>[number]>();
  const writer = getControlStoreWorkerClient();
  for (const attempt of listOpenSchedulerExecutionAttempts(coreDb)) {
    if (attempt.backendId !== 'nanohost' || attempt.phase !== 'closing') continue;
    const result = await writer.readNanoHostSnapshot(
      coreDb.dataRoot,
      'nanohost.core-maintenance-hold',
      [attempt.attemptId]
    );
    if (result.state === 'ready' && result.value) evidence.set(attempt.attemptId, result.value);
  }
  const workspaces = store.listWorkspaces();
  const attempts = listOpenSchedulerExecutionAttempts(coreDb);
  const heldAttemptIds = new Set(
    attempts.filter((a) => isDeepStrictEqual(a, evidence.get(a.attemptId))).map((a) => a.attemptId)
  );
  const heldTurnIds = new Set(
    attempts
      .filter((attempt) => heldAttemptIds.has(attempt.attemptId))
      .map((attempt) => attempt.turnId)
  );
  // Another active owner for that Turn must still block the update.
  for (const attempt of attempts)
    if (!heldAttemptIds.has(attempt.attemptId)) heldTurnIds.delete(attempt.turnId);
  const counts = {
    runningTurns: 0,
    pendingTurns: 0,
    queuedAdmissions: listQueuedSchedulerAdmissionEntries(coreDb).length,
    openAttempts: 0,
    closingAttempts: 0,
    inFlightCommands: inflightCommands.get(store)?.size ?? 0,
  };
  for (const workspace of workspaces)
    for (const thread of store.listThreads(workspace.id))
      for (const turn of store.listThreadTurns(workspace.id, thread.id)) {
        if (heldTurnIds.has(turn.id)) continue;
        if (turn.status === 'running') counts.runningTurns += 1;
        if (turn.status === 'pending') counts.pendingTurns += 1;
      }
  for (const attempt of attempts) {
    if (heldAttemptIds.has(attempt.attemptId)) continue;
    if (attempt.phase === 'open') counts.openAttempts += 1;
    if (attempt.phase === 'closing') counts.closingAttempts += 1;
  }
  return {
    observedAt: new Date(now()).toISOString(),
    workspaceCount: workspaces.length,
    counts,
    state: Object.values(counts).every((count) => count === 0) ? 'idle' : 'busy',
  };
}
