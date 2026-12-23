import type { Thread } from '@openkit/protocol';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { threadSegmentHead } from '../storage/thread-segmentation.js';
import {
  type ChangeThreadInput,
  type OpenThreadInput,
  threadCommandOperations,
} from './thread-command-operations.js';
import {
  type AppendThreadMessageInput,
  threadMessageOperations,
} from './thread-message-operations.js';
import { type HistoryScope, historyTarget, listThreads } from './work-history.js';

/** What every Thread command carries besides its History scope. */
type Command<T extends OpenThreadInput | ChangeThreadInput | AppendThreadMessageInput> = Omit<
  T,
  'owner' | 'caller' | 'contentRoot' | 'conversationId'
>;

const operations = threadCommandOperations.ops;

/** The first private conversation of one person, which every later segment continues. */
export function firstPrivateConversation(
  threads: readonly Thread[],
  userId: string
): Thread | undefined {
  return threads
    .filter(
      (thread) =>
        thread.entryPath === 'conversation' &&
        thread.visibility === 'private' &&
        thread.privateOwnerUserId === userId &&
        !thread.segment
    )
    .sort(
      (left, right) =>
        Date.parse(left.createdAt) - Date.parse(right.createdAt) || (left.id < right.id ? -1 : 1)
    )[0];
}

/**
 * Opens a shared Thread, or continues the private conversation that this person has here.
 *
 * A repeated request returns the same Thread. The private conversation keeps its name and status.
 */
export async function openThread(
  scope: HistoryScope,
  command: Command<OpenThreadInput>
): Promise<Thread> {
  const threads = command.visibility === 'private' ? await listThreads(scope) : [];
  const first = firstPrivateConversation(threads, command.userId);
  const { target, client, request, options } = await writer(scope);
  const { value } = await client.write(
    target,
    operations.open,
    { ...command, ...request, conversationId: first?.id ?? null },
    options
  );
  return first ? threadSegmentHead(threads, value) : value;
}

/** Changes the name or status of one Thread. Archiving also ends the requests that wait in it. */
export async function changeThread(
  scope: HistoryScope,
  command: 'update' | 'archive',
  input: Command<ChangeThreadInput>
): Promise<Thread> {
  const { target, client, request, options } = await writer(scope);
  const payload = { ...input, ...request };
  return (await client.write(target, operations[command], payload, options)).value;
}

/** Records what somebody did as a finished message of an idle Thread. Nothing starts to work on it. */
export async function appendThreadMessage(
  scope: HistoryScope,
  input: Command<AppendThreadMessageInput>
): Promise<{ threadId: string; turnId: string; itemId: string }> {
  const { target, client, request, options } = await writer(scope);
  const payload = { ...input, ...request };
  return (await client.write(target, threadMessageOperations.ops.append, payload, options)).value;
}

async function writer(scope: HistoryScope) {
  const { owner, caller, dataRoot, signal } = scope;
  if (owner.kind !== 'workspace') throw new Error('Thread commands need a Workspace.');
  return {
    target: (await historyTarget(scope, 'write')) as StorageDbTarget<'workspace'>,
    client: getCoreStorageClient(dataRoot),
    request: { owner, caller, contentRoot: contentMount(dataRoot, owner).root },
    options: { signal },
  };
}
