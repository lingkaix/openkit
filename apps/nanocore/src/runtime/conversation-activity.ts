import type { Item, Thread } from '@openkit/protocol';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { readGoal } from '../storage/lifecycle-bindings-agents.js';
import { mayReadThreadRecord } from '../storage/storage-caller.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  historyIntegrityError,
  listThreadRows,
  readItemEntry,
  readThreadRow,
} from './history-records.js';
import { isReadableMessage } from './thread-read-receipts.js';
import { historyTarget, type WorkspaceHistoryScope } from './work-history.js';

/** What a list of conversations tells about one of them, read from its Turns, Items and Goal. */
export interface ConversationActivity {
  readonly thread: Thread;
  readonly working: boolean;
  /** The Goal of the Thread, when it is what the Thread was about last. */
  readonly goal: boolean;
  /** Agent of the latest Turn, or null when no Turn has run. */
  readonly latestAgentId: string | null;
  readonly lastActivityAt: string;
  /** Threads whose waiting decisions belong to this one: itself, and the Tasks of its Goal. */
  readonly decisionThreadIds: readonly string[];
}

interface ActivityPage {
  readonly rows: readonly ConversationActivity[];
  readonly next: string | null;
}

/** The messages of a Thread that its reader did not write, or null when there are too many to count. */
interface ConversationMessages {
  readonly threadId: string;
  readonly messageIds: readonly string[] | null;
}

const PAGE_THREADS = 64;
/** More messages than this in one Thread are not counted. */
const COUNTED_MESSAGES = 64;
/** Threads whose messages one read counts. */
const COUNTED_THREADS = 16;

const shared = {
  families: ['workspace'] as const,
  bindSubject: (request: HistoryRequest) => historyDbKey(request.owner),
  authorize: authorizeHistoryCaller,
};

function workspaceIdOf({ owner }: HistoryRequest): string {
  if (owner.kind === 'workspace') return owner.workspaceId;
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'History',
    check: 'conversation-owner',
    stage: 'validate',
  });
}

function parse<T extends object>(payload: unknown, read: (value: Partial<T>) => T | null) {
  const request = parseHistoryRequest(payload);
  workspaceIdOf(request);
  const fields = read(payload as Partial<T>);
  if (fields) return { ...request, ...fields };
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'History',
    check: 'conversation-page',
    stage: 'validate',
  });
}

function readActivity(
  tx: StorageReadTx,
  request: HistoryRequest,
  thread: Thread
): ConversationActivity {
  // Every endpoint has an index of its own; no history is read.
  const facts = tx.get<{
    readonly working: number;
    readonly agentId: string | null;
    readonly startedAt: string | null;
    readonly times: string;
  }>(
    `WITH latest AS (
       SELECT record_json AS record FROM control_turns WHERE thread_id = :thread
       ORDER BY coalesce(json_extract(record_json, '$.startedAt'), '') DESC, thread_read_order DESC
       LIMIT 1
     )
     SELECT
       EXISTS (SELECT 1 FROM control_turns WHERE thread_id = :thread
         AND status IN ('Queued', 'Running', 'Waiting', 'Cancelling')) AS working,
       (SELECT json_extract(record, '$.agentId') FROM latest) AS agentId,
       (SELECT json_extract(record, '$.startedAt') FROM latest) AS startedAt,
       json_array(
         (SELECT max(json_extract(record_json, '$.startedAt')) FROM control_turns
          WHERE thread_id = :thread),
         (SELECT max(json_extract(record_json, '$.completedAt')) FROM control_turns
          WHERE thread_id = :thread),
         (SELECT max(json_extract(read_metadata_json, '$.createdAt')) FROM control_product_entries
          WHERE kind = 'item' AND is_current = 1
            AND json_extract(identity_json, '$.threadId') = :thread),
         (SELECT max(json_extract(read_metadata_json, '$.completedAt')) FROM control_product_entries
          WHERE kind = 'item' AND is_current = 1
            AND json_extract(identity_json, '$.threadId') = :thread)
       ) AS times`.replaceAll(':thread', '?'),
    ...Array.from({ length: 6 }, () => thread.id)
  )!;
  const goalId = tx.get<{ id: string }>(
    'SELECT goal_id AS id FROM goals WHERE thread_id = ?',
    thread.id
  )?.id;
  const goal = goalId
    ? (readGoal(tx, { workspaceId: workspaceIdOf(request), goalId })?.goal ?? null)
    : null;
  const open = goal !== null && goal.disposition === null;
  const times = [...(JSON.parse(facts.times) as (string | null)[]), goal?.updatedAt ?? null];
  return {
    thread,
    working: facts.working === 1 || open,
    goal: goal !== null && (open || goal.updatedAt >= (facts.startedAt ?? '')),
    latestAgentId: facts.agentId,
    lastActivityAt:
      times
        .filter((time) => time !== null)
        .sort()
        .at(-1) ?? thread.createdAt,
    decisionThreadIds: [
      thread.id,
      ...(goalId
        ? tx
            .all<{ id: string }>(
              'SELECT thread_id AS id FROM goal_card_tasks WHERE goal_id = ?',
              goalId
            )
            .map(({ id }) => id)
        : []),
    ],
  };
}

function readMessages(
  tx: StorageReadTx,
  { owner, caller }: HistoryRequest,
  threadId: string
): ConversationMessages {
  const reader = caller.kind === 'user' ? caller.userId : '';
  const found = tx.all<{
    readonly id: string;
    readonly identity: string;
    readonly status: Item['status'];
  }>(
    `SELECT id, identity_json AS identity, json_extract(read_metadata_json, '$.status') AS status
     FROM control_product_entries INDEXED BY control_items_thread_read_idx
     WHERE kind = 'item' AND is_current = 1 AND json_extract(identity_json, '$.threadId') = ?
       AND json_extract(identity_json, '$.type') IN ('assistant-message', 'user-message')
     LIMIT ?`,
    threadId,
    COUNTED_MESSAGES + 1
  );
  if (found.length > COUNTED_MESSAGES) return { threadId, messageIds: null };
  const readable = ({ id, identity, status }: (typeof found)[number]): boolean => {
    const entry = readItemEntry(tx, owner, id)?.entry;
    if (!entry) throw historyIntegrityError('message-entry');
    // Only a long body is in a file, so its text is known not to be empty.
    const item =
      'file' in entry ? ({ ...JSON.parse(identity), status, text: '…' } as Item) : entry.value;
    return isReadableMessage(item, reader);
  };
  return { threadId, messageIds: found.filter(readable).map(({ id }) => id) };
}

export const conversationActivityOperations = defineOwnerStorageOperations('History', {
  activity: {
    ...shared,
    kind: 'read',
    op: 'history.conversation.activity',
    validateInput: (payload: unknown) =>
      parse<{ after: string }>(payload, ({ after }) =>
        typeof after === 'string' ? { after } : null
      ),
    validateOutput: (value: unknown) => value as ActivityPage,
    handler: (
      { tx }: StorageReadContext,
      input: HistoryRequest & { readonly after: string }
    ): ActivityPage => {
      const threads = listThreadRows(tx, input.owner, input.after, PAGE_THREADS);
      return {
        rows: threads
          .filter(({ thread }) => thread.status === 'active')
          .filter(({ thread }) => mayReadThreadRecord(thread, input.caller))
          .map(({ thread }) => readActivity(tx, input, thread)),
        next: threads.length === PAGE_THREADS ? threads.at(-1)!.thread.id : null,
      };
    },
  },
  messages: {
    ...shared,
    kind: 'read',
    op: 'history.conversation.messages',
    validateInput: (payload: unknown) =>
      parse<{ threadIds: readonly string[] }>(payload, ({ threadIds }) =>
        Array.isArray(threadIds) &&
        threadIds.length <= COUNTED_THREADS &&
        threadIds.every((id) => typeof id === 'string')
          ? { threadIds }
          : null
      ),
    validateOutput: (value: unknown) => value as readonly ConversationMessages[],
    handler: (
      { tx }: StorageReadContext,
      input: HistoryRequest & { readonly threadIds: readonly string[] }
    ): readonly ConversationMessages[] =>
      input.threadIds
        .filter((threadId) => {
          const thread = readThreadRow(tx, input.owner, threadId)?.thread;
          return thread?.status === 'active' && mayReadThreadRecord(thread, input.caller);
        })
        .map((threadId) => readMessages(tx, input, threadId)),
  },
});

/** Reads the activity of every active Thread that the caller may see. */
export async function listConversationActivity(
  scope: WorkspaceHistoryScope
): Promise<ConversationActivity[]> {
  const { client, target, request, options } = await reader(scope);
  const rows: ConversationActivity[] = [];
  for (let after: string | null = ''; after !== null; ) {
    const page: ActivityPage = await client.read(
      target,
      conversationActivityOperations.ops.activity,
      { ...request, after },
      options
    );
    rows.push(...page.rows);
    after = page.next;
  }
  return rows;
}

/**
 * Lists the messages of other authors in each named Thread. A Thread that the caller may no longer
 * see is missing from the answer.
 */
export async function listConversationMessages(
  scope: WorkspaceHistoryScope,
  threadIds: readonly string[]
): Promise<ReadonlyMap<string, readonly string[] | null>> {
  const { client, target, request, options } = await reader(scope);
  const found = new Map<string, readonly string[] | null>();
  for (let start = 0; start < threadIds.length; start += COUNTED_THREADS) {
    const part = threadIds.slice(start, start + COUNTED_THREADS);
    const input = { ...request, threadIds: part };
    for (const { threadId, messageIds } of await client.read(
      target,
      conversationActivityOperations.ops.messages,
      input,
      options
    ))
      found.set(threadId, messageIds);
  }
  return found;
}

async function reader(scope: WorkspaceHistoryScope) {
  const { owner, caller, dataRoot, signal } = scope;
  return {
    client: getCoreStorageClient(dataRoot),
    target: (await historyTarget(scope, 'read')) as StorageDbTarget<'workspace'>,
    request: { owner, caller },
    options: { signal },
  };
}
