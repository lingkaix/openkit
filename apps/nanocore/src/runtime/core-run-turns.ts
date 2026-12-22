import { deriveEntityId } from '@openkit/protocol';
import type { ContentOwner } from '../storage/content-body.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { listUnfinishedTurnRows, type TurnRow } from './history-records.js';

/*
 * Turns that this process runs itself, without a scheduler, a Worker or an Agent of the Thread.
 *
 * The proof is the message that admitted the Turn: only that admission writes an Item with this
 * identity, before the Turn starts. The name of an Agent proves nothing, because people choose names.
 */

/** The Item that holds the message of a conversation Turn. */
export function conversationMessageId(turnId: string): string {
  return deriveEntityId('it', ['conversation-message', turnId]);
}

/** Whether Core itself runs a Turn. */
export function isCoreRunTurn(tx: StorageReadTx, turnId: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM control_product_entries WHERE id = ? AND kind = 'item'`,
      conversationMessageId(turnId)
    ) !== undefined
  );
}

/** Turns that Core runs and that have not ended. */
export function listUnfinishedConversationTurns(tx: StorageReadTx, owner: ContentOwner): TurnRow[] {
  return listUnfinishedTurnRows(tx, owner).filter((row) => isCoreRunTurn(tx, row.turn.id));
}
