import { setTimeout as delay } from 'node:timers/promises';
import { isSettledForWaitersTurnStatus, type StopReason, type Turn } from '@openkit/protocol';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  readWorkspaceTaskSettlementForTurnOffMain,
  type WorkspaceTaskSettlementSnapshot,
} from '../storage/workspace-work-inputs-storage-ops.js';
import { getTurn, watchTurnEvents, workspaceHistory } from './work-history.js';

export type { WorkspaceTaskSettlementSnapshot };

const WORKER_TURN_AWAIT_TIMEOUT_MS = 30 * 60 * 1000;

/** Source of `dataRoot` accepted by off-Main worker Task wait helpers. */
export type WorkerTaskWaitRoot = string | { getDataRoot(): string | null | undefined };

function resolveWaitDataRoot(source: WorkerTaskWaitRoot): string {
  const root = typeof source === 'string' ? source : source.getDataRoot();
  if (!root) {
    throw new Error('Worker Task wait requires a valid dataRoot.');
  }
  return root;
}

/**
 * Waits for the original Task owner's durable terminal receipt (K5/K6) off-Main after admission.
 * Never substitutes Turn status when the original Task binding is absent.
 */
export async function waitForTerminalWorkerTask(
  store: WorkerTaskWaitRoot,
  workspaceId: string,
  turnId: string,
  readTaskForTurn?: (
    workspaceId: string,
    turnId: string
  ) => WorkspaceTaskSettlementSnapshot | null | Promise<WorkspaceTaskSettlementSnapshot | null>
): Promise<{ stopReason: StopReason; diagnosticsSummary: string | null }> {
  const reader =
    readTaskForTurn ??
    ((wsId: string, tId: string) =>
      readWorkspaceTaskSettlementForTurnOffMain(resolveWaitDataRoot(store), wsId, tId));
  const deadline = performance.now() + WORKER_TURN_AWAIT_TIMEOUT_MS;
  for (;;) {
    const task = await reader(workspaceId, turnId);
    if (!task) throw new Error('Admitted worker Turn has no original Task binding.');
    if (task.terminalReceiptKey === `task-terminal:${task.taskId}`) {
      if (task.state === 'Completed') return { stopReason: 'completed', diagnosticsSummary: null };
      if (task.state === 'Cancelled')
        return { stopReason: 'aborted', diagnosticsSummary: task.terminalReason };
      if (task.state === 'Failed')
        return {
          // K6 can also record unresolved cleanup after a length stop.
          // That receipt must still project as an error.
          stopReason:
            !task.cleanup_unresolved && task.terminalReason === 'length' ? 'length' : 'error',
          diagnosticsSummary: task.cleanup_unresolved
            ? 'Task cleanup remains unresolved.'
            : task.terminalReason,
        };
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('The original worker Task has not settled.');
    // A Task can settle on a Native ACK or restart without publishing another Turn event.
    await delay(Math.min(250, remaining), undefined, { ref: false });
  }
}

/**
 * Waits off-Main until a worker Turn reaches a settled-for-waiters stored state in History.
 */
export async function waitForWorkerTurnTerminalState(
  source: WorkerTaskWaitRoot,
  workspaceId: string,
  turnId: string
): Promise<Turn> {
  const dataRoot = resolveWaitDataRoot(source);
  const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const deadline = performance.now() + WORKER_TURN_AWAIT_TIMEOUT_MS;
  const watch = watchTurnEvents(dataRoot, turnId);
  try {
    for (;;) {
      const currentTurn = await getTurn(scope, turnId);
      if (isSettledForWaitersTurnStatus(currentTurn.status)) {
        return currentTurn;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new Error(`Worker turn did not finish within ${WORKER_TURN_AWAIT_TIMEOUT_MS}ms.`);
      }
      await Promise.race([
        watch.added(),
        delay(Math.min(250, remaining), undefined, { ref: false }),
      ]);
    }
  } finally {
    watch.end();
  }
}
