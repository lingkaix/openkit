import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  type SubmitTurnFeedbackRequest,
  type TurnFeedbackResponse,
  TurnFeedbackResponseSchema,
} from '@openkit/app-api-schemas';
import {
  type ActorRef,
  ActorRefSchema,
  AutomationIdSchema,
  RequestIdSchema,
  readRetainedV1,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { writeFileAtomicAsync } from '../storage/atomic-file-write.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import {
  defineOwnerStorageOperations,
  type EarlierRequest,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageWriteContext,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  assertAggregateSchemaVersion,
  decodePrincipalColumns,
  encodePrincipalColumns,
  validateExtensionsJson,
} from '../storage/retained-format-codec.js';
import {
  assertActorIsCaller,
  authorizeWorkspaceCaller,
  parseStorageCaller,
} from '../storage/storage-caller.js';
import { getTurnMetadata, type WorkspaceHistoryScope } from './work-history.js';

/** Canonical DDL for `turn_feedback` in Workspace SQLite (S3 §§4.2, 4.5). */
export const TURN_FEEDBACK_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS turn_feedback (
  turn_id TEXT NOT NULL REFERENCES control_turns(id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL CHECK (typeof(ordinal) = 'integer' AND ordinal >= 0),
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  request_id TEXT,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'agent', 'automation', 'integration', 'system')),
  actor_id TEXT NOT NULL,
  responsible_user_id TEXT,
  submitted_at TEXT NOT NULL,
  rating TEXT CHECK (rating IS NULL OR rating IN ('good', 'bad')),
  note TEXT,
  extensions_json TEXT,
  PRIMARY KEY (turn_id, ordinal),
  CHECK ((actor_kind = 'user' AND responsible_user_id IS NULL) OR actor_kind <> 'user')
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_feedback_turn_request
  ON turn_feedback(turn_id, request_id)
  WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_turn_feedback_turn_ordinal
  ON turn_feedback(turn_id, ordinal);
`;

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

function decodeFeedbackRow(row: RawTurnFeedbackRow) {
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
  return TurnFeedbackResponseSchema.parse({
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
    validateOutput: (value: unknown) => TurnFeedbackResponseSchema.parse(value),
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
        const current = readTurnFeedbackInTx(tx, input.turnId);
        if (!current) feedbackIntegrityError('turn-feedback-project-missing');
        return current;
      },
    },
    handler: (ctx: StorageWriteContext, input: AppendFeedbackInput): void => {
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
      value === null ? null : TurnFeedbackResponseSchema.parse(value),
    handler: (ctx: StorageReadContext, input: ReadFeedbackInput) =>
      readTurnFeedbackInTx(ctx.tx, input.turnId),
  },
});

// Temporary pre-journal cutover shim while drizzle/workspace is held by C-POLICY-BUILD (1054);
// deleted immediately when drizzle/workspace migration adds `turn_feedback`.
const StoredFeedbackActorV1Schema = z.union([
  z.object({ kind: z.literal('user'), id: UserIdSchema }).strict(),
  z
    .object({
      kind: z.enum(['agent', 'integration', 'system']),
      id: z.string().min(1),
      responsibleUserId: UserIdSchema.nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('automation'),
      id: AutomationIdSchema,
      responsibleUserId: UserIdSchema.nullable(),
    })
    .strict(),
]);
const StoredFeedbackRatingV1Schema = z.enum(['good', 'bad']).nullable();
const StoredTurnFeedbackV1Schema = z
  .object({
    turnId: TurnIdSchema,
    agentId: z.string().min(1).nullable(),
    rating: StoredFeedbackRatingV1Schema,
    note: z.string().nullable(),
    createdAt: z.string().min(1),
    history: z.array(
      z
        .object({
          actor: StoredFeedbackActorV1Schema,
          submittedAt: z.string().min(1),
          rating: StoredFeedbackRatingV1Schema,
          note: z.string().nullable(),
        })
        .passthrough()
    ),
  })
  .passthrough();

const submissions = new Map<string, Promise<unknown>>();

/**
 * Adds one submission to the feedback of a Turn that the caller may see, and makes it the current one.
 *
 * Every earlier submission stays in the history with its author.
 */
export async function submitTurnFeedback(
  scope: WorkspaceHistoryScope,
  turnId: string,
  { rating, note }: SubmitTurnFeedbackRequest,
  actor: ActorRef
): Promise<TurnFeedbackResponse> {
  const turn = await getTurnMetadata(scope, turnId);
  const path = resolveDataRootPath(
    scope.dataRoot,
    'workspaces',
    scope.owner.workspaceId,
    'threads',
    turn.threadId,
    'turns',
    turn.id,
    'feedback.json'
  );
  const submit = async (): Promise<TurnFeedbackResponse> => {
    const submittedAt = new Date().toISOString();
    const current = (await readFeedback(path, turn.id)) ?? {
      createdAt: submittedAt,
      turnId: turn.id,
      agentId: turn.agentId ?? null,
      history: [],
    };
    const updated = {
      ...current,
      note,
      rating,
      history: [...current.history, { actor, submittedAt, rating, note }],
    };
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomicAsync(path, `${JSON.stringify(writeRetainedV1(updated), null, 2)}\n`);
    return TurnFeedbackResponseSchema.parse(updated);
  };
  const submission = (submissions.get(path) ?? Promise.resolve()).then(submit, submit);
  submissions.set(path, submission);
  try {
    return await submission;
  } finally {
    if (submissions.get(path) === submission) submissions.delete(path);
  }
}

async function readFeedback(path: string, turnId: string) {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const feedback = readRetainedV1(JSON.parse(text), (value) =>
    StoredTurnFeedbackV1Schema.parse(value)
  );
  if (feedback.turnId !== turnId)
    throw new Error('Feedback Turn identity does not match its owner.');
  return feedback;
}
