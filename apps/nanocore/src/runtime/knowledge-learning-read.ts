import type { Thread } from '@openkit/protocol';
import { z } from 'zod';
import { type ContentOwner, contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  MAX_DEFERRED_RUNNING_TURNS,
  MAX_SKIPPED_TURNS_PER_RUN,
  type StoredKnowledgeMaintenance,
  type TurnState,
} from '../storage/retained-work-metadata-v1.js';
import {
  isOpenToEveryMember,
  mayReadThreadRecord,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { decodeStoredItem, type StoredItemColumns } from './history-events.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  decodeTurnRow,
  readThreadRow,
  readTurnRow,
  type StoredTurnColumns,
  type TurnRow,
} from './history-records.js';
import { type HistoryScope, historyTarget, type WorkspaceHistoryScope } from './work-history.js';

/** Maximum conversation Turns admitted into a single Knowledge maintenance learning run. */
export const MAX_LEARNING_TURNS = 16;
/** Maximum UTF-8 bytes per human message passed into a maintenance learning run. */
export const MAX_LEARNING_MESSAGE_BYTES = 8 * 1024;
/** Maximum total UTF-8 bytes of human messages per maintenance learning run (at least 1 Turn admitted). */
export const MAX_LEARNING_RUN_BYTES = 64 * 1024;
/** Maximum recent failed maintenance Turns inspected since the last completed maintenance Turn. */
export const MAX_LEARNING_FAILURE_LOOKBACK = 32;
/** Consecutive message-specific failures required before skipping a Turn or told Source visibly. */
export const POISON_PILL_FAILURE_LIMIT = 2;

const SCAN_PAGE_ROWS = 128;
const MAX_WAITING_MESSAGE_SCAN_TURNS = 10_000;

const SELECT_TURN_COLUMNS =
  'SELECT id, thread_id, status, schema_version, revision, record_json, admission_order FROM control_turns';

/**
 * Closed set of Turn error codes that prove a message-specific failure rather than a provider
 * outage, infrastructure failure, cancellation, server stop, or policy/conflict refusal.
 */
const MESSAGE_SPECIFIC_FAILURE_CODES = new Set<string>([
  'gateway_context_overflow',
  'gateway_output_limit',
  'gateway_provider_refused',
  'gateway_provider_request_invalid',
  'internal_agent_context_exceeded',
  'provider_response_invalid',
  'internal_agent_empty_answer',
  'internal_agent_model_turns_limit',
  'internal_agent_tool_calls_limit',
  'internal_agent_deadline_limit',
  'invalid_request',
]);

/** Whether a failed maintenance Turn's error code counts toward poison-pill skipping. */
export function isMessageSpecificMaintenanceFailure(errorCode: string | null): boolean {
  return errorCode !== null && MESSAGE_SPECIFIC_FAILURE_CODES.has(errorCode);
}

/** Whether a Turn's stored lifecycle state is still running rather than ended. */
function isRunningTurnState(state: TurnState): boolean {
  return state === 'Queued' || state === 'Running' || state === 'Waiting' || state === 'Cancelling';
}

/** Truncates UTF-8 text to at most `maxBytes` without splitting a multi-byte code point. */
function truncateUtf8Bytes(
  text: string,
  maxBytes: number
): { readonly text: string; readonly bytes: number; readonly truncated: boolean } {
  const fullBytes = Buffer.byteLength(text, 'utf8');
  if (fullBytes <= maxBytes) return { text, bytes: fullBytes, truncated: false };
  const buf = Buffer.from(text, 'utf8');
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so slicing never produces a replacement char.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  const sliced = buf.subarray(0, end).toString('utf8');
  return { text: sliced, bytes: Buffer.byteLength(sliced, 'utf8'), truncated: true };
}

/** Prior completed maintenance state and bounded failed-run lookback for one maintenance Thread. */
export interface MaintenancePriorState {
  readonly currentAdmissionOrder: number;
  readonly lastCompleted: {
    readonly turnId: string;
    readonly admissionOrder: number;
    readonly knowledgeMaintenance: StoredKnowledgeMaintenance | null;
  } | null;
  readonly recentFailures: readonly {
    readonly turnId: string;
    readonly admissionOrder: number;
    readonly errorCode: string | null;
    readonly sourceRangeTurnIds: readonly string[];
    readonly toldSourceIds: readonly string[];
  }[];
}

/** One human message selected for Knowledge maintenance learning. */
export interface LearningTurnMessage {
  readonly itemId: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly createdAt: string;
}

/** One eligible ended conversation Turn selected for Knowledge maintenance learning. */
export interface LearningTurnBatchItem {
  readonly threadId: string;
  readonly threadName: string | null;
  readonly turnId: string;
  readonly admissionOrder: number;
  readonly externallyInfluenced: boolean;
  readonly messages: readonly LearningTurnMessage[];
}

/** Bounded oldest-first conversation learning batch computed off-Main inside storage-worker. */
export interface LearningBatchResult {
  readonly turns: readonly LearningTurnBatchItem[];
  readonly skippedTurns: readonly { readonly turnId: string; readonly threadId: string }[];
  readonly nextLearnedThroughAdmissionOrder: number;
  readonly nextDeferredRunningTurnIds: readonly string[];
  readonly waitingMessages: number;
  readonly externallyInfluenced: boolean;
}

const MaintenanceStateInputSchema = z.looseObject({
  threadId: z.string().min(1),
  currentTurnId: z.string().min(1),
});

const LearningBatchInputSchema = z.looseObject({
  mode: z.enum(['workspace', 'user-memory']),
  userId: z.string().min(1).optional(),
  afterAdmissionOrder: z.number().int().nonnegative(),
  beforeAdmissionOrder: z.number().int().nonnegative(),
  deferredRunningTurnIds: z.array(z.string().min(1)).max(MAX_DEFERRED_RUNNING_TURNS),
  poisonPillTurnIds: z
    .array(z.string().min(1))
    .max(MAX_LEARNING_FAILURE_LOOKBACK * MAX_LEARNING_TURNS),
  singleRetryTurnIds: z
    .array(z.string().min(1))
    .max(MAX_LEARNING_FAILURE_LOOKBACK * MAX_LEARNING_TURNS),
});

interface MaintenanceStateInput extends HistoryRequest {
  readonly threadId: string;
  readonly currentTurnId: string;
}

interface LearningBatchInput extends HistoryRequest {
  readonly mode: 'workspace' | 'user-memory';
  readonly userId?: string | undefined;
  readonly afterAdmissionOrder: number;
  readonly beforeAdmissionOrder: number;
  readonly deferredRunningTurnIds: readonly string[];
  readonly poisonPillTurnIds: readonly string[];
  readonly singleRetryTurnIds: readonly string[];
}

function refuseInvalid(check: string): never {
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'History',
    check,
    stage: 'validate',
  });
}

function readVisibleThreadInTx(
  tx: StorageReadTx,
  owner: ContentOwner,
  caller: StorageCaller,
  threadId: string
): Thread | null {
  const row = readThreadRow(tx, owner, threadId);
  return row && mayReadThreadRecord(row.thread, caller) ? row.thread : null;
}

function isLearningThreadEligible(
  thread: Thread,
  caller: StorageCaller,
  mode: 'workspace' | 'user-memory',
  userId: string | undefined
): boolean {
  if (thread.status !== 'active') return false;
  if (thread.entryPath === 'knowledge-manager') return false;
  if (!mayReadThreadRecord(thread, caller)) return false;
  if (mode === 'workspace') {
    return thread.visibility === 'workspace' && isOpenToEveryMember(thread, caller);
  }
  return (
    thread.visibility === 'private' && userId !== undefined && thread.privateOwnerUserId === userId
  );
}

function readUserMessagesForTurn(
  tx: StorageReadTx,
  owner: ContentOwner,
  contentRoot: string | null,
  turnId: string
): LearningTurnMessage[] {
  const rows = tx.all<StoredItemColumns>(
    `SELECT e.id, e.turn_id, json_extract(e.identity_json, '$.threadId') AS thread_id, e.content_json
     FROM control_product_entries e
     WHERE e.kind = 'item' AND e.is_current = 1 AND e.turn_id = ?
       AND json_extract(e.identity_json, '$.type') = 'user-message'
     ORDER BY e.item_order ASC, e.sequence ASC`,
    turnId
  );
  const reader = { tx, owner, contentRoot };
  const messages: LearningTurnMessage[] = [];
  for (const row of rows) {
    const item = decodeStoredItem(reader, row);
    if (item.type !== 'user-message') continue;
    if (item.text.trim().length === 0) continue;
    const bounded = truncateUtf8Bytes(item.text, MAX_LEARNING_MESSAGE_BYTES);
    messages.push({
      itemId: item.id,
      text: bounded.text,
      truncated: bounded.truncated,
      createdAt: item.createdAt,
    });
  }
  return messages;
}

function countUserMessageItemsForTurn(tx: StorageReadTx, turnId: string): number {
  return (
    tx.get<{ readonly count: number }>(
      `SELECT count(*) AS count
       FROM control_product_entries
       WHERE kind = 'item' AND is_current = 1 AND turn_id = ?
         AND json_extract(identity_json, '$.type') = 'user-message'`,
      turnId
    )?.count ?? 0
  );
}

/** Off-Main History read operations backing O(1) Knowledge maintenance learning and frontier state. */
export const knowledgeLearningReadOperations = defineOwnerStorageOperations('History', {
  maintenanceState: {
    kind: 'read',
    op: 'history.knowledge-maintenance.state',
    families: ['workspace', 'core'],
    bindSubject: (request: MaintenanceStateInput) => historyDbKey(request.owner),
    authorize: authorizeHistoryCaller,
    validateInput: (payload: unknown): MaintenanceStateInput => {
      const parsed = MaintenanceStateInputSchema.safeParse(payload);
      if (!parsed.success) refuseInvalid('maintenance-state');
      return {
        ...parseHistoryRequest(payload),
        threadId: parsed.data.threadId,
        currentTurnId: parsed.data.currentTurnId,
      };
    },
    validateOutput: (value: unknown) => value as MaintenancePriorState,
    handler: ({ tx }: StorageReadContext, input: MaintenanceStateInput): MaintenancePriorState => {
      if (!readVisibleThreadInTx(tx, input.owner, input.caller, input.threadId)) {
        throw new StorageOperationRefusalError('not_found', {
          owner: 'History',
          check: 'maintenance-thread',
          stage: 'apply',
        });
      }
      const currentRow = readTurnRow(tx, input.owner, input.currentTurnId);
      if (!currentRow || currentRow.turn.threadId !== input.threadId) {
        throw new StorageOperationRefusalError('not_found', {
          owner: 'History',
          check: 'maintenance-turn',
          stage: 'apply',
        });
      }
      const currentAdmissionOrder = currentRow.admissionOrder;
      const lastCompletedRaw = tx.get<StoredTurnColumns>(
        `${SELECT_TURN_COLUMNS} INDEXED BY control_turns_thread_admission_idx
         WHERE thread_id = ? AND admission_order < ? AND status = 'Completed'
         ORDER BY admission_order DESC
         LIMIT 1`,
        input.threadId,
        currentAdmissionOrder
      );
      const lastCompletedRow = lastCompletedRaw
        ? decodeTurnRow(input.owner, lastCompletedRaw)
        : null;
      const sinceOrder = lastCompletedRow?.admissionOrder ?? 0;
      const failedRaws = tx.all<StoredTurnColumns>(
        `${SELECT_TURN_COLUMNS} INDEXED BY control_turns_thread_admission_idx
         WHERE thread_id = ? AND admission_order > ? AND admission_order < ? AND status = 'Failed'
         ORDER BY admission_order DESC
         LIMIT ?`,
        input.threadId,
        sinceOrder,
        currentAdmissionOrder,
        MAX_LEARNING_FAILURE_LOOKBACK
      );
      const recentFailures = failedRaws.map((raw) => {
        const decoded = decodeTurnRow(input.owner, raw);
        const sourceRange = decoded.turn.internalExecution?.knowledge?.sourceRange ?? [];
        return {
          turnId: decoded.turn.id,
          admissionOrder: decoded.admissionOrder,
          errorCode: decoded.turn.error?.code ?? null,
          sourceRangeTurnIds: [...new Set(sourceRange.map((entry) => entry.turnId))],
          toldSourceIds: decoded.stored.knowledgeMaintenance?.toldSourceIds ?? [],
        };
      });
      return {
        currentAdmissionOrder,
        lastCompleted: lastCompletedRow
          ? {
              turnId: lastCompletedRow.turn.id,
              admissionOrder: lastCompletedRow.admissionOrder,
              knowledgeMaintenance: lastCompletedRow.stored.knowledgeMaintenance ?? null,
            }
          : null,
        recentFailures,
      };
    },
  },
  learningBatch: {
    kind: 'read',
    op: 'history.knowledge-learning.batch',
    families: ['workspace'],
    bindSubject: (request: LearningBatchInput) => historyDbKey(request.owner),
    authorize: authorizeHistoryCaller,
    validateInput: (payload: unknown): LearningBatchInput => {
      const parsed = LearningBatchInputSchema.safeParse(payload);
      if (!parsed.success) refuseInvalid('learning-batch');
      if (parsed.data.mode === 'user-memory' && !parsed.data.userId) {
        refuseInvalid('learning-batch-user');
      }
      return {
        ...parseHistoryRequest(payload),
        ...parsed.data,
      };
    },
    validateOutput: (value: unknown) => value as LearningBatchResult,
    handler: (
      { tx, dataRoot }: StorageReadContext,
      input: LearningBatchInput
    ): LearningBatchResult => {
      const {
        owner,
        caller,
        mode,
        userId,
        afterAdmissionOrder,
        beforeAdmissionOrder,
        deferredRunningTurnIds,
        poisonPillTurnIds,
        singleRetryTurnIds,
      } = input;
      const contentRoot = dataRoot ? contentMount(dataRoot, owner).root : null;
      const poisonSet = new Set(poisonPillTurnIds);
      const singleRetrySet = new Set(singleRetryTurnIds);
      const threadCache = new Map<
        string,
        { readonly eligible: boolean; readonly thread: Thread | null }
      >();

      const checkThread = (threadId: string) => {
        const cached = threadCache.get(threadId);
        if (cached) return cached;
        const row = readThreadRow(tx, owner, threadId);
        const entry = {
          eligible: row !== null && isLearningThreadEligible(row.thread, caller, mode, userId),
          thread: row?.thread ?? null,
        };
        threadCache.set(threadId, entry);
        return entry;
      };

      const selected: LearningTurnBatchItem[] = [];
      let selectedBytes = 0;
      let isolateSingleTurn = false;
      const skippedTurns: Array<{ readonly turnId: string; readonly threadId: string }> = [];
      const nextDeferred: string[] = [];
      let frontier = afterAdmissionOrder;
      let stopped = false;
      let waitingMessages = 0;

      // 1. Load deferred running Turns (admission_order <= afterAdmissionOrder) in strict oldest-first order.
      const deferredRows: TurnRow[] =
        deferredRunningTurnIds.length > 0
          ? tx
              .all<StoredTurnColumns>(
                `${SELECT_TURN_COLUMNS}
                 WHERE id IN (SELECT value FROM json_each(?)) AND admission_order < ?
                 ORDER BY admission_order ASC`,
                JSON.stringify(deferredRunningTurnIds),
                beforeAdmissionOrder
              )
              .map((raw) => decodeTurnRow(owner, raw))
          : [];

      const handleTurn = (row: TurnRow, fromDeferred: boolean): void => {
        const { eligible, thread } = checkThread(row.turn.threadId);
        if (!eligible || !thread) {
          if (!fromDeferred && row.admissionOrder > frontier) frontier = row.admissionOrder;
          return;
        }
        if (isRunningTurnState(row.state)) {
          if (nextDeferred.length >= MAX_DEFERRED_RUNNING_TURNS) {
            stopped = true;
            if (fromDeferred) nextDeferred.push(row.turn.id);
            return;
          }
          nextDeferred.push(row.turn.id);
          if (!fromDeferred && row.admissionOrder > frontier) frontier = row.admissionOrder;
          return;
        }
        if (poisonSet.has(row.turn.id)) {
          if (skippedTurns.length >= MAX_SKIPPED_TURNS_PER_RUN) {
            stopped = true;
            if (fromDeferred) nextDeferred.push(row.turn.id);
            return;
          }
          skippedTurns.push({ turnId: row.turn.id, threadId: row.turn.threadId });
          if (!fromDeferred && row.admissionOrder > frontier) frontier = row.admissionOrder;
          return;
        }
        const messages = readUserMessagesForTurn(tx, owner, contentRoot, row.turn.id);
        if (messages.length === 0) {
          if (!fromDeferred && row.admissionOrder > frontier) frontier = row.admissionOrder;
          return;
        }
        const turnBytes = messages.reduce(
          (total, msg) => total + Buffer.byteLength(msg.text, 'utf8'),
          0
        );
        if (selected.length > 0) {
          if (
            selected.length >= MAX_LEARNING_TURNS ||
            selectedBytes + turnBytes > MAX_LEARNING_RUN_BYTES ||
            isolateSingleTurn ||
            singleRetrySet.has(row.turn.id)
          ) {
            stopped = true;
            if (fromDeferred) {
              nextDeferred.push(row.turn.id);
              waitingMessages += messages.length;
            }
            return;
          }
        }
        selected.push({
          threadId: row.turn.threadId,
          threadName: thread.name ?? null,
          turnId: row.turn.id,
          admissionOrder: row.admissionOrder,
          externallyInfluenced: row.turn.externallyInfluenced !== false,
          messages,
        });
        selectedBytes += turnBytes;
        if (selected.length === 1 && singleRetrySet.has(row.turn.id)) {
          isolateSingleTurn = true;
        }
        if (!fromDeferred && row.admissionOrder > frontier) frontier = row.admissionOrder;
      };

      for (let i = 0; i < deferredRows.length; i += 1) {
        const row = deferredRows[i]!;
        if (!stopped) {
          handleTurn(row, true);
        } else {
          // Keep remaining un-admitted deferred Turns and count their waiting messages.
          const { eligible } = checkThread(row.turn.threadId);
          if (eligible) {
            nextDeferred.push(row.turn.id);
            if (!isRunningTurnState(row.state) && !poisonSet.has(row.turn.id)) {
              waitingMessages += countUserMessageItemsForTurn(tx, row.turn.id);
            }
          }
        }
      }

      // 2. Scan new Turns strictly oldest-first via control_turns_admission_order_idx.
      let scanCursor = afterAdmissionOrder;
      while (!stopped && scanCursor < beforeAdmissionOrder) {
        const page = tx.all<StoredTurnColumns>(
          `${SELECT_TURN_COLUMNS} INDEXED BY control_turns_admission_order_idx
           WHERE admission_order > ? AND admission_order < ?
           ORDER BY admission_order ASC
           LIMIT ?`,
          scanCursor,
          beforeAdmissionOrder,
          SCAN_PAGE_ROWS
        );
        if (page.length === 0) break;
        for (const raw of page) {
          const row = decodeTurnRow(owner, raw);
          handleTurn(row, false);
          if (stopped) break;
          scanCursor = row.admissionOrder;
        }
        if (page.length < SCAN_PAGE_ROWS) break;
      }

      // 3. Count remaining waiting human messages past `frontier` (index-only, zero file I/O).
      if (stopped && frontier < beforeAdmissionOrder) {
        let countCursor = frontier;
        let scannedTurns = 0;
        while (
          countCursor < beforeAdmissionOrder &&
          scannedTurns < MAX_WAITING_MESSAGE_SCAN_TURNS
        ) {
          const rows = tx.all<{
            readonly id: string;
            readonly thread_id: string;
            readonly status: TurnState;
            readonly admission_order: number;
          }>(
            `SELECT id, thread_id, status, admission_order
             FROM control_turns INDEXED BY control_turns_admission_order_idx
             WHERE admission_order > ? AND admission_order < ?
             ORDER BY admission_order ASC
             LIMIT ?`,
            countCursor,
            beforeAdmissionOrder,
            SCAN_PAGE_ROWS
          );
          if (rows.length === 0) break;
          for (const row of rows) {
            countCursor = row.admission_order;
            scannedTurns += 1;
            if (isRunningTurnState(row.status) || poisonSet.has(row.id)) continue;
            if (!checkThread(row.thread_id).eligible) continue;
            waitingMessages += countUserMessageItemsForTurn(tx, row.id);
          }
          if (rows.length < SCAN_PAGE_ROWS) break;
        }
      }

      return {
        turns: selected,
        skippedTurns,
        nextLearnedThroughAdmissionOrder: frontier,
        nextDeferredRunningTurnIds: nextDeferred,
        waitingMessages,
        externallyInfluenced: selected.some((entry) => entry.externallyInfluenced),
      };
    },
  },
});

/** Reads the prior completed maintenance state and up to 32 recent failed maintenance Turns. */
export async function readMaintenancePriorState(
  scope: HistoryScope,
  threadId: string,
  currentTurnId: string
): Promise<MaintenancePriorState> {
  const target = await historyTarget(scope, 'read');
  return getCoreStorageClient(scope.dataRoot).read(
    target,
    knowledgeLearningReadOperations.ops.maintenanceState,
    { owner: scope.owner, caller: scope.caller, threadId, currentTurnId },
    { signal: scope.signal }
  );
}

/** Reads the oldest-first bounded conversation learning batch off-Main. */
export async function readConversationLearningBatch(
  scope: WorkspaceHistoryScope,
  input: {
    readonly mode: 'workspace' | 'user-memory';
    readonly userId?: string | undefined;
    readonly afterAdmissionOrder: number;
    readonly beforeAdmissionOrder: number;
    readonly deferredRunningTurnIds: readonly string[];
    readonly poisonPillTurnIds: readonly string[];
    readonly singleRetryTurnIds: readonly string[];
  }
): Promise<LearningBatchResult> {
  const target = await historyTarget(scope, 'read');
  return getCoreStorageClient(scope.dataRoot).read(
    target,
    knowledgeLearningReadOperations.ops.learningBatch,
    { owner: scope.owner, caller: scope.caller, ...input },
    { signal: scope.signal }
  );
}
