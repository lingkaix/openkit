import type { Item, Thread } from '@openkit/protocol';
import {
  ContentBodySchema,
  type ContentOwner,
  contentMount,
  readInlineContentBody,
} from '../storage/content-body.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { readGoal } from '../storage/lifecycle-bindings-agents.js';
import { losesKnowledge, StoredWorkOwnerV1Schema } from '../storage/retained-work-metadata-v1.js';
import {
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { readTaskLink } from './goal-cards.js';
import { decodeStoredItem, readStoredItem } from './history-events.js';
import {
  type HistoryEntry,
  historyIntegrityError,
  type ItemPage,
  listThreadFamilyRows,
  listThreadRows,
  listTurnEvents,
  listTurnItems,
  listTurnRows,
  readActiveTurnRow,
  readItemEntry,
  readThreadRow,
  readTurnEventHead,
  readTurnRow,
  type ThreadRow,
  type TurnMetadata,
  type TurnRow,
} from './history-records.js';
import { mayReadThreadItem } from './reference-audience.js';

/** Whose History an operation addresses, and on whose authority it runs. */
export interface HistoryRequest {
  readonly owner: ContentOwner;
  readonly caller: StorageCaller;
}

/** Threads or Turns on one metadata page. */
const METADATA_PAGE_ROWS = 128;

function refuseInvalid(check: string): never {
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'History',
    check,
    stage: 'validate',
  });
}

/** Validates the owner and caller that every History operation carries. */
export function parseHistoryRequest(payload: unknown): HistoryRequest {
  const request = payload as { owner?: unknown; caller?: unknown } | null;
  const owner = StoredWorkOwnerV1Schema.safeParse(request?.owner);
  if (!owner.success) refuseInvalid('owner');
  return { owner: owner.data, caller: parseStorageCaller(request?.caller) };
}

function requireTexts(payload: unknown, field: string): readonly string[] {
  const values = (payload as Record<string, unknown> | null)?.[field];
  if (!Array.isArray(values)) requireText(null, field);
  return (values as unknown[]).map((value) => requireText({ [field]: value }, field));
}

function requireText(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : refuseInvalid(field);
}

function requirePosition(payload: unknown, field: string): number {
  const value = (payload as Record<string, unknown>)[field];
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : refuseInvalid(field);
}

/** Database that holds one owner's History. */
export function historyDbKey(owner: ContentOwner): string {
  return owner.kind === 'workspace' ? `workspace:${owner.workspaceId}` : 'core';
}

/** Admits a current member, a deployment administrator, or Core to one owner's History. */
export function authorizeHistoryCaller(
  ctx: StorageReadContext,
  request: HistoryRequest
): StorageAuthorityDecision<StorageCaller> {
  return request.owner.kind === 'workspace'
    ? authorizeWorkspaceCaller(ctx, request.owner.workspaceId, request.caller)
    : authorizeServerCaller(request.caller);
}

/** A record that the caller may not see is reported like one that does not exist. */
function readVisibleThread(
  tx: StorageReadTx,
  request: HistoryRequest,
  threadId: string
): Thread | null {
  const row = readThreadRow(tx, request.owner, threadId);
  return row && mayReadThreadRecord(row.thread, request.caller) ? row.thread : null;
}

function readVisibleTurn(
  tx: StorageReadTx,
  request: HistoryRequest,
  turnId: string
): TurnRow | null {
  const row = readTurnRow(tx, request.owner, turnId);
  return row && readVisibleThread(tx, request, row.turn.threadId) ? row : null;
}

const shared = {
  kind: 'read' as const,
  families: ['workspace', 'core'] as const,
  bindSubject: (request: HistoryRequest) => historyDbKey(request.owner),
  authorize: authorizeHistoryCaller,
};

/** One Turn with its first page of Items. */
export interface TurnRead {
  readonly turn: TurnMetadata;
  readonly captureCoverage: TurnRow['stored']['captureCoverage'] | null;
  /** The Turn that keeps the files of this one, or null when they lie beside this Turn. */
  readonly filesKeptBy: TurnRow['stored']['fileInputsTurn'] | null;
  /** The traces of what this Turn was given of Knowledge, or null when it names no list. */
  readonly knowledgeTraces: TurnRow['stored']['knowledgeTraces'] | null;
  /** Whether that list is missing although the Turn says that it has one. */
  readonly isKnowledgeLost: boolean;
  readonly page: ItemPage;
}

/**
 * Single Core decider for whether `caller` is waiting on a Turn (`#644` / N5):
 * true when `caller` started the Turn, is the responsible user of its Goal (or linked Task Goal),
 * or sent the latest user message in its Thread. Shared by both `attention.list` (`origin`) and
 * the Workspace Turn-outcome stream so failure notices follow one rule everywhere.
 */
export function isViewerWaitingOnTurnInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  triggerActor: { readonly kind: string; readonly id: string },
  caller: StorageCaller
): boolean {
  if (caller.kind !== 'user') return false;
  if (triggerActor.kind === 'user' && triggerActor.id === caller.userId) return true;
  const goalRow =
    tx.get<{ goalId: string }>(
      'SELECT goal_id AS goalId FROM goals WHERE thread_id = ?',
      threadId
    ) ??
    (() => {
      const link = readTaskLink(tx, threadId);
      return link ? { goalId: link.goalId } : null;
    })();
  if (goalRow) {
    const loaded = readGoal(tx, { workspaceId, goalId: goalRow.goalId });
    if (loaded?.goal.responsibleUserId === caller.userId) return true;
  }
  const owner = { kind: 'workspace' as const, workspaceId };
  const recentMessages = tx.all<{ readonly turnId: string; readonly content: string }>(
    `SELECT e.turn_id AS turnId, e.content_json AS content
     FROM control_product_entries e
     JOIN control_turns t ON t.id = e.turn_id
     WHERE e.kind = 'item' AND e.is_current = 1 AND t.thread_id = ?
       AND json_extract(e.identity_json, '$.type') = 'user-message'
     ORDER BY e.rowid DESC LIMIT 10`,
    threadId
  );
  for (const row of recentMessages) {
    try {
      const body = readInlineContentBody(owner, ContentBodySchema.parse(JSON.parse(row.content)));
      if (body) {
        const parsed = JSON.parse(body) as {
          type?: unknown;
          actor?: { kind?: unknown; id?: unknown };
        };
        if (parsed.type !== 'user-message') continue;
        if (parsed.actor?.kind === 'user') return parsed.actor.id === caller.userId;
        continue;
      }
      const msgTurn = readTurnRow(tx, owner, row.turnId);
      if (msgTurn?.turn.triggerActor.kind === 'user') {
        return msgTurn.turn.triggerActor.id === caller.userId;
      }
    } catch {
      // Ignore unparseable item metadata.
    }
  }
  return false;
}

/** Who started one Turn, and where its Thread stands now. */
export interface TurnStart extends Pick<TurnMetadata, 'triggerActor' | 'triggerSource'> {
  readonly turnId: string;
  readonly threadId: string;
  readonly startedAt: string | null;
  /** Whether the Turn waits for a person now. */
  readonly waiting: boolean;
  /** How many Turns the Thread admitted after this one. */
  readonly laterTurns: number;
  /** Whether the reading caller waits on this Turn (`isViewerWaitingOnTurnInTx`). */
  readonly viewerWaitsOn: boolean;
}

/** The stored facts that decide who may use one Thread. */
export interface ThreadAudience {
  readonly thread: Thread;
  /** Parent Threads, nearest first. */
  readonly ancestorThreadIds: readonly string[];
  /** Kind of the Workspace that holds the Thread, for example `personal`. */
  readonly workspaceKind: string;
}

/** Follows the parents of one Thread. A missing parent or a cycle is a damaged record. */
function readAncestorIds(tx: StorageReadTx, owner: ContentOwner, thread: Thread): string[] {
  const seen = new Set([thread.id]);
  const ancestors: string[] = [];
  for (let parent = thread.parentThreadId; parent; ) {
    const row = seen.has(parent) ? null : readThreadRow(tx, owner, parent);
    if (!row) throw historyIntegrityError('thread-parent');
    seen.add(parent);
    ancestors.push(parent);
    parent = row.thread.parentThreadId;
  }
  return ancestors;
}

function readAudiences(
  tx: StorageReadTx,
  owner: ContentOwner,
  rows: readonly ThreadRow[]
): ThreadAudience[] {
  if (owner.kind !== 'workspace') return [];
  const workspaceKind = tx.get<{ readonly kind: unknown }>(
    `SELECT json_extract(record_json, '$.kind') AS kind FROM control_workspaces WHERE id = ?`,
    owner.workspaceId
  )?.kind;
  if (typeof workspaceKind !== 'string') throw historyIntegrityError('workspace-kind');
  return rows.map(({ thread }) => ({
    thread,
    ancestorThreadIds: readAncestorIds(tx, owner, thread),
    workspaceKind,
  }));
}

/** One page of Threads or Turns. */
export interface MetadataPage<T, TNext> {
  readonly rows: readonly T[];
  readonly next: TNext | null;
}

/** History reads. Each one authorizes its caller and applies Thread visibility in its own transaction. */
export const historyReadOperations = defineOwnerStorageOperations('History', {
  threadGet: {
    ...shared,
    op: 'history.thread.get',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      threadId: requireText(payload, 'threadId'),
    }),
    validateOutput: (value: unknown) => value as Thread | null,
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & { readonly threadId: string }
    ): Thread | null => readVisibleThread(ctx.tx, input, input.threadId),
  },
  threadAudience: {
    ...shared,
    families: ['workspace'] as const,
    op: 'history.thread.audience',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      threadId: requireText(payload, 'threadId'),
    }),
    validateOutput: (value: unknown) => value as ThreadAudience | null,
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & { readonly threadId: string }
    ): ThreadAudience | null => {
      const row = readThreadRow(ctx.tx, input.owner, input.threadId);
      return row && (readAudiences(ctx.tx, input.owner, [row])[0] ?? null);
    },
  },
  /** The same facts of the named Threads and of every Thread below them. */
  threadFamilyAudiences: {
    ...shared,
    families: ['workspace'] as const,
    op: 'history.thread.family-audiences',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      threadIds: requireTexts(payload, 'threadIds'),
    }),
    validateOutput: (value: unknown) => value as readonly ThreadAudience[],
    handler: (
      ctx: StorageReadContext,
      { owner, threadIds }: HistoryRequest & { readonly threadIds: readonly string[] }
    ): readonly ThreadAudience[] =>
      readAudiences(ctx.tx, owner, listThreadFamilyRows(ctx.tx, owner, threadIds)),
  },
  threadList: {
    ...shared,
    op: 'history.thread.list',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      after: String((payload as { after?: unknown }).after ?? ''),
    }),
    validateOutput: (value: unknown) => value as MetadataPage<Thread, string>,
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & { readonly after: string }
    ): MetadataPage<Thread, string> => {
      const rows = listThreadRows(ctx.tx, input.owner, input.after, METADATA_PAGE_ROWS);
      return {
        rows: rows
          .map((row) => row.thread)
          .filter((thread) => mayReadThreadRecord(thread, input.caller)),
        next: rows.length === METADATA_PAGE_ROWS ? rows.at(-1)!.thread.id : null,
      };
    },
  },
  turnGet: {
    ...shared,
    op: 'history.turn.get',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      turnId: requireText(payload, 'turnId'),
      withItems: (payload as { withItems?: unknown }).withItems === true,
    }),
    validateOutput: (value: unknown) => value as TurnRead | null,
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & { readonly turnId: string; readonly withItems: boolean }
    ): TurnRead | null => {
      const row = readVisibleTurn(ctx.tx, input, input.turnId);
      if (!row) return null;
      return {
        turn: row.turn,
        captureCoverage: row.stored.captureCoverage ?? null,
        filesKeptBy: row.stored.fileInputsTurn ?? null,
        knowledgeTraces: row.stored.knowledgeTraces ?? null,
        isKnowledgeLost: losesKnowledge(row.stored),
        page: input.withItems
          ? listTurnItems(ctx.tx, input.owner, input.turnId, 0)
          : { items: [], next: null },
      };
    },
  },
  turnStarts: {
    ...shared,
    op: 'history.turn.starts',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      turnIds: requireTexts(payload, 'turnIds'),
    }),
    validateOutput: (value: unknown) => value as TurnStart[],
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & { readonly turnIds: readonly string[] }
    ): TurnStart[] =>
      [...new Set(input.turnIds)].flatMap((turnId) => {
        const row = readVisibleTurn(ctx.tx, input, turnId);
        if (!row) return [];
        const { threadId, triggerActor, triggerSource, startedAt } = row.turn;
        const laterTurns = ctx.tx.get<{ readonly count: number }>(
          'SELECT count(*) AS count FROM control_turns WHERE thread_id = ? AND admission_order > ?',
          threadId,
          row.admissionOrder
        )!.count;
        const waiting = row.state === 'Waiting';
        const viewerWaitsOn =
          input.owner.kind === 'workspace'
            ? isViewerWaitingOnTurnInTx(
                ctx.tx,
                input.owner.workspaceId,
                threadId,
                triggerActor,
                input.caller
              )
            : input.caller.kind === 'user' &&
              triggerActor.kind === 'user' &&
              triggerActor.id === input.caller.userId;
        return [
          {
            turnId,
            threadId,
            triggerActor,
            triggerSource,
            startedAt,
            waiting,
            laterTurns,
            viewerWaitsOn,
          },
        ];
      }),
  },
  activeTurn: {
    ...shared,
    op: 'history.turn.active',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      threadId: requireText(payload, 'threadId'),
    }),
    validateOutput: (value: unknown) => value as TurnMetadata | null,
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & { readonly threadId: string }
    ): TurnMetadata | null =>
      readVisibleThread(ctx.tx, input, input.threadId)
        ? (readActiveTurnRow(ctx.tx, input.owner, input.threadId)?.turn ?? null)
        : null,
  },
  turnList: {
    ...shared,
    op: 'history.turn.list',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      threadId: requireText(payload, 'threadId'),
      after: requirePosition(payload, 'after'),
    }),
    validateOutput: (value: unknown) => value as MetadataPage<TurnMetadata, number> | null,
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & { readonly threadId: string; readonly after: number }
    ): MetadataPage<TurnMetadata, number> | null => {
      if (!readVisibleThread(ctx.tx, input, input.threadId)) return null;
      const rows = listTurnRows(
        ctx.tx,
        input.owner,
        input.threadId,
        input.after,
        METADATA_PAGE_ROWS
      );
      return {
        rows: rows.map((row) => row.turn),
        next: rows.length === METADATA_PAGE_ROWS ? rows.at(-1)!.admissionOrder : null,
      };
    },
  },
  itemList: {
    ...shared,
    op: 'history.item.list',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      turnId: requireText(payload, 'turnId'),
      after: requirePosition(payload, 'after'),
    }),
    validateOutput: (value: unknown) => value as ItemPage | null,
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & { readonly turnId: string; readonly after: number }
    ): ItemPage | null =>
      readVisibleTurn(ctx.tx, input, input.turnId)
        ? listTurnItems(ctx.tx, input.owner, input.turnId, input.after)
        : null,
  },
  itemGet: {
    ...shared,
    op: 'history.item.get',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      itemId: requireText(payload, 'itemId'),
    }),
    validateOutput: (value: unknown) => value as HistoryEntry<Item> | null,
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & { readonly itemId: string }
    ): HistoryEntry<Item> | null => {
      const found = readItemEntry(ctx.tx, input.owner, input.itemId);
      return found && readVisibleTurn(ctx.tx, input, found.turnId) ? found.entry : null;
    },
  },
  itemMayRead: {
    ...shared,
    families: ['workspace'] as const,
    op: 'history.item.may-read',
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      itemId: requireText(payload, 'itemId'),
    }),
    validateOutput: (value: unknown) => value === true,
    handler: (
      { tx, dataRoot }: StorageReadContext,
      input: HistoryRequest & { readonly itemId: string }
    ): boolean => {
      const { owner, caller, itemId } = input;
      const row = readStoredItem(tx, itemId);
      if (!row || !readVisibleTurn(tx, input, row.turn_id)) return false;
      const contentRoot = dataRoot ? contentMount(dataRoot, owner).root : null;
      const reader = { tx, owner, contentRoot };
      return mayReadThreadItem(reader, caller, decodeStoredItem(reader, row));
    },
  },
  eventList: {
    ...shared,
    op: 'history.event.list',
    validateInput: (payload: unknown) => {
      const last = (payload as { last?: unknown }).last;
      return {
        ...parseHistoryRequest(payload),
        turnId: requireText(payload, 'turnId'),
        after: requirePosition(payload, 'after'),
        last: last === undefined || last === null ? null : requirePosition(payload, 'last'),
      };
    },
    validateOutput: (value: unknown) => value as ReturnType<typeof listTurnEvents> | null,
    handler: (
      ctx: StorageReadContext,
      input: HistoryRequest & {
        readonly turnId: string;
        readonly after: number;
        readonly last: number | null;
      }
    ): ReturnType<typeof listTurnEvents> | null => {
      if (!readVisibleTurn(ctx.tx, input, input.turnId)) return null;
      const after =
        input.last === null
          ? input.after
          : Math.max(input.after, readTurnEventHead(ctx.tx, input.turnId) - input.last);
      return listTurnEvents(ctx.tx, input.owner, input.turnId, after);
    },
  },
});
