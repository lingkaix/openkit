import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  type ConversationPlace,
  conversationTurnOperations,
  type SubmitConversationInput,
  type UnfinishedCoreTurns,
} from './conversation-turn-operations.js';
import {
  conversationWorkerTurnOperations,
  type GiveToWorkerInput,
} from './conversation-worker-turn-operations.js';
import type { TurnMetadata } from './history-records.js';
import type { WorkerTurnFacts } from './turn-command-operations.js';
import { requireTurnFiles } from './turn-files.js';
import { type HistoryScope, historyTarget, type WorkspaceHistoryScope } from './work-history.js';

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

/**
 * Tells whether this message was accepted before. The same request with other content is refused, and
 * so is a message whose files Core lost: a repeat never repairs them.
 */
export async function isConversationTurnSubmitted(
  scope: WorkspaceHistoryScope,
  message: ConversationMessage
): Promise<boolean> {
  const client = getCoreStorageClient(scope.dataRoot);
  const found = await client.findReplay(...(await submission(scope, message)));
  if (found) await requireTurnFiles(scope, found.value, message.fileInputs);
  return found !== null;
}

async function submission<T extends object>(scope: WorkspaceHistoryScope, message: T) {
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

/** One message to a Worker as its sender gives it; the History scope adds where it goes. */
export type WorkerMessage = Omit<
  GiveToWorkerInput,
  'owner' | 'caller' | 'contentRoot' | 'workspaceRoot' | 'facts'
>;

/** Stores the message of a person with the Worker Turn that it starts. Execution has to begin it next. */
export async function giveToWorker(
  scope: WorkspaceHistoryScope,
  message: WorkerMessage,
  facts: WorkerTurnFacts
): Promise<TurnMetadata> {
  const client = getCoreStorageClient(scope.dataRoot);
  return (await client.write(...(await workerSubmission(scope, message, facts)))).value;
}

/** The Turn that this message started before, or null. It refuses as `isConversationTurnSubmitted` does. */
export async function findWorkerMessage(
  scope: WorkspaceHistoryScope,
  message: WorkerMessage
): Promise<TurnMetadata | null> {
  const client = getCoreStorageClient(scope.dataRoot);
  const found = await client.findReplay(...(await workerSubmission(scope, message, null)));
  if (found) await requireTurnFiles(scope, found.value, message.fileInputs);
  return found && found.value;
}

async function workerSubmission(
  scope: WorkspaceHistoryScope,
  message: WorkerMessage,
  facts: WorkerTurnFacts | null
) {
  const [target, , request, options] = await submission(scope, message);
  return [
    target,
    conversationWorkerTurnOperations.ops.give,
    { ...request, facts },
    options,
  ] as const;
}

/** Turns that Core runs itself and that have not ended. Only Core asks, when no run of this process has them. */
export async function listUnfinishedCoreTurns(scope: HistoryScope): Promise<UnfinishedCoreTurns> {
  const { owner, caller, dataRoot, signal } = scope;
  return getCoreStorageClient(dataRoot).read(
    await historyTarget(scope, 'read'),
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
