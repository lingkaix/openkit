import { deriveEntityId } from '@openkit/protocol';
import { QUICK_CHAT_AGENT_ID } from '../conversation/quick-chat-agent.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { TurnRow } from './turn-record.js';

/*
 * Turns that this process runs itself, without a scheduler or a Worker.
 *
 * The proof is the Item that admitted the Turn: only that admission writes an Item with this
 * identity, before the Turn starts. The name of an Agent proves nothing, because people choose names.
 */

/** The Agent of a Goal that plans its work. */
export const GOAL_COORDINATOR_AGENT_ID = 'goal-coordinator';

/** The Agent that answers questions from the Knowledge of a Workspace and maintains it. */
export const KNOWLEDGE_MANAGER_AGENT_ID = 'knowledge-manager';

/** Names of the Agents that are Core itself and not the Assistant of a person. */
export const CORE_AGENT_NAMES: ReadonlyMap<string, string> = new Map([
  [GOAL_COORDINATOR_AGENT_ID, 'Coordinator'],
  [KNOWLEDGE_MANAGER_AGENT_ID, 'Knowledge Manager'],
]);

/** Error of a Turn that Core ran and that ended only because the server stopped. */
export const SERVER_STOPPED = 'server_stopped';

/** The Item that holds the message of a conversation Turn. */
export function conversationMessageId(turnId: string): string {
  return deriveEntityId('it', ['conversation-message', turnId]);
}

/** The Item that tells a conversation Thread where a direct Task handoff went. */
export function conversationHandoffItemId(turnId: string): string {
  return deriveEntityId('it', ['conversation-handoff', turnId]);
}

/** Whether a Turn recorded a direct Task handoff from a conversation Thread. */
export function isConversationHandoffTurn(tx: StorageReadTx, turnId: string): boolean {
  return hasItem(tx, conversationHandoffItemId(turnId));
}

/** The Item that tells why a Turn of the Goal Coordinator started. */
export function goalWakeItemId(turnId: string): string {
  return deriveEntityId('it', ['goal-wake', turnId]);
}

/** The Item that tells what the Knowledge Manager was asked for. */
export function knowledgeWorkItemId(turnId: string): string {
  return deriveEntityId('it', ['knowledge-work', turnId]);
}

/** The Item that tells why an autonomous administration Turn started. */
export function operationsWorkItemId(turnId: string): string {
  return deriveEntityId('it', ['operations-work', turnId]);
}

/** The Item that holds the answer of a Turn that Core runs. */
export function conversationAnswerId(turnId: string): string {
  return deriveEntityId('it', ['assistant-answer', turnId]);
}

/** Whether the Personal Assistant has answered in a Thread before. */
export function hasAssistantAnswer(tx: StorageReadTx, turns: readonly TurnRow[]): boolean {
  return turns.some(
    ({ state, turn }) =>
      state === 'Completed' &&
      turn.agentId === QUICK_CHAT_AGENT_ID &&
      hasItem(tx, conversationAnswerId(turn.id))
  );
}

/** Whether a Turn has no Agent of its Thread: Core answers a message, Knowledge request, or operations run. */
export function isAnsweredByCore(tx: StorageReadTx, turnId: string): boolean {
  return (
    hasItem(tx, conversationMessageId(turnId)) ||
    hasItem(tx, knowledgeWorkItemId(turnId)) ||
    hasItem(tx, operationsWorkItemId(turnId))
  );
}

/** Whether a Turn is the Coordinator of the Goal that owns the Thread. It holds the Goal's Agent. */
export function isCoordinatorTurn(tx: StorageReadTx, turnId: string): boolean {
  return hasItem(tx, goalWakeItemId(turnId));
}

function hasItem(tx: StorageReadTx, itemId: string): boolean {
  return (
    tx.get(`SELECT 1 FROM control_product_entries WHERE id = ? AND kind = 'item'`, itemId) !==
    undefined
  );
}
