import type { ActorRef, Thread } from '@openkit/protocol';
import { z } from 'zod';
import { decodeStoredItem, type StoredItemColumns } from '../history/history-events.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from '../history/history-operations.js';
import {
  decodeTurnRow,
  readThreadRow,
  readTurnRow,
  type StoredTurnColumns,
} from '../history/history-records.js';
import {
  MAX_DEFERRED_RUNNING_TURNS,
  MAX_SKIPPED_TURNS_PER_RUN,
  type StoredKnowledgeMaintenance,
  type TurnState,
} from '../history/retained-work-metadata-v1.js';
import {
  type HistoryScope,
  historyTarget,
  type WorkspaceHistoryScope,
} from '../history/work-history.js';
import { type ContentOwner, contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  isOpenToEveryMember,
  mayReadThreadRecord,
  type StorageCaller,
} from '../storage/storage-caller.js';

/** Maximum conversation Turns admitted into a single Knowledge maintenance learning run. */
export const MAX_LEARNING_TURNS = 16;
/** Never split a Turn. The model sees every human message in it or none. */
export const MAX_LEARNING_RUN_BYTES = 64 * 1024;
/** Maximum recent failed maintenance Turns inspected since the last completed maintenance Turn. */
export const MAX_LEARNING_FAILURE_LOOKBACK = 32;
const SCAN_PAGE_ROWS = 128;
const SELECT_TURN_COLUMNS =
  'SELECT id, thread_id, status, schema_version, revision, record_json, admission_order FROM control_turns';

/** A failed batch warrants a smaller input. It cannot establish which message was at fault. */
const RETRY_ALONE = new Set([
  'gateway_request_context_exceeded',
  'gateway_context_overflow',
  'gateway_output_limit',
  'gateway_provider_refused',
  'internal_agent_context_exceeded',
  'provider_response_invalid',
  'internal_agent_empty_answer',
  'internal_agent_model_turns_limit',
  'internal_agent_tool_calls_limit',
  'knowledge_manager_timeout',
]);

/** A suspected input may be passed over only if a neighbouring input succeeds on its own. */
export function retryInputs(
  failures: MaintenancePriorState['recentFailures'],
  field: 'sourceRangeTurnIds' | 'toldSourceIds'
) {
  const [last, previous] = failures.filter(
    (f) => f[field].length && RETRY_ALONE.has(f.errorCode ?? '')
  );
  const ids = last?.[field] ?? [];
  if (
    !last ||
    !previous ||
    ids.length !== 1 ||
    last.errorCode === 'knowledge_manager_timeout' ||
    previous.errorCode === 'knowledge_manager_timeout'
  )
    return { alone: ids, suspect: undefined };
  // If the neighbour failed too, neither failure singles out a message.
  const id = ids[0]!;
  if (!previous[field].includes(id)) return { alone: [], suspect: undefined };
  return { alone: previous[field].filter((other) => other !== id), suspect: id };
}

/** Whether a Turn's stored lifecycle state is still running rather than ended. */
function isRunningTurnState(state: TurnState): boolean {
  return state === 'Queued' || state === 'Running' || state === 'Waiting' || state === 'Cancelling';
}

/** Prior completed maintenance state and bounded failed-run lookback for one maintenance Thread. */
export interface MaintenancePriorState {
  readonly busy: boolean;
  readonly settled?: { turnId: string; skipped: boolean } | undefined;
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
  readonly actor: ActorRef;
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
  readonly skippedTurns: readonly {
    readonly turnId: string;
    readonly threadId: string;
    readonly oversized?: boolean;
  }[];
  readonly nextLearnedThroughAdmissionOrder: number;
  readonly nextDeferredRunningTurnIds: readonly string[];
  readonly waitingMessages: number;
  readonly waitingThreadIds: readonly string[];
  readonly waitingItemIds: readonly string[];
  readonly more: boolean;
  readonly externallyInfluenced: boolean;
}

const MaintenanceStateInputSchema = z.object({
  threadId: z.string().min(1),
  currentTurnId: z.string().min(1).optional(),
  sourceId: z.string().min(1).optional(),
});

const LearningScanSchema = z.object({
  after: z.number().int().nonnegative(),
  ids: z.array(z.string().min(1)).max(SCAN_PAGE_ROWS),
});
type LearningPage = LearningBatchResult | { scan: z.infer<typeof LearningScanSchema> };

const LearningBatchInputSchema = z.object({
  scan: LearningScanSchema.optional(),
  forgottenItemIds: z.array(z.string()).optional(),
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
  readonly currentTurnId?: string | undefined;
  readonly sourceId?: string | undefined;
}

interface LearningBatchInput extends HistoryRequest {
  readonly scan?: z.infer<typeof LearningScanSchema> | undefined;
  readonly forgottenItemIds?: readonly string[] | undefined;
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
  if (thread.entryPath === 'knowledge-manager') return false;
  if (!mayReadThreadRecord(thread, caller)) return false;
  if (mode === 'workspace') {
    return thread.visibility === 'workspace' && isOpenToEveryMember(thread, caller);
  }
  return (
    thread.visibility === 'private' && userId !== undefined && thread.privateOwnerUserId === userId
  );
}

/** Decode the original Items, including ingress. An outside agent can have a User actor. */
function humanMessages(
  tx: StorageReadTx,
  owner: ContentOwner,
  contentRoot: string | null,
  turnIds: readonly string[],
  userId: string | undefined,
  forgotten: string,
  countOnly = false
) {
  const limit = countOnly ? SCAN_PAGE_ROWS : MAX_LEARNING_RUN_BYTES + 1;
  const rows = tx.all<StoredItemColumns>(
    `SELECT e.id, e.turn_id, json_extract(e.identity_json, '$.threadId') AS thread_id, e.content_json
     FROM control_product_entries e
     WHERE e.kind = 'item' AND e.is_current = 1 AND e.turn_id IN (SELECT value FROM json_each(?))
       AND e.id NOT IN (SELECT value FROM json_each(?))
       AND json_extract(e.identity_json, '$.type') = 'user-message'
       AND json_extract(e.identity_json, '$.actor.kind') = 'user'
       AND (? IS NULL OR json_extract(e.identity_json, '$.actor.id') = ?)
     ORDER BY e.item_order, e.sequence LIMIT ?`,
    JSON.stringify(turnIds),
    forgotten,
    userId ?? null,
    userId ?? null,
    limit
  );
  const messages: LearningTurnMessage[] = [];
  let bytes = 0;
  const itemIds: string[] = [];
  const threads = new Set<string>();
  for (const row of rows) {
    const item = decodeStoredItem({ tx, owner, contentRoot }, row);
    if (item.type !== 'user-message' || item.ingress !== 'api' || !item.text.trim()) continue;
    if (countOnly) {
      itemIds.push(item.id);
      threads.add(row.thread_id);
      continue;
    }
    bytes += Buffer.byteLength(item.text);
    if (bytes > MAX_LEARNING_RUN_BYTES) break;
    messages.push({
      itemId: item.id,
      text: item.text,
      actor: item.actor,
      createdAt: item.createdAt,
    });
  }
  return {
    messages,
    bytes,
    itemIds,
    threads,
    cut: rows.length === limit || bytes > MAX_LEARNING_RUN_BYTES,
  };
}

/** Off-Main History read operations backing bounded Knowledge maintenance learning and frontier state. */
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
        ...parsed.data,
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
      const currentRow = input.currentTurnId
        ? readTurnRow(tx, input.owner, input.currentTurnId)
        : null;
      if (input.currentTurnId && currentRow?.turn.threadId !== input.threadId) {
        throw new StorageOperationRefusalError('not_found', {
          owner: 'History',
          check: 'maintenance-turn',
          stage: 'apply',
        });
      }
      const currentAdmissionOrder = currentRow?.admissionOrder ?? Number.MAX_SAFE_INTEGER;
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
      const settled =
        input.sourceId &&
        tx.get<StoredTurnColumns>(
          `${SELECT_TURN_COLUMNS} INDEXED BY control_turns_thread_admission_idx
          WHERE thread_id = ? AND status = 'Completed' AND
           (EXISTS (SELECT 1 FROM json_each(record_json,'$.knowledgeMaintenance.toldSourceIds') WHERE value = ?)
            OR EXISTS (SELECT 1 FROM json_each(record_json,'$.knowledgeMaintenance.skippedSourceIds') WHERE value = ?))
          ORDER BY admission_order DESC LIMIT 1`,
          input.threadId,
          input.sourceId,
          input.sourceId
        );
      return {
        busy:
          !input.currentTurnId &&
          !!tx.get(
            `SELECT 1 FROM control_turns WHERE thread_id=? AND status IN ('Queued','Running','Waiting','Cancelling') LIMIT 1`,
            input.threadId
          ),
        ...(settled && {
          settled: {
            turnId: settled.id,
            skipped:
              decodeTurnRow(
                input.owner,
                settled
              ).stored.knowledgeMaintenance?.skippedSourceIds?.includes(input.sourceId!) ?? false,
          },
        }),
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
    validateOutput: (value: unknown) => value as LearningPage,
    handler: ({ tx, dataRoot }: StorageReadContext, input: LearningBatchInput): LearningPage => {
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
      const skippedTurns: Array<{ turnId: string; threadId: string; oversized?: boolean }> = [];
      const nextDeferred: string[] = [];
      let frontier = afterAdmissionOrder;
      let selectedBytes = 0;
      let stopped = false;
      const waiting: string[] = [];
      // Page the physical index separately. Only eligible Turns take a place in
      // the visible page or establish that there is more. Yield between reads.
      const ids = input.scan?.ids ?? [];
      const rows = tx.all<Pick<StoredTurnColumns, 'id' | 'thread_id' | 'admission_order'>>(
        `SELECT id, thread_id, admission_order FROM control_turns INDEXED BY control_turns_admission_order_idx
         WHERE admission_order > ? AND admission_order < ? ORDER BY admission_order LIMIT ?`,
        input.scan?.after ?? afterAdmissionOrder,
        beforeAdmissionOrder,
        SCAN_PAGE_ROWS
      );
      let after = input.scan?.after ?? afterAdmissionOrder;
      for (const raw of rows) {
        after = raw.admission_order;
        if (checkThread(raw.thread_id).eligible) ids.push(raw.id);
        if (ids.length > SCAN_PAGE_ROWS) break;
      }
      if (ids.length <= SCAN_PAGE_ROWS && rows.length === SCAN_PAGE_ROWS)
        return { scan: { after, ids } };
      const page = tx.all<StoredTurnColumns>(
        `${SELECT_TURN_COLUMNS} WHERE id IN (SELECT value FROM json_each(?)) ORDER BY admission_order`,
        JSON.stringify(ids)
      );
      const forgotten = JSON.stringify(input.forgottenItemIds ?? []);
      const deferred = deferredRunningTurnIds.length
        ? tx.all<StoredTurnColumns>(
            `${SELECT_TURN_COLUMNS} WHERE id IN (SELECT value FROM json_each(?)) AND admission_order < ? ORDER BY admission_order`,
            JSON.stringify(deferredRunningTurnIds),
            beforeAdmissionOrder
          )
        : [];
      for (const raw of [...deferred, ...page.slice(0, SCAN_PAGE_ROWS)]) {
        const { eligible, thread } = checkThread(raw.thread_id);
        const prior = raw.admission_order <= afterAdmissionOrder;
        const running = isRunningTurnState(raw.status as TurnState);
        if (!stopped && eligible && thread) {
          if (running) {
            if (nextDeferred.length === MAX_DEFERRED_RUNNING_TURNS) stopped = true;
            else nextDeferred.push(raw.id);
          } else {
            const suspect = poisonSet.has(raw.id);
            const input = humanMessages(tx, owner, contentRoot, [raw.id], userId, forgotten);
            if (input.cut || (suspect && (!userId || input.messages.length))) {
              if (skippedTurns.length === MAX_SKIPPED_TURNS_PER_RUN) stopped = true;
              else
                skippedTurns.push({
                  turnId: raw.id,
                  threadId: raw.thread_id,
                  ...(input.cut && { oversized: true }),
                });
            } else if (input.messages.length) {
              if (
                selectedBytes + input.bytes > MAX_LEARNING_RUN_BYTES ||
                (selected.length && singleRetrySet.has(raw.id))
              )
                stopped = true;
              else {
                const { turn, admissionOrder } = decodeTurnRow(owner, raw);
                selected.push({
                  threadId: thread.id,
                  threadName: thread.name ?? null,
                  turnId: turn.id,
                  admissionOrder,
                  externallyInfluenced: turn.externallyInfluenced !== false,
                  messages: input.messages,
                });
                selectedBytes += input.bytes;
              }
            }
          }
        }
        if (stopped) {
          if (prior) nextDeferred.push(raw.id);
          if (eligible && !running) waiting.push(raw.id);
        } else {
          if (!prior) frontier = raw.admission_order;
          if (
            selected.length === MAX_LEARNING_TURNS ||
            ((singleRetrySet.has(raw.id) || poisonSet.size > 0) && selected.length > 0)
          )
            stopped = true;
        }
      }
      const count = waiting.length
        ? humanMessages(tx, owner, contentRoot, waiting, userId, forgotten, true)
        : null;
      return {
        turns: selected,
        skippedTurns,
        nextLearnedThroughAdmissionOrder:
          stopped || page.length > SCAN_PAGE_ROWS ? frontier : after,
        nextDeferredRunningTurnIds: nextDeferred,
        waitingMessages: count?.itemIds.length ?? 0,
        waitingItemIds: count?.itemIds ?? [],
        waitingThreadIds: [
          ...(count?.threads ?? []),
          ...page.slice(SCAN_PAGE_ROWS).map((row) => row.thread_id),
        ],
        more: page.length > SCAN_PAGE_ROWS || !!count?.cut,
        externallyInfluenced: selected.some((entry) => entry.externallyInfluenced),
      };
    },
  },
});

/** Reads the prior completed maintenance state and up to 32 recent failed maintenance Turns. */
export async function readMaintenancePriorState(
  scope: HistoryScope,
  threadId: string,
  currentTurnId?: string,
  sourceId?: string
): Promise<MaintenancePriorState> {
  const target = await historyTarget(scope, 'read');
  return getCoreStorageClient(scope.dataRoot).read(
    target,
    knowledgeLearningReadOperations.ops.maintenanceState,
    { owner: scope.owner, caller: scope.caller, threadId, currentTurnId, sourceId },
    { signal: scope.signal }
  );
}

/** Reads the oldest-first bounded conversation learning batch off-Main. */
export async function readConversationLearningBatch(
  scope: WorkspaceHistoryScope,
  input: Omit<LearningBatchInput, keyof HistoryRequest | 'scan'>
): Promise<LearningBatchResult> {
  const target = await historyTarget(scope, 'read');
  let scan: z.infer<typeof LearningScanSchema> | undefined;
  for (;;) {
    const result: LearningPage = await getCoreStorageClient(scope.dataRoot).read(
      target,
      knowledgeLearningReadOperations.ops.learningBatch,
      { owner: scope.owner, caller: scope.caller, ...input, scan },
      { signal: scope.signal }
    );
    if (!('scan' in result)) return result;
    scan = result.scan;
  }
}
