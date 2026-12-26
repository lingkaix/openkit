import { isSealedTurnTerminal } from '@openkit/protocol';
import { readTurnRow } from '../history/history-records.js';
import {
  type LostWorkerFile,
  type WorkspaceCopy,
  WorkspaceCopyFileError,
} from '../storage/workspace-copy.js';

/**
 * Says what a copy has of a file that Core kept of the work of a Worker.
 *
 * Once that work ended, nothing in OpenKit needs the file any more and nobody can write it again. So
 * the copy names a lost one, instead of holding back everything else. While the Turn can still go on,
 * a lost file refuses the copy.
 */
export function expectWorkerFile(
  copy: WorkspaceCopy,
  turnId: string,
  path: string,
  state: 'whole' | LostWorkerFile['state']
): void {
  if (state === 'whole') return;
  const turn = readTurnRow(copy.tx, copy.owner, turnId)?.turn;
  if (!turn || !isSealedTurnTerminal(turn.status))
    throw new WorkspaceCopyFileError(`${path} is ${state}.`);
  copy.lostWorkerFiles.push({ turnId, path, state });
}
