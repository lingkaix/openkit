import type { SubmitTurnFeedbackRequest, TurnFeedbackResponse } from '@openkit/app-api-schemas';
import {
  type ActorRef,
  ActorRefSchema,
  RequestIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type EarlierRequest,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageWriteContext,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import {
  assertAggregateSchemaVersion,
  decodePrincipalColumns,
  encodePrincipalColumns,
  validateExtensionsJson,
} from '../storage/retained-format-codec.js';
import {
  assertActorIsCaller,
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { readThreadRow, readTurnRow } from './history-records.js';
import type { WorkspaceHistoryScope } from './work-history.js';

const FeedbackRatingSchema = z.enum(['good', 'bad']).nullable();

const FeedbackResponseSchema = z.object({
  turnId: TurnIdSchema,
  agentId: z.string().min(1).nullable(),
  rating: FeedbackRatingSchema,
  note: z.string().nullable(),
  createdAt: z.string().min(1),
  history: z.array(
    z.object({
      actor: ActorRefSchema,
      submittedAt: z.string().min(1),
      rating: FeedbackRatingSchema,
      note: z.string().nullable(),
    })
  ),
});

interface RawTurnFeedbackRow {
  readonly turnId: string;
  readonly ordinal: number;
  readonly schemaVersion: number;
  readonly requestId: string | null;
  readonly actorKind: string;
  readonly actorId: string;
  readonly responsibleUserId: string | null;
  readonly submittedAt: string;
  readonly rating: 'good' | 'bad' | null;
  readonly note: string | null;
  readonly extensionsJson: string | null;
}

/** One decoded relational `turn_feedback` submission row. */
export interface DecodedTurnFeedbackRow {
  readonly turnId: string;
  readonly ordinal: number;
  readonly requestId: string | null;
  readonly actor: ActorRef;
  readonly submittedAt: string;
  readonly rating: 'good' | 'bad' | null;
  readonly note: string | null;
}

const FEEDBACK_SELECT = `SELECT
  turn_id AS turnId,
  ordinal,
  schema_version AS schemaVersion,
  request_id AS requestId,
  actor_kind AS actorKind,
  actor_id AS actorId,
  responsible_user_id AS responsibleUserId,
  submitted_at AS submittedAt,
  rating,
  note,
  extensions_json AS extensionsJson
FROM turn_feedback`;

function feedbackIntegrityError(check: string): never {
  throw new StorageOperationRefusalError('recovery_required', {
    owner: 'History',
    check,
    stage: 'validate',
  });
}

function decodeFeedbackRow(row: RawTurnFeedbackRow): DecodedTurnFeedbackRow {
  assertAggregateSchemaVersion(row.schemaVersion, 1);
  validateExtensionsJson(row.extensionsJson, { authority: 'descriptive', owner: 'History' });
  if (row.rating !== null && row.rating !== 'good' && row.rating !== 'bad') {
    feedbackIntegrityError('turn-feedback-rating');
  }
  const actor = decodePrincipalColumns({
    kind: row.actorKind,
    id: row.actorId,
    responsibleUserId: row.responsibleUserId,
  });
  return {
    turnId: row.turnId,
    ordinal: row.ordinal,
    requestId: row.requestId,
    actor,
    submittedAt: row.submittedAt,
    rating: row.rating,
    note: row.note,
  };
}

function readTurnAgentIdInTx(tx: StorageReadTx, turnId: string): string | null | undefined {
  const row = tx.get<{ readonly recordJson: string }>(
    'SELECT record_json AS recordJson FROM control_turns WHERE id = ?',
    turnId
  );
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.recordJson) as { agentId?: unknown };
    return typeof parsed.agentId === 'string' && parsed.agentId.length > 0 ? parsed.agentId : null;
  } catch {
    feedbackIntegrityError('turn-feedback-turn-record');
  }
}

function requireVisibleTurnInTx(
  tx: StorageReadTx,
  workspaceId: string,
  turnId: string,
  caller: StorageCaller
): void {
  const owner = { kind: 'workspace' as const, workspaceId };
  const turn = readTurnRow(tx, owner, turnId);
  if (!turn) {
    throw new StorageOperationRefusalError('not_found', {
      owner: 'History',
      check: 'turn-feedback-turn',
      stage: 'authorize',
    });
  }
  const thread = readThreadRow(tx, owner, turn.turn.threadId);
  if (!thread || !mayReadThreadRecord(thread.thread, caller)) {
    throw new StorageOperationRefusalError('not_found', {
      owner: 'History',
      check: 'turn-feedback-visibility',
      stage: 'authorize',
    });
  }
}

/** Returns true when the migrated `turn_feedback` table is present in this Workspace DB. */
export function hasTurnFeedbackTableInTx(tx: StorageReadTx): boolean {
  return (
    tx.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turn_feedback'`) !==
    undefined
  );
}

/** Verifies every retained `turn_feedback` row and ordinal contiguity per Turn (backup/copy check). */
export function verifyTurnFeedbackTableInTx(tx: StorageReadTx): void {
  const rows = tx.all<RawTurnFeedbackRow>(`${FEEDBACK_SELECT} ORDER BY turn_id ASC, ordinal ASC`);
  let currentTurnId: string | null = null;
  let expectedOrdinal = 0;
  for (const row of rows) {
    const entry = decodeFeedbackRow(row);
    if (entry.turnId !== currentTurnId) {
      if (readTurnAgentIdInTx(tx, entry.turnId) === undefined) {
        feedbackIntegrityError('turn-feedback-dangling-turn');
      }
      currentTurnId = entry.turnId;
      expectedOrdinal = 0;
    }
    if (entry.ordinal !== expectedOrdinal) {
      feedbackIntegrityError('turn-feedback-ordinal-gap');
    }
    expectedOrdinal += 1;
  }
}

/** Lists all decoded `turn_feedback` rows in deterministic `(turn_id, ordinal)` export order. */
export function listTurnFeedbackRowsInTx(tx: StorageReadTx): readonly DecodedTurnFeedbackRow[] {
  return tx
    .all<RawTurnFeedbackRow>(`${FEEDBACK_SELECT} ORDER BY turn_id ASC, ordinal ASC`)
    .map(decodeFeedbackRow);
}

/**
 * Reads the ordered feedback history and current latest rating/note for one Turn directly from
 * `turn_feedback` in Workspace SQLite (S3 §§4.2, 4.5). Agent identity comes from the Turn.
 */
export function readTurnFeedbackInTx(
  tx: StorageReadTx,
  turnId: string
): TurnFeedbackResponse | null {
  const agentId = readTurnAgentIdInTx(tx, turnId);
  if (agentId === undefined) return null;
  const rows = tx.all<RawTurnFeedbackRow>(
    `${FEEDBACK_SELECT} WHERE turn_id = ? ORDER BY ordinal ASC`,
    turnId
  );
  if (rows.length === 0) return null;
  const decoded = rows.map((row, index) => {
    const entry = decodeFeedbackRow(row);
    if (entry.ordinal !== index) feedbackIntegrityError('turn-feedback-ordinal-gap');
    return entry;
  });
  const first = decoded[0]!;
  const last = decoded[decoded.length - 1]!;
  return FeedbackResponseSchema.parse({
    turnId,
    agentId,
    rating: last.rating,
    note: last.note,
    createdAt: first.submittedAt,
    history: decoded.map(({ actor, submittedAt, rating, note }) => ({
      actor,
      submittedAt,
      rating,
      note,
    })),
  });
}

/**
 * Checks `turn_feedback(turn_id, request_id)` on receipt miss or expiry (S3 §4.5, Verdict R1 #4).
 *
 * Compares authenticated actor and exact typed nullable rating and note (never timestamps or
 * display text). Historical rows lacking `request_id` (`request_id IS NULL`) never match a retry
 * and never prove a legacy retry fresh.
 */
export function checkPriorTurnFeedbackInTx(
  tx: StorageReadTx,
  input: {
    readonly turnId: string;
    readonly requestId: string;
    readonly actor: ActorRef;
    readonly rating: 'good' | 'bad' | null;
    readonly note: string | null;
  },
  expired: StoredIdempotencyReceipt | null
): EarlierRequest {
  const row = tx.get<RawTurnFeedbackRow>(
    `${FEEDBACK_SELECT} WHERE turn_id = ? AND request_id = ?`,
    input.turnId,
    input.requestId
  );
  if (row) {
    const existing = decodeFeedbackRow(row);
    const reqCols = encodePrincipalColumns(input.actor);
    const matchesActor =
      row.actorKind === reqCols.kind &&
      row.actorId === reqCols.id &&
      row.responsibleUserId === reqCols.responsibleUserId;
    const matchesInput = existing.rating === input.rating && existing.note === input.note;
    return matchesActor && matchesInput ? { repeats: input.turnId } : 'key-used';
  }
  return expired ? 'unknown' : 'never-happened';
}

/**
 * Appends one authenticated Turn feedback submission into `turn_feedback` in submission order
 * inside the deciding Workspace transaction (S3 §§4.2, 4.5, Verdict R1 #4).
 *
 * - Exact replay of an already-recorded `(turnId, requestId)` with matching actor, nullable
 *   `rating`, and nullable `note` appends nothing and projects the current authorized response
 *   (so a late retry of an earlier `good` never undoes a subsequent clear `null`).
 * - Changed input or actor for the same `(turnId, requestId)` throws `idempotency_key_conflict`.
 * - An expired receipt with no matching row refuses with `recovery_required`.
 */
export function appendTurnFeedbackInTx(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly turnId: string;
    readonly requestId: string;
    readonly actor: ActorRef;
    readonly rating: 'good' | 'bad' | null;
    readonly note: string | null;
    readonly submittedAt: string;
    readonly expiredReceipt?: StoredIdempotencyReceipt | null | undefined;
  }
): { readonly inserted: boolean; readonly response: TurnFeedbackResponse } {
  const requestId = RequestIdSchema.parse(input.requestId);
  const agentId = readTurnAgentIdInTx(tx, input.turnId);
  if (agentId === undefined) {
    throw new StorageOperationRefusalError('not_found', {
      owner: 'History',
      check: 'turn-feedback-turn',
      stage: 'validate',
    });
  }
  const prior = checkPriorTurnFeedbackInTx(
    tx,
    {
      turnId: input.turnId,
      requestId,
      actor: input.actor,
      rating: input.rating,
      note: input.note,
    },
    input.expiredReceipt ?? null
  );
  if (prior === 'unknown') {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'turn-feedback-prior-unknown',
      stage: 'replay',
    });
  }
  if (prior === 'key-used') {
    throw new StorageOperationRefusalError('idempotency_key_conflict', {
      owner: 'History',
      check: 'turn-feedback-conflict',
      stage: 'replay',
    });
  }
  if (typeof prior === 'object') {
    const current = readTurnFeedbackInTx(tx, input.turnId);
    if (!current) feedbackIntegrityError('turn-feedback-replay-missing');
    return { inserted: false, response: current };
  }

  const maxRow = tx.get<{ readonly maxOrdinal: number | null }>(
    'SELECT max(ordinal) AS maxOrdinal FROM turn_feedback WHERE turn_id = ?',
    input.turnId
  );
  const nextOrdinal =
    maxRow?.maxOrdinal === null || maxRow?.maxOrdinal === undefined ? 0 : maxRow.maxOrdinal + 1;
  const actorCols = encodePrincipalColumns(input.actor);
  tx.run(
    `INSERT INTO turn_feedback (
       turn_id, ordinal, schema_version, request_id,
       actor_kind, actor_id, responsible_user_id,
       submitted_at, rating, note, extensions_json
     ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    input.turnId,
    nextOrdinal,
    requestId,
    actorCols.kind,
    actorCols.id,
    actorCols.responsibleUserId,
    input.submittedAt,
    input.rating,
    input.note
  );
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId: input.workspaceId,
      turnId: input.turnId,
      requestId,
      actor: input.actor,
      category: 'command',
      action: 'turn.feedback.submit',
      resource: `turn:${input.turnId}`,
      outcome: 'succeeded',
      summary: `Recorded Turn feedback ordinal ${nextOrdinal}.`,
      now: new Date(input.submittedAt),
    })
  );
  const current = readTurnFeedbackInTx(tx, input.turnId);
  if (!current) feedbackIntegrityError('turn-feedback-readback');
  return { inserted: true, response: current };
}

/**
 * Carries forward later `turn_feedback` submissions from the replaced Workspace into a staged
 * restore copy while requiring exact prefix equality on overlapping `(turn_id, ordinal)` entries
 * (S3 §4.5, Verdict R1 #1/#4).
 */
export function restoreTurnFeedbackInTx(copyTx: StorageWriteTx, replacedTx: StorageReadTx): void {
  const existingRows = new Map<string, RawTurnFeedbackRow>();
  for (const row of copyTx.all<RawTurnFeedbackRow>(
    `${FEEDBACK_SELECT} ORDER BY turn_id ASC, ordinal ASC`
  )) {
    decodeFeedbackRow(row);
    existingRows.set(`${row.turnId}\0${row.ordinal}`, row);
  }
  for (const row of replacedTx.all<RawTurnFeedbackRow>(
    `${FEEDBACK_SELECT} ORDER BY turn_id ASC, ordinal ASC`
  )) {
    decodeFeedbackRow(row);
    const key = `${row.turnId}\0${row.ordinal}`;
    const existing = existingRows.get(key);
    if (existing) {
      if (
        existing.requestId !== row.requestId ||
        existing.actorKind !== row.actorKind ||
        existing.actorId !== row.actorId ||
        existing.responsibleUserId !== row.responsibleUserId ||
        existing.rating !== row.rating ||
        existing.note !== row.note
      ) {
        throw new Error(
          `Restored turn_feedback (${row.turnId}#${row.ordinal}) contradicts replaced history.`
        );
      }
      continue;
    }
    // Carry forward only when the owning Turn exists in the restored database.
    const hasTurn = copyTx.get<{ readonly id: string }>(
      'SELECT id FROM control_turns WHERE id = ?',
      row.turnId
    );
    if (!hasTurn) continue;
    copyTx.run(
      `INSERT INTO turn_feedback (
         turn_id, ordinal, schema_version, request_id,
         actor_kind, actor_id, responsible_user_id,
         submitted_at, rating, note, extensions_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.turnId,
      row.ordinal,
      row.schemaVersion,
      row.requestId,
      row.actorKind,
      row.actorId,
      row.responsibleUserId,
      row.submittedAt,
      row.rating,
      row.note,
      row.extensionsJson
    );
  }
}

const AppendFeedbackInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  turnId: TurnIdSchema,
  requestId: RequestIdSchema,
  rating: z.enum(['good', 'bad']).nullable(),
  note: z.string().nullable(),
  actor: ActorRefSchema,
  caller: z.unknown().transform(parseStorageCaller),
});

const ReadFeedbackInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  turnId: TurnIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
});

type AppendFeedbackInput = z.output<typeof AppendFeedbackInputSchema>;
type ReadFeedbackInput = z.output<typeof ReadFeedbackInputSchema>;

/** Registered History storage operations for relational `turn_feedback` (S3 §§4.5, 5.1). */
export const turnFeedbackOperations = defineOwnerStorageOperations('History', {
  append: {
    kind: 'write',
    op: 'history.feedback.append',
    families: ['workspace'],
    bindSubject: ({ workspaceId }: AppendFeedbackInput) => `workspace:${workspaceId}`,
    validateInput: (payload: unknown): AppendFeedbackInput => {
      const parsed = AppendFeedbackInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'turn-feedback-input',
          stage: 'validate',
        });
      }
      assertActorIsCaller(parsed.data.actor, parsed.data.caller);
      return parsed.data;
    },
    authorize: (ctx: StorageReadContext, input: AppendFeedbackInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => FeedbackResponseSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'turn.feedback',
      keyFromInput: (input: AppendFeedbackInput) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId, turnId: input.turnId },
        semanticInput: {
          actor: encodePrincipalColumns(input.actor),
          rating: input.rating,
          note: input.note,
        },
        responseKind: 'turn',
        responseId: input.turnId,
      }),
      authorizeReplay: (ctx: StorageReadContext, input: AppendFeedbackInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: AppendFeedbackInput,
        expired: StoredIdempotencyReceipt | null
      ) => checkPriorTurnFeedbackInTx(tx, input, expired),
    },
    answer: {
      requested: (_ctx: StorageReadContext, input: AppendFeedbackInput) => input.turnId,
      key: (response: TurnFeedbackResponse) => response.turnId,
      project: (tx: StorageReadTx, input: AppendFeedbackInput) => {
        requireVisibleTurnInTx(tx, input.workspaceId, input.turnId, input.caller);
        const current = readTurnFeedbackInTx(tx, input.turnId);
        if (!current) feedbackIntegrityError('turn-feedback-project-missing');
        return current;
      },
    },
    handler: (ctx: StorageWriteContext, input: AppendFeedbackInput): void => {
      requireVisibleTurnInTx(ctx.tx, input.workspaceId, input.turnId, input.caller);
      appendTurnFeedbackInTx(ctx.tx, {
        workspaceId: input.workspaceId,
        turnId: input.turnId,
        requestId: input.requestId,
        actor: input.actor,
        rating: input.rating,
        note: input.note,
        submittedAt: ctx.now,
      });
    },
  },
  read: {
    kind: 'read',
    op: 'history.feedback.read',
    families: ['workspace'],
    bindSubject: ({ workspaceId }: ReadFeedbackInput) => `workspace:${workspaceId}`,
    validateInput: (payload: unknown): ReadFeedbackInput => {
      const parsed = ReadFeedbackInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'turn-feedback-read',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    authorize: (ctx: StorageReadContext, input: ReadFeedbackInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value === null ? null : FeedbackResponseSchema.parse(value),
    handler: (ctx: StorageReadContext, input: ReadFeedbackInput) => {
      requireVisibleTurnInTx(ctx.tx, input.workspaceId, input.turnId, input.caller);
      return readTurnFeedbackInTx(ctx.tx, input.turnId);
    },
  },
});

/**
 * Adds one authenticated submission to the relational `turn_feedback` table of a visible Turn
 * inside a serialized Workspace storage transaction with required idempotency receipt (S3 §§4.2, 4.5).
 */
export async function submitTurnFeedback(
  scope: WorkspaceHistoryScope,
  turnId: string,
  submission: SubmitTurnFeedbackRequest & { readonly requestId: string },
  actor: ActorRef
): Promise<TurnFeedbackResponse> {
  const target = await workspaceTarget(scope.dataRoot, scope.owner.workspaceId, {
    access: 'write',
    signal: scope.signal,
  });
  try {
    const { value } = await getCoreStorageClient(scope.dataRoot).write(
      target,
      turnFeedbackOperations.ops.append,
      {
        workspaceId: scope.owner.workspaceId,
        turnId,
        requestId: submission.requestId,
        rating: submission.rating,
        note: submission.note,
        actor,
        caller: scope.caller,
      },
      { signal: scope.signal }
    );
    return value;
  } catch (error) {
    if (error instanceof StorageOperationRefusalError && error.code === 'not_found') {
      throw new StoreRecordNotFoundError(`Turn not found: ${turnId}`, { cause: error });
    }
    throw error;
  }
}

/** Reads the relational `turn_feedback` history of one visible Turn off-Main. */
export async function readTurnFeedback(
  scope: WorkspaceHistoryScope,
  turnId: string
): Promise<TurnFeedbackResponse | null> {
  const target = await workspaceTarget(scope.dataRoot, scope.owner.workspaceId, {
    access: 'read',
    signal: scope.signal,
  });
  try {
    return await getCoreStorageClient(scope.dataRoot).read(
      target,
      turnFeedbackOperations.ops.read,
      {
        workspaceId: scope.owner.workspaceId,
        turnId,
        caller: scope.caller,
      },
      { signal: scope.signal }
    );
  } catch (error) {
    if (error instanceof StorageOperationRefusalError && error.code === 'not_found') {
      throw new StoreRecordNotFoundError(`Turn not found: ${turnId}`, { cause: error });
    }
    throw error;
  }
}
