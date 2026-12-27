import { compareCodeUnits, type Thread } from '@openkit/protocol';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { readGoalOfThread } from '../storage/lifecycle-bindings-agents.js';
import { mayReadThreadRecord } from '../storage/storage-caller.js';
import { isConversationHandoffTurn } from './core-run-turns.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  historyIntegrityError,
  listThreadRows,
  listThreadTurnRows,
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
  /** Agent of the unfinished Turn, or else of the latest non-handoff Turn. Null when none names an Agent. */
  readonly agentId: string | null;
  /** True when the Thread has no Agent Turn and its recorded Turn is a direct conversation handoff. */
  readonly handoff: boolean;
  readonly lastActivityAt: string;
  /** Threads whose waiting decisions belong to this one: itself, and the Tasks of its Goal. */
  readonly decisionThreadIds: readonly string[];
  /** Whether the Goal of the Thread is open, so that a Review of its results decides about it. */
  readonly goalOpen: boolean;
}

interface ActivityPage {
  readonly rows: readonly ConversationActivity[];
  readonly next: string | null;
}

/** The messages of one Thread that its reader did not write. */
export interface CountedMessages {
  readonly messageIds: readonly string[];
  /** Stored size of every message that was looked at. It counts against UNREAD_PROOF_BYTES. */
  readonly bytes: number;
}

/** `counted` is null when the messages are more than one unread count may look at. */
interface ConversationMessages {
  readonly threadId: string;
  readonly counted: CountedMessages | null;
}

/** Stored bytes of messages and read receipts that the unread count of one Thread may look at. */
export const UNREAD_PROOF_BYTES = 65_536;

const UNFINISHED = new Set(['Queued', 'Running', 'Waiting', 'Cancelling']);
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
  // The History owner reads every Turn. SQLite json_extract would fail before that owner.
  const turns = listThreadTurnRows(tx, request.owner, thread.id);
  const sortedTurns = [...turns].sort((left, right) => {
    const unfinished = Number(UNFINISHED.has(right.state)) - Number(UNFINISHED.has(left.state));
    if (unfinished !== 0) return unfinished;
    const started = compareCodeUnits(right.turn.startedAt ?? '', left.turn.startedAt ?? '');
    if (started !== 0) return started;
    return right.threadReadOrder - left.threadReadOrder;
  });
  const selected = sortedTurns[0];
  const agentTurn =
    sortedTurns.find(
      (row) => row.turn.agentId !== null || !isConversationHandoffTurn(tx, row.turn.id)
    ) ?? null;
  const handoff =
    agentTurn === null && selected !== undefined && isConversationHandoffTurn(tx, selected.turn.id);
  const itemTimes = tx.get<{
    readonly createdAt: string | null;
    readonly completedAt: string | null;
  }>(
    `SELECT
       max(json_extract(read_metadata_json, '$.createdAt')) AS createdAt,
       max(json_extract(read_metadata_json, '$.completedAt')) AS completedAt
     FROM control_product_entries
     WHERE kind = 'item' AND is_current = 1
       AND json_extract(identity_json, '$.threadId') = ?`,
    thread.id
  );
  const facts = {
    working: selected !== undefined && UNFINISHED.has(selected.state) ? 1 : 0,
    agentId: agentTurn?.turn.agentId ?? null,
    handoff,
    turnAt: selected?.turn.startedAt ?? selected?.turn.completedAt ?? null,
    times: JSON.stringify([
      turns
        .map(({ turn }) => turn.startedAt)
        .filter((time) => time !== undefined)
        .sort()
        .at(-1) ?? null,
      turns
        .map(({ turn }) => turn.completedAt)
        .filter((time) => time !== undefined)
        .sort()
        .at(-1) ?? null,
      itemTimes?.createdAt ?? null,
      itemTimes?.completedAt ?? null,
    ]),
  };
  const work = readGoalOfThread(tx, {
    workspaceId: workspaceIdOf(request),
    threadId: thread.id,
  });
  const goal = work?.goal ?? null;
  const open = goal !== null && goal.disposition === null;
  // A Turn that waits in the queue has no time yet. It is newer than a Goal that has ended.
  const turnIsNewer =
    facts.turnAt === null ? facts.working === 1 : (goal?.updatedAt ?? '') < facts.turnAt;
  const times = [...(JSON.parse(facts.times) as (string | null)[]), goal?.updatedAt ?? null];
  return {
    thread,
    working: facts.working === 1 || open,
    goal: goal !== null && (open || !turnIsNewer),
    agentId: facts.agentId,
    handoff: facts.handoff,
    lastActivityAt:
      times
        .filter((time) => time !== null)
        .sort()
        .at(-1) ?? thread.createdAt,
    decisionThreadIds: [thread.id, ...(work?.taskThreadIds ?? [])],
    goalOpen: open,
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
    readonly bytes: number;
  }>(
    `SELECT id, octet_length(content_json) AS bytes
     FROM control_product_entries INDEXED BY control_items_thread_read_idx
     WHERE kind = 'item' AND is_current = 1 AND json_extract(identity_json, '$.threadId') = ?
       AND json_extract(identity_json, '$.type') IN ('assistant-message', 'user-message')
     LIMIT ?`,
    threadId,
    COUNTED_MESSAGES + 1
  );
  const bytes = found.reduce((sum, row) => sum + row.bytes, 0);
  // The sizes decide before any body is read.
  if (found.length > COUNTED_MESSAGES || bytes > UNREAD_PROOF_BYTES)
    return { threadId, counted: null };
  const messageIds: string[] = [];
  for (const { id } of found) {
    const entry = readItemEntry(tx, owner, id)?.entry;
    if (!entry) throw historyIntegrityError('message-entry');
    // A body is in a file because it alone is larger than one count may look at.
    if ('file' in entry) return { threadId, counted: null };
    if (isReadableMessage(entry.value, reader)) messageIds.push(id);
  }
  return { threadId, counted: { messageIds, bytes } };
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
): Promise<ReadonlyMap<string, CountedMessages | null>> {
  const { client, target, request, options } = await reader(scope);
  const found = new Map<string, CountedMessages | null>();
  for (let start = 0; start < threadIds.length; start += COUNTED_THREADS) {
    const part = threadIds.slice(start, start + COUNTED_THREADS);
    const input = { ...request, threadIds: part };
    for (const { threadId, counted } of await client.read(
      target,
      conversationActivityOperations.ops.messages,
      input,
      options
    ))
      found.set(threadId, counted);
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
