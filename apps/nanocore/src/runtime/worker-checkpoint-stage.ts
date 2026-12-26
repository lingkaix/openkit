import type { StopReason } from '@openkit/protocol';
import type { TurnRow } from '../history/history-records.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { WorkerTurnStage } from './worker-stage.js';

function isEndedTurnState(state: TurnRow['state']): boolean {
  return state === 'Completed' || state === 'Failed' || state === 'Cancelled';
}

/**
 * Derives checkpoint stage and stopReason from the authoritative stored Turn and bound session.
 *
 * A Worker checkpoint has no independent lifecycle state: ended Turns derive their terminal stage
 * and stopReason directly from `control_turns`, live Turns with a bound session derive
 * `running_worker`, and unbound live Turns derive `preparing`.
 */
export function deriveWorkerCheckpointStage(
  row: { readonly worker_session_id: string | null },
  turnRow: Pick<TurnRow, 'state' | 'stored'>
): { readonly stage: WorkerTurnStage; readonly stopReason: StopReason | null } {
  if (isEndedTurnState(turnRow.state)) {
    if (turnRow.state === 'Completed') {
      const reason = turnRow.stored.terminalReason;
      if (reason === undefined || reason === 'completed') {
        return { stage: 'completed', stopReason: 'completed' };
      }
      if (reason === 'length' || reason === 'budget_exhausted') {
        return { stage: 'completed', stopReason: reason };
      }
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Execution',
        check: 'checkpoint-turn-terminal-reason',
        stage: 'read',
      });
    }
    if (turnRow.state === 'Failed') {
      return { stage: 'failed', stopReason: 'error' };
    }
    return { stage: 'aborted', stopReason: 'aborted' };
  }
  if (row.worker_session_id !== null && row.worker_session_id.length > 0) {
    return { stage: 'running_worker', stopReason: null };
  }
  return { stage: 'preparing', stopReason: null };
}
