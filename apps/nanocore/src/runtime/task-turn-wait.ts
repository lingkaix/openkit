import { setTimeout as delay } from 'node:timers/promises';
import { isSettledForWaitersTurnStatus, type StopReason } from '@openkit/protocol';
import type { FsStore } from '../lib/store.js';
import { readWorkspaceTaskForTurn } from '../storage/workspace-task-native.js';

type TurnReadModel = ReturnType<FsStore['getTurnById']>;

const WORKER_TURN_AWAIT_TIMEOUT_MS = 30 * 60 * 1000;

/** Waits for the original Task owner after admission. Turn events cannot settle this wait. */
export async function waitForTerminalWorkerTask(
  store: Pick<FsStore, 'getDataRoot'>,
  workspaceId: string,
  turnId: string,
  readTaskForTurn = readWorkspaceTaskForTurn.bind(null, store.getDataRoot())
): Promise<{ stopReason: StopReason; diagnosticsSummary: string | null }> {
  const deadline = performance.now() + WORKER_TURN_AWAIT_TIMEOUT_MS;
  for (;;) {
    const task = readTaskForTurn(workspaceId, turnId);
    if (!task) throw new Error('Admitted worker Turn has no original Task binding.');
    if (task.terminalReceiptKey === `task-terminal:${task.taskId}`) {
      if (task.state === 'Completed') return { stopReason: 'completed', diagnosticsSummary: null };
      if (task.state === 'Cancelled')
        return { stopReason: 'aborted', diagnosticsSummary: task.terminalReason };
      // A bounded worker Turn completed even when the Task did not reach its objective.
      if (
        task.state === 'Failed' &&
        task.target_terminal === 'Failed' &&
        !task.cleanup_unresolved &&
        (task.terminalReason === 'length' || task.terminalReason === 'budget_exhausted')
      )
        return { stopReason: task.terminalReason, diagnosticsSummary: null };
      if (task.state === 'Failed')
        return {
          stopReason: 'error',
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
 * Waits until a worker turn reaches a settled-for-waiters stored state.
 *
 * @param store Durable turn store.
 * @param turnId Worker turn id to observe.
 * @returns Turn read model in a settled-for-waiters status.
 * @throws Error when the worker turn does not finish within the bounded wait window.
 */
export async function waitForWorkerTurnTerminalState(
  store: FsStore,
  turnId: string
): Promise<TurnReadModel> {
  const initialTurn = store.getTurnById(turnId);

  if (isSettledForWaitersTurnStatus(initialTurn.status)) {
    return initialTurn;
  }

  return new Promise<TurnReadModel>((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const timeout = setTimeout(() => {
      if (settled) {
        return;
      }

      settled = true;
      unsubscribe?.();
      reject(new Error(`Worker turn did not finish within ${WORKER_TURN_AWAIT_TIMEOUT_MS}ms.`));
    }, WORKER_TURN_AWAIT_TIMEOUT_MS);

    unsubscribe = store.addTurnListener(turnId, (event) => {
      if (event.event !== 'turn.completed' && event.event !== 'turn.updated') {
        return;
      }

      const turn = store.getTurnById(turnId);

      if (!isSettledForWaitersTurnStatus(turn.status) || settled) {
        return;
      }

      settled = true;
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(turn);
    });

    const currentTurn = store.getTurnById(turnId);

    if (isSettledForWaitersTurnStatus(currentTurn.status) && !settled) {
      settled = true;
      clearTimeout(timeout);
      unsubscribe();
      resolve(currentTurn);
    }
  });
}
