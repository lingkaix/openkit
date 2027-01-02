import type { ActorRef, Item, Thread, Turn } from '@openkit/protocol';
import type { z } from 'zod';
import { type ContentOwner, contentMount } from '../storage/content-body.js';
import type {
  StorageAuthorityDecision,
  StorageReadContext,
  StorageReadTx,
  StorageWriteContext,
  StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { conversationMessageId, SERVER_STOPPED } from './core-run-turns.js';
import type { OutcomeForAgent, ShownOutcome } from './gate-outcomes.js';
import { endPendingGate, SELECT_GATE_COLUMNS, selectGateRow } from './gate-records.js';
import {
  decodeStoredItem,
  type HistoryReader,
  type HistoryWriter,
  readStoredItem,
  type StoredItemColumns,
} from './history-events.js';
import {
  addItemEvidence,
  putItem,
  putItems,
  readSteerMembers,
  type StoredSteerMembers,
} from './history-items.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
  type ThreadAudience,
  type TurnStart,
} from './history-operations.js';
import {
  type FileBackedEntry,
  type ItemPage,
  readActiveTurnRow,
  readItemEntry,
  readThreadRow,
  readTurnRow,
  type ThreadRow,
  type ThreadTurnRow,
  type TurnMetadata,
  type TurnRow,
} from './history-records.js';
import {
  createThread,
  createTurn,
  endTurn,
  endTurnEffects,
  itemEffects,
  type TurnEnding,
} from './history-turns.js';
import { THREAD_REQUIRED_FEATURES } from './retained-work-events-v1.js';
import { retainedItemState } from './retained-work-items-v1.js';
import {
  GIVEN_TURN_FILES_FEATURE,
  projectTurnStatus,
  type StoredCaptureCoverageV1Schema,
  type StoredKnowledgeMaintenance,
  type StoredKnowledgeTrace,
  type TurnState,
  TurnStateSchema,
} from './retained-work-metadata-v1.js';
import { type LineageThreadAudience, mayUseThreadForDestination } from './source-lineage-read.js';
import {
  parseCommand,
  refuse,
  startsWork,
  type ThreadCommandRequest,
  text,
  visibleThread,
  writerOf,
} from './thread-command-operations.js';
import {
  type StartCommand,
  startedTurnId,
  visibleTurn,
  type WorkerTurnFacts,
  workerInputId,
} from './turn-command-operations.js';
import type { StoredTurnColumns } from './turn-record.js';

/*
 * Public in-transaction entry for History (`A-STO-10`, `A-STO-42`).
 *
 * Callers running inside an existing Workspace or Core storage transaction use this entry to read
 * and mutate Threads, Turns, Items, and pending Gates without splitting their commit, receipt,
 * Audit record, or rollback, and without importing private History row files or raw SQL columns.
 */

/** Validated stored capture coverage metadata carried on a Turn. */
export type StoredCaptureCoverage = z.output<typeof StoredCaptureCoverageV1Schema>;

export {
  CORE_AGENT_NAMES,
  GOAL_COORDINATOR_AGENT_ID,
  KNOWLEDGE_MANAGER_AGENT_ID,
  QUICK_CHAT_AGENT_ID,
} from './core-agent-ids.js';
export type {
  FileBackedEntry,
  HistoryReader,
  HistoryRequest,
  HistoryWriter,
  ItemPage,
  LineageThreadAudience,
  OutcomeForAgent,
  ShownOutcome,
  StartCommand,
  StoredGateRow,
  StoredItemColumns,
  StoredKnowledgeMaintenance,
  StoredKnowledgeTrace,
  StoredSteerMembers,
  StoredTurnColumns,
  ThreadAudience,
  ThreadCommandRequest,
  ThreadRow,
  ThreadTurnRow,
  TurnEnding,
  TurnMetadata,
  TurnRow,
  TurnStart,
  TurnState,
  WorkerTurnFacts,
};

export { GIVEN_TURN_FILES_FEATURE, THREAD_REQUIRED_FEATURES };

/** Error code for a Core-run Turn interrupted solely because NanoCore stopped. */
export const SERVER_STOPPED_ERROR = SERVER_STOPPED;

/** Filter for listing pending Gates inside a Workspace transaction without raw SQL. */
export interface PendingGateFilter {
  readonly threadId?: string | undefined;
  readonly raisingTurnId?: string | undefined;
  readonly requesterKind?: StoredGateRow['requester_kind'] | undefined;
  readonly kind?: StoredGateRow['kind'] | undefined;
}

/** Ending passed to `endPendingGateInTx`. */
export type PendingGateEndReason = Parameters<typeof endPendingGate>[2]['reason'];

export interface PendingGateEndInput {
  readonly reason: PendingGateEndReason;
  readonly endingActor: { readonly kind: 'user' | 'system'; readonly id: string };
  readonly now: string;
  readonly publicationTurnId?: string | null | undefined;
}

/** Database subject key for one History owner. */
export function historyDbKeyInTx(owner: ContentOwner): string {
  return historyDbKey(owner);
}

/** Validates the owner and caller carried by a History-backed storage operation. */
export function parseHistoryRequestInTx(payload: unknown): HistoryRequest {
  return parseHistoryRequest(payload);
}

/** Authorizes a History caller against its Workspace or Server owner inside a storage operation. */
export function authorizeHistoryCallerInTx(
  ctx: StorageReadContext,
  request: HistoryRequest
): StorageAuthorityDecision<StorageCaller> {
  return authorizeHistoryCaller(ctx, request);
}

/** Validates a thread-command envelope (actor, requestId, ingress, owner, caller, contentRoot). */
export function parseThreadCommandInTx(payload: unknown): ThreadCommandRequest {
  return parseCommand(payload);
}

/** Whether an actor may initiate work on a Thread (`user` or `automation`). */
export function actorStartsWorkInTx(actor: ActorRef): boolean {
  return startsWork(actor);
}

/** Reads a required non-empty string field from a validated storage payload. */
export function requireHistoryTextInTx(payload: unknown, field: string): string {
  return text(payload, field);
}

/** Throws a History refusal error (`invalid_request`, `forbidden`, `not_found`, etc.). */
export function refuseHistoryInTx(code: Parameters<typeof refuse>[0], check: string): never {
  return refuse(code, check);
}

/** Builds a `HistoryReader` bound to the caller's read transaction and optional content root. */
export function openHistoryReaderInTx(
  ctx: Pick<StorageReadContext, 'tx' | 'coreTx' | 'generation' | 'dataRoot'>,
  input: { readonly owner: ContentOwner; readonly contentRoot?: string | null | undefined }
): HistoryReader {
  const contentRoot =
    input.contentRoot !== undefined
      ? input.contentRoot
      : ctx.dataRoot
        ? contentMount(ctx.dataRoot, input.owner).root
        : null;
  return {
    tx: ctx.tx,
    coreTx: ctx.coreTx,
    generation: ctx.generation,
    owner: input.owner,
    contentRoot,
  };
}

/** Builds a `HistoryWriter` bound to the caller's write transaction, clock, and request id. */
export function openHistoryWriterInTx(
  ctx: StorageWriteContext,
  input:
    | ThreadCommandRequest
    | {
        readonly owner: ContentOwner;
        readonly contentRoot?: string | null | undefined;
        readonly requestId?: string | null | undefined;
      }
): HistoryWriter {
  if ('actor' in input) return writerOf(ctx, input);
  return {
    ...openHistoryReaderInTx(ctx, input),
    tx: ctx.tx,
    now: ctx.now,
    requestId: input.requestId ?? null,
  };
}

/** Reads one Thread inside the caller's transaction without visibility filtering. */
export function readThreadInTx(
  tx: StorageReadTx,
  owner: ContentOwner,
  threadId: string
): ThreadRow | null {
  return readThreadRow(tx, owner, threadId);
}

/** Reads one Thread visible to `input.caller`, throwing `not_found` if absent or hidden. */
export function readVisibleThreadInTx(
  tx: StorageReadTx,
  input: HistoryRequest,
  threadId: string
): ThreadRow {
  return visibleThread(tx, input, threadId);
}

/** Reads one Turn of `owner`, returning null if absent. */
export function readTurnInTx(
  tx: StorageReadTx,
  owner: ContentOwner,
  turnId: string
): TurnRow | null {
  return readTurnRow(tx, owner, turnId);
}

/** Reads one Turn of `input.threadId` visible to `input.caller`, throwing `not_found` otherwise. */
export function readVisibleTurnInTx(
  tx: StorageReadTx,
  input: ThreadCommandRequest & { readonly threadId: string },
  turnId: string
): TurnRow {
  return visibleTurn(tx, input, turnId);
}

/** Reads the single non-terminal Turn of a Thread, or null when idle. */
export function readActiveTurnInTx(
  tx: StorageReadTx,
  owner: ContentOwner,
  threadId: string
): TurnRow | null {
  return readActiveTurnRow(tx, owner, threadId);
}

/** Reads the current revision entry of one Item (inline value or file-backed locator). */
export function readItemEntryInTx(
  tx: StorageReadTx,
  owner: ContentOwner,
  itemId: string
): ReturnType<typeof readItemEntry> {
  return readItemEntry(tx, owner, itemId);
}

/** Checks whether a caller may disclose material from `source` Thread to a destination audience. */
export function mayUseThreadForDestinationInTx(
  source: LineageThreadAudience,
  caller: StorageCaller,
  destination: Parameters<typeof mayUseThreadForDestination>[2]
): boolean {
  return mayUseThreadForDestination(source, caller, destination);
}

/** Deterministic Item id for a conversation Turn's initiating user message. */
export function conversationMessageItemId(turnId: string): string {
  return conversationMessageId(turnId);
}

/** Projects a durable lifecycle Turn state to its public protocol status (`A-PRT-22`). */
export function projectTurnStatusInTx(
  state: TurnState | string,
  terminalReason?: string | null
): Turn['status'] {
  const parsedState = TurnStateSchema.parse(state);
  return projectTurnStatus(parsedState, terminalReason);
}

/** Maps a protocol Item status to its durable lifecycle state (`Open`, `Complete`, `Incomplete`). */
export function retainedItemStateInTx(status: Item['status']): 'Open' | 'Complete' | 'Incomplete' {
  return retainedItemState[status];
}

/** Reads and decodes the current revision of one Item inside a transaction, or null if absent. */
export function readItemInTx(reader: HistoryReader, itemId: string): Item | null {
  const row = readStoredItem(reader.tx, itemId);
  return row ? decodeStoredItem(reader, row) : null;
}

/** Reads the raw current revision columns of one Item when a caller checks existence first. */
export function readStoredItemInTx(
  tx: StorageReadTx,
  itemId: string
): StoredItemColumns | undefined {
  return readStoredItem(tx, itemId);
}

/** Decodes a previously loaded `StoredItemColumns` row inside the caller's transaction. */
export function decodeStoredItemInTx(reader: HistoryReader, row: StoredItemColumns): Item {
  return decodeStoredItem(reader, row);
}

/** Reads Core-private steering members stored on one `user-message` Item. */
export function readSteerMembersInTx(reader: HistoryReader, itemId: string): StoredSteerMembers {
  return readSteerMembers(reader, itemId);
}

/** Creates one Thread inside the caller's write transaction. */
export function createThreadInTx(writer: HistoryWriter, thread: Thread): Thread {
  return createThread(writer, thread);
}

/** Admits one Turn (queued or immediately running) inside the caller's write transaction. */
export function createTurnInTx(
  writer: HistoryWriter,
  thread: ThreadRow,
  input: Parameters<typeof createTurn>[2]
): TurnRow {
  return createTurn(writer, thread, input);
}

/** Records one or more Items (creating, advancing, or sealing) in the caller's transaction. */
export function recordTurnItemsInTx(
  writer: HistoryWriter,
  turnId: string,
  items: readonly Item[]
): void {
  putItems(writer, turnId, items);
}

/** Records one Item revision in the caller's transaction. */
export function putTurnItemInTx(writer: HistoryWriter, item: Item): void {
  putItem(writer, item);
}

/** Attaches late delivery/report evidence to an existing sealed steer Item in tx. */
export function addItemEvidenceInTx(writer: HistoryWriter, item: Item): void {
  addItemEvidence(writer, item);
}

/** Ends a Turn with its final Items, Gate endings, Agent release, and terminal event in tx. */
export function endTurnInTx(
  writer: HistoryWriter,
  turnId: string,
  ending: TurnEnding,
  facts: Readonly<Record<string, unknown>> = {}
): void {
  endTurn(writer, turnId, ending, facts);
}

/** Declares lifecycle effects for recording Items in a caller's `effects()` hook. */
export function turnItemEffectsInTx(tx: StorageReadTx, items: readonly Item[]): LifecycleEffect[] {
  return itemEffects(tx, items);
}

/** Declares lifecycle effects for ending a Turn in a caller's `effects()` hook. */
export function endTurnEffectsInTx(
  reader: HistoryReader,
  turnId: string,
  ending: TurnEnding
): LifecycleEffect[] {
  return endTurnEffects(reader, turnId, ending);
}

/** Deterministic Item id for a Worker Turn's initiating `user-message`. */
export function workerInputItemId(turnId: string): string {
  return workerInputId(turnId);
}

/** Deterministic Turn id for `turn.start` or `task.start`. */
export function startedTurnIdForCommand(
  command: StartCommand,
  input: Parameters<typeof startedTurnId>[1]
): string {
  return startedTurnId(command, input);
}

/** Reads one pending/resolved/ended Gate row by request id inside a Workspace transaction. */
export function readGateInTx(tx: StorageReadTx, requestId: string): StoredGateRow | null {
  return selectGateRow(tx, requestId) ?? null;
}

/**
 * Lists pending Gates matching optional scope filters in deterministic creation order.
 * Callers use this instead of querying `pending_requests` with raw SQL column lists.
 */
export function listPendingGatesInTx(
  tx: StorageReadTx,
  filter: PendingGateFilter = {}
): StoredGateRow[] {
  const clauses = ["state = 'pending'"];
  const params: unknown[] = [];
  if (filter.threadId !== undefined) {
    clauses.push('thread_id = ?');
    params.push(filter.threadId);
  }
  if (filter.raisingTurnId !== undefined) {
    clauses.push('raising_turn_id = ?');
    params.push(filter.raisingTurnId);
  }
  if (filter.requesterKind !== undefined) {
    clauses.push('requester_kind = ?');
    params.push(filter.requesterKind);
  }
  if (filter.kind !== undefined) {
    clauses.push('kind = ?');
    params.push(filter.kind);
  }
  return tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE ${clauses.join(' AND ')}
     ORDER BY created_at, request_id`,
    ...params
  );
}

/** Invalidates one pending Gate (`G_2`) and appends its Audit record in the caller's transaction. */
export function endPendingGateInTx(
  tx: StorageWriteTx,
  gate: StoredGateRow,
  ending: PendingGateEndInput
): StoredGateRow {
  return endPendingGate(tx, gate, {
    reason: ending.reason,
    endingActor: ending.endingActor,
    now: ending.now,
    ...(ending.publicationTurnId !== undefined
      ? { publicationTurnId: ending.publicationTurnId }
      : {}),
  });
}
