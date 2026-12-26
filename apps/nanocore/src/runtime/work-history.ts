import { type Item, isSealedTurnTerminal, type Thread, type Turn } from '@openkit/protocol';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { CONTENT_BODY_LIMITS, type ContentOwner, contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { readImmutableContentBytesAsync } from '../storage/immutable-content-read.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { threadSegmentHead } from '../storage/thread-segmentation.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  historyReadOperations,
  type PrivateConversationChain,
  type ThreadAudience,
  type TurnRead,
  type TurnStart,
} from './history-operations.js';
import {
  decodeEventBody,
  decodeItemBody,
  type FileBackedEntry,
  type HistoryEntry,
  type RetainedTurnEvent,
  type TurnMetadata,
} from './history-records.js';

/**
 * One owner's History as one caller sees it.
 *
 * The caller is always explicit: pass `CORE_CALLER` only for work that Core does for itself. Private
 * Threads of another person read as missing. Every function reads off the main thread.
 */
export interface HistoryScope {
  readonly dataRoot: string;
  readonly owner: ContentOwner;
  readonly caller: StorageCaller;
  readonly signal?: AbortSignal | undefined;
}

/** The History of one Workspace. */
export type WorkspaceHistoryScope = HistoryScope & {
  readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
};

/** Scope of one Workspace's History. */
export function workspaceHistory(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller
): WorkspaceHistoryScope {
  return { dataRoot, owner: { kind: 'workspace', workspaceId }, caller };
}

/** Scope of the server's own History (private administration Threads of the deployment). */
export function serverHistory(dataRoot: string, caller: StorageCaller): HistoryScope {
  return { dataRoot, owner: { kind: 'server' }, caller };
}

/** Resolves the database of one History scope. Resolve once per operation. */
export function historyTarget(
  scope: HistoryScope,
  access: 'read' | 'write'
): Promise<StorageDbTarget<'workspace' | 'core'>> {
  return scope.owner.kind === 'workspace'
    ? workspaceTarget(scope.dataRoot, scope.owner.workspaceId, { access, signal: scope.signal })
    : Promise.resolve(coreTarget(scope.dataRoot));
}

const operations = historyReadOperations.ops;

/** Connects one caller to the database of an owner's History, for reads. */
export async function connectHistory(scope: HistoryScope) {
  const target = await historyTarget(scope, 'read');
  const client = getCoreStorageClient(scope.dataRoot);
  const request = { owner: scope.owner, caller: scope.caller };
  return { target, client, request, options: { signal: scope.signal } };
}

/** Reads one Thread. Throws `StoreRecordNotFoundError` when it is missing or not visible. */
export async function getThread(scope: HistoryScope, threadId: string): Promise<Thread> {
  const { client, target, request, options } = await connectHistory(scope);
  const thread = await client.read(target, operations.threadGet, { ...request, threadId }, options);
  if (!thread) throw new StoreRecordNotFoundError(`Thread not found: ${threadId}`);
  return thread;
}

/** Reads the facts that decide who may use one Thread, or null when it does not exist. */
export async function getThreadAudience(
  scope: HistoryScope,
  threadId: string
): Promise<ThreadAudience | null> {
  const { client, target, request, options } = await connectHistory(scope);
  return client.read(target, operations.threadAudience, { ...request, threadId }, options);
}

/** Reads the same facts of the named Threads and of every Thread below them. */
export async function listThreadFamilyAudiences(
  scope: HistoryScope,
  threadIds: readonly string[]
): Promise<readonly ThreadAudience[]> {
  const { client, target, request, options } = await connectHistory(scope);
  const input = { ...request, threadIds };
  return client.read(target, operations.threadFamilyAudiences, input, options);
}

/** Reads one person's private Assistant conversation and its segment chain without scanning the Workspace. */
export async function findPrivateConversation(
  scope: WorkspaceHistoryScope,
  userId: string
): Promise<PrivateConversationChain | null> {
  const { client, target, request, options } = await connectHistory(scope);
  return client.read(target, operations.threadPrivateConversation, { ...request, userId }, options);
}

/** Reads the current head segment of one person's private Assistant conversation, if visible. */
export async function findPrivateConversationHead(
  scope: WorkspaceHistoryScope,
  userId: string
): Promise<Thread | undefined> {
  const found = await findPrivateConversation(scope, userId);
  return found ? threadSegmentHead(found.segments, found.initial) : undefined;
}

/** Lists the Threads that the caller may see. */
export async function listThreads(scope: HistoryScope): Promise<Thread[]> {
  const { client, target, request, options } = await connectHistory(scope);
  const threads: Thread[] = [];
  let after: string | null = '';
  while (after !== null) {
    const page: { rows: readonly Thread[]; next: string | null } = await client.read(
      target,
      operations.threadList,
      { ...request, after },
      options
    );
    threads.push(...page.rows);
    after = page.next;
  }
  return threads;
}

/** Reads one Turn with all of its Items. */
export async function getTurn(scope: HistoryScope, turnId: string): Promise<Turn> {
  const read = await readTurn(scope, turnId, true);
  return { ...read.turn, items: await collectItems(scope, turnId, read.page) } as Turn;
}

/** Reads one Turn without its Items. */
export async function getTurnMetadata(scope: HistoryScope, turnId: string): Promise<TurnMetadata> {
  return (await readTurn(scope, turnId, false)).turn;
}

/** Reads who started each Turn. A Turn that is missing or that the caller may not see is left out. */
export async function readTurnStarts(
  scope: HistoryScope,
  turnIds: readonly string[],
  readOptions?: { readonly includeViewerWaitsOn?: boolean | undefined }
): Promise<ReadonlyMap<string, TurnStart>> {
  if (turnIds.length === 0) return new Map();
  const { target, client, request, options } = await connectHistory(scope);
  const starts = await client.read(
    target,
    operations.turnStarts,
    {
      ...request,
      turnIds,
      includeViewerWaitsOn: readOptions?.includeViewerWaitsOn === true,
    },
    options
  );
  return new Map(starts.map((start) => [start.turnId, start]));
}

/** Reads the declared capture coverage of one Turn, or null when none was recorded. */
export async function getTurnCaptureCoverage(
  scope: HistoryScope,
  turnId: string
): Promise<TurnRead['captureCoverage']> {
  return (await readTurn(scope, turnId, false)).captureCoverage;
}

/** Reads which Turn keeps the files that one Turn names, or null when they lie beside that Turn. */
export async function getTurnFilesKeeper(
  scope: HistoryScope,
  turnId: string
): Promise<TurnRead['filesKeptBy']> {
  return (await readTurn(scope, turnId, false)).filesKeptBy;
}

/**
 * Reads whether one Turn ended, and which traces hold what it was given of Knowledge. A Turn from
 * before the list has null, and so has one that lost it. Neither says that it was given nothing.
 */
export async function getTurnKnowledge(
  scope: HistoryScope,
  turnId: string
): Promise<{
  readonly isEnded: boolean;
  readonly isLost: boolean;
  readonly traces: TurnRead['knowledgeTraces'];
}> {
  const { isKnowledgeLost, knowledgeTraces, turn } = await readTurn(scope, turnId, false);
  const isEnded = isSealedTurnTerminal(turn.status);
  return { isEnded, isLost: isKnowledgeLost, traces: knowledgeTraces };
}

/** Reads Core-internal Knowledge maintenance frontier and waiting-tell state on one Turn. */
export async function getTurnKnowledgeMaintenance(
  scope: HistoryScope,
  turnId: string
): Promise<TurnRead['knowledgeMaintenance']> {
  return (await readTurn(scope, turnId, false)).knowledgeMaintenance;
}

async function readTurn(
  scope: HistoryScope,
  turnId: string,
  withItems: boolean
): Promise<TurnRead> {
  const { client, target, request, options } = await connectHistory(scope);
  const read = await client.read(
    target,
    operations.turnGet,
    { ...request, turnId, withItems },
    options
  );
  if (!read) throw new StoreRecordNotFoundError(`Turn not found: ${turnId}`);
  return read;
}

/** Reads the one Turn of a Thread that is queued, running, waiting or being cancelled. */
export async function getActiveTurn(
  scope: HistoryScope,
  threadId: string
): Promise<TurnMetadata | null> {
  const { client, target, request, options } = await connectHistory(scope);
  return client.read(target, operations.activeTurn, { ...request, threadId }, options);
}

/** Lists a Thread's Turns without Items, in admission order. */
export async function listThreadTurnMetadata(
  scope: HistoryScope,
  threadId: string
): Promise<TurnMetadata[]> {
  const { client, target, request, options } = await connectHistory(scope);
  const turns: TurnMetadata[] = [];
  let after: number | null = 0;
  while (after !== null) {
    const page: { rows: readonly TurnMetadata[]; next: number | null } | null = await client.read(
      target,
      operations.turnList,
      { ...request, threadId, after },
      options
    );
    if (!page) throw new StoreRecordNotFoundError(`Thread not found: ${threadId}`);
    turns.push(...page.rows);
    after = page.next;
  }
  return turns;
}

/** Lists a Thread's Turns with their Items. Prefer the metadata list when Items are not needed. */
export async function listThreadTurns(scope: HistoryScope, threadId: string): Promise<Turn[]> {
  const turns: Turn[] = [];
  for (const turn of await listThreadTurnMetadata(scope, threadId)) {
    turns.push({ ...turn, items: await listTurnItems(scope, turn.id) } as Turn);
  }
  return turns;
}

/** Lists the current revision of a Turn's Items in creation order. */
export async function listTurnItems(scope: HistoryScope, turnId: string): Promise<Item[]> {
  return collectItems(scope, turnId, { items: [], next: 0 });
}

/** Lists the current Items of a whole Thread, in Turn and creation order. */
export async function listThreadItems(scope: HistoryScope, threadId: string): Promise<Item[]> {
  return (await listThreadTurns(scope, threadId)).flatMap((turn) => turn.items);
}

async function collectItems(
  scope: HistoryScope,
  turnId: string,
  first: { readonly items: readonly HistoryEntry<Item>[]; readonly next: number | null }
): Promise<Item[]> {
  const items: Item[] = [];
  let page = first;
  for (;;) {
    for (const entry of page.items) items.push(await loadItem(scope, entry));
    if (page.next === null) return items;
    const { client, target, request, options } = await connectHistory(scope);
    const next = await client.read(
      target,
      operations.itemList,
      { ...request, turnId, after: page.next },
      options
    );
    if (!next) throw new StoreRecordNotFoundError(`Turn not found: ${turnId}`);
    page = next;
  }
}

/** Reads the current revision of one Item. */
export async function getItem(scope: HistoryScope, itemId: string): Promise<Item> {
  const { client, target, request, options } = await connectHistory(scope);
  const entry = await client.read(target, operations.itemGet, { ...request, itemId }, options);
  if (!entry) throw new StoreRecordNotFoundError(`Item not found: ${itemId}`);
  return loadItem(scope, entry);
}

/**
 * Tells whether the caller may see one Item. An Item that names another record, such as an
 * Artifact, can be hidden although its Thread is visible.
 */
export async function mayReadItem(scope: WorkspaceHistoryScope, itemId: string): Promise<boolean> {
  const { dataRoot, owner, caller, signal } = scope;
  return getCoreStorageClient(dataRoot).read(
    await workspaceTarget(dataRoot, owner.workspaceId, { access: 'read', signal }),
    operations.itemMayRead,
    { owner, caller, itemId },
    { signal }
  );
}

/** Reads a Turn's events after `after`; with `last`, at most that many of the newest events. */
export async function getTurnEvents(
  scope: HistoryScope,
  turnId: string,
  options: {
    readonly after?: number | undefined;
    readonly last?: number | undefined;
    /** Leave the Items out of the closing event's Turn. */
    readonly withoutTurnItems?: boolean | undefined;
  } = {}
): Promise<RetainedTurnEvent[]> {
  const read = await connectHistory(scope);
  const events: RetainedTurnEvent[] = [];
  let after: number | null = options.after ?? 0;
  let last: number | null = options.last ?? null;
  while (after !== null) {
    const page: {
      events: readonly HistoryEntry<RetainedTurnEvent>[];
      next: number | null;
    } | null = await read.client.read(
      read.target,
      operations.eventList,
      { ...read.request, turnId, after, last },
      read.options
    );
    if (!page) throw new StoreRecordNotFoundError(`Turn not found: ${turnId}`);
    for (const entry of page.events) {
      const event =
        'value' in entry
          ? entry.value
          : decodeEventBody(scope.owner, await readEntryFile(scope, entry.file), entry.file);
      events.push(options.withoutTurnItems ? event : await joinTurnItems(scope, event));
    }
    after = page.next;
    last = null;
  }
  return events;
}

/** Reads the body of an Item from its file, when the row does not hold it. */
export async function loadItem(scope: HistoryScope, entry: HistoryEntry<Item>): Promise<Item> {
  return 'value' in entry
    ? entry.value
    : decodeItemBody(scope.owner, await readEntryFile(scope, entry.file), entry.file);
}

async function readEntryFile(scope: HistoryScope, file: FileBackedEntry): Promise<string> {
  const bytes = await readImmutableContentBytesAsync(
    contentMount(scope.dataRoot, scope.owner),
    scope.owner,
    file.content,
    CONTENT_BODY_LIMITS.fileBytes,
    scope.signal
  );
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Fills the Turn of a closing event with its Items, which are stored only as their own records. */
async function joinTurnItems(
  scope: HistoryScope,
  event: RetainedTurnEvent
): Promise<RetainedTurnEvent> {
  const { data } = event;
  if (data.type !== 'turn-completed' || data.turn.items.length > 0) return event;
  const items = await listTurnItems(scope, data.turn.id);
  return { ...event, data: { ...data, turn: { ...data.turn, items } } } as RetainedTurnEvent;
}

/** Tells a live reader when a Turn's stream may hold more than it has read. */
export interface TurnEventWatch {
  /** Resolves when events were added since the last call, or when the watch ends. */
  readonly added: () => Promise<void>;
  readonly end: () => void;
}

/**
 * Watches one Turn's stream. It gives no events and checks no authority: read them with
 * `getTurnEvents` after the last sequence that you have, so that order and access come from there.
 *
 * Start the watch before the first read, and nothing is missed.
 */
export function watchTurnEvents(dataRoot: string, turnId: string): TurnEventWatch {
  let added = false;
  let ended = false;
  let wake: (() => void) | undefined;
  const stop = getCoreStorageClient(dataRoot).onTurnStreamGrowth(turnId, () => {
    added = true;
    wake?.();
  });
  return {
    added: async () => {
      if (!added && !ended) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
      added = false;
    },
    end: () => {
      ended = true;
      stop();
      wake?.();
    },
  };
}
