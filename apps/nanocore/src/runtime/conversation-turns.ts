import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  type ConversationPlace,
  conversationTurnOperations,
  type SubmitConversationInput,
} from './conversation-turn-operations.js';
import type { TurnMetadata } from './history-records.js';
import { historyTarget, type WorkspaceHistoryScope } from './work-history.js';

/** One message as its sender gives it; the History scope adds where it goes. */
export type ConversationMessage = Omit<
  SubmitConversationInput,
  'owner' | 'caller' | 'contentRoot' | 'workspaceRoot'
>;

/**
 * Accepts a message and starts its Turn. `replayed` tells that an earlier call of the same request
 * did this already, and that the Turn may have its answer.
 */
export async function submitConversationTurn(
  scope: WorkspaceHistoryScope,
  message: ConversationMessage
): Promise<{ readonly turn: TurnMetadata; readonly replayed: boolean }> {
  const { value, replayed } = await getCoreStorageClient(scope.dataRoot).write(
    ...(await submission(scope, message))
  );
  return { turn: value, replayed };
}

/** Tells whether this message was accepted before. The same request with other content is refused. */
export async function isConversationTurnSubmitted(
  scope: WorkspaceHistoryScope,
  message: ConversationMessage
): Promise<boolean> {
  const client = getCoreStorageClient(scope.dataRoot);
  return (await client.findReplay(...(await submission(scope, message)))) !== null;
}

async function submission(scope: WorkspaceHistoryScope, message: ConversationMessage) {
  const { owner, caller, dataRoot, signal } = scope;
  return [
    (await historyTarget(scope, 'write')) as StorageDbTarget<'workspace'>,
    conversationTurnOperations.ops.submit,
    {
      ...message,
      owner,
      caller,
      contentRoot: contentMount(dataRoot, owner).root,
      workspaceRoot: resolveDataRootPath(dataRoot, 'workspaces', owner.workspaceId),
    },
    { signal },
  ] as const;
}

/** Turns that Core runs itself and that have not ended. Only Core asks, when no run of this process has them. */
export async function listUnfinishedCoreTurns(
  scope: WorkspaceHistoryScope
): Promise<readonly TurnMetadata[]> {
  const { owner, caller, dataRoot, signal } = scope;
  return getCoreStorageClient(dataRoot).read(
    (await historyTarget(scope, 'read')) as StorageDbTarget<'workspace'>,
    conversationTurnOperations.ops.unfinished,
    { owner, caller },
    { signal }
  );
}

/** Reads what kind of conversation a visible Thread is. */
export async function readConversationPlace(
  scope: WorkspaceHistoryScope,
  threadId: string
): Promise<ConversationPlace> {
  const { owner, caller, dataRoot, signal } = scope;
  return getCoreStorageClient(dataRoot).read(
    (await historyTarget(scope, 'read')) as StorageDbTarget<'workspace'>,
    conversationTurnOperations.ops.place,
    { owner, caller, threadId },
    { signal }
  );
}
