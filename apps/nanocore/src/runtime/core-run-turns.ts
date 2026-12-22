import { deriveEntityId } from '@openkit/protocol';
import { QUICK_CHAT_AGENT_ID } from '../quick-chat-agent.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';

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

/** The Item that holds the answer of a conversation Turn. */
export function conversationAnswerId(turnId: string): string {
  return deriveEntityId('it', ['assistant-answer', turnId]);
}

/** Whether the Personal Assistant has answered in a Thread before. */
export function hasAssistantAnswer(tx: StorageReadTx, threadId: string): boolean {
  return tx
    .all<{ readonly id: string }>(
      `SELECT id FROM control_turns WHERE thread_id = ? AND status = 'Completed'
         AND json_extract(record_json, '$.agentId') = ?`,
      threadId,
      QUICK_CHAT_AGENT_ID
    )
    .some(({ id }) =>
      // Answers of earlier releases have the second identity.
      [conversationAnswerId(id), deriveEntityId('it', ['chat-answer', id])].some(
        (answerId) =>
          tx.get(
            `SELECT 1 FROM control_product_entries WHERE id = ? AND kind = 'item'`,
            answerId
          ) !== undefined
      )
    );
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
