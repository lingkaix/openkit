import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  type ContentBody,
  ContentBodySchema,
  contentMount,
  storeContentBody,
} from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { mayReadThreadRecord } from '../storage/storage-caller.js';
import { type HistoryReader, readBody } from './history-events.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import { readThreadRow, readTurnRow } from './history-records.js';
import { isEndedTurn } from './history-turns.js';
import { type HistoryScope, historyTarget } from './work-history.js';

/** The most that one Turn keeps. What comes after it is not kept, and the Turn goes on. */
export const TURN_OBSERVATION_LIMITS = {
  rows: 4_096,
  bytes: 64 * 1024 * 1024,
} as const;

const PAGE_ROWS = 200;
const PAGE_BYTES = 4 * 1024 * 1024;

/** One thing that Core, the model gateway, a Worker or a Host saw during a Turn. */
const TurnObservationSchema = z
  .object({
    /** Names the observation in its Turn. A repeat with the same id and content changes nothing. */
    id: z.string().min(1).max(512),
    type: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/),
    ts: z.iso.datetime(),
    obs: z.enum(['nanocore', 'llm-gateway', 'worker-shim', 'nanohost']),
    /** The observation that this one belongs to, such as the request of a response. */
    parent: z.string().min(1).max(512).optional(),
    /** Joins the observations of one call. */
    corr: z.string().min(1).max(512).optional(),
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();
export type TurnObservation = z.infer<typeof TurnObservationSchema>;

/** An observation to record. `body` is content that can be too large for a row. */
export type NewTurnObservation = TurnObservation & { readonly body?: string | undefined };

/** An observation as it is kept. */
export type StoredTurnObservation = TurnObservation & {
  readonly seq: number;
  readonly turnId: string;
  readonly body?: ContentBody | undefined;
};

// A newer version may add fields to a record, so an unknown one is not an error.
const StoredTurnObservationSchema = z.object({
  ...TurnObservationSchema.shape,
  v: z.literal(1),
  seq: z.number().int().positive(),
  turnId: z.string().min(1),
  body: ContentBodySchema.optional(),
  /** Bytes that the Turn keeps, up to and with this observation. */
  keptBytes: z.number().int().nonnegative(),
});

/** Whether the Turn still takes observations, and if not, why. */
export type ObservationIntake = 'open' | 'full' | 'ended';

interface AppendInput extends HistoryRequest {
  readonly contentRoot: string;
  readonly turnId: string;
  readonly observations: readonly NewTurnObservation[];
}

interface ListInput extends HistoryRequest {
  readonly turnId: string;
  readonly after: number;
}

function refuse(code: 'invalid_request' | 'not_found' | 'conflict', check: string): never {
  throw new StorageOperationRefusalError(code, { owner: 'History', check });
}

function parseTurnId(payload: unknown): string {
  const { turnId } = (payload ?? {}) as { turnId?: unknown };
  return typeof turnId === 'string' && turnId ? turnId : refuse('invalid_request', 'turn');
}

function parseAppend(payload: unknown): AppendInput {
  const input = payload as Partial<AppendInput>;
  const observations = z
    .array(TurnObservationSchema.extend({ body: z.string().optional() }))
    .safeParse(input?.observations);
  if (!observations.success || typeof input.contentRoot !== 'string') {
    return refuse('invalid_request', 'observation');
  }
  return {
    ...parseHistoryRequest(payload),
    contentRoot: input.contentRoot,
    turnId: parseTurnId(payload),
    observations: observations.data,
  };
}

/** Reads one kept observation, with a body that is kept beside it. */
export function readKeptObservation(reader: HistoryReader, recordJson: string): void {
  const { body } = StoredTurnObservationSchema.parse(JSON.parse(recordJson));
  if (body) readBody(reader, body);
}

const RECORD_COLUMNS =
  'SELECT record_json AS json FROM control_work_observations WHERE turn_id = ?';

function readRecord(tx: StorageReadTx, where: string, ...parameters: (string | number)[]) {
  const row = tx.get<{ readonly json: string }>(`${RECORD_COLUMNS} ${where}`, ...parameters);
  return row ? StoredTurnObservationSchema.parse(JSON.parse(row.json)) : null;
}

/** Id of the row that says that a Turn kept no more. It is always the last one. */
const FULL_ID = 'capture:full';

function appendObservations(ctx: StorageWriteContext, input: AppendInput): ObservationIntake {
  const { tx } = ctx;
  const { owner, turnId } = input;
  const turn = readTurnRow(tx, owner, turnId) ?? refuse('not_found', 'turn');
  if (isEndedTurn(turn.state)) return 'ended';
  let last = readRecord(tx, 'ORDER BY sequence DESC LIMIT 1', turnId);
  const insert = (observation: TurnObservation, body: ContentBody | undefined, bytes: number) => {
    const record = {
      ...observation,
      v: 1 as const,
      seq: (last?.seq ?? 0) + 1,
      turnId,
      ...(body ? { body } : {}),
      keptBytes: (last?.keptBytes ?? 0) + bytes,
    };
    tx.run(
      `INSERT INTO control_work_observations (turn_id, sequence, id, schema_version, record_json)
       VALUES (?, ?, ?, 1, ?)`,
      turnId,
      record.seq,
      record.id,
      JSON.stringify(record)
    );
    last = record;
  };
  for (const { body: text, ...observation } of input.observations) {
    if (last?.id === FULL_ID) return 'full';
    const bytes = Buffer.byteLength(JSON.stringify(observation)) + Buffer.byteLength(text ?? '');
    const stored = readRecord(tx, 'AND id = ?', turnId, observation.id);
    if (
      !stored &&
      // One row stays free for the note that the Turn is full.
      ((last?.seq ?? 0) + 1 >= TURN_OBSERVATION_LIMITS.rows ||
        (last?.keptBytes ?? 0) + bytes > TURN_OBSERVATION_LIMITS.bytes)
    ) {
      insert(
        {
          id: FULL_ID,
          type: 'capture.unavailable',
          ts: ctx.now,
          obs: 'nanocore',
          payload: { reason: 'truncated' },
        },
        undefined,
        0
      );
      return 'full';
    }
    const body = text === undefined ? undefined : storeContentBody(input.contentRoot, owner, text);
    if (!stored) {
      insert(observation, body, bytes);
      continue;
    }
    const { v: _v, seq: _seq, turnId: _turn, keptBytes: _kept, body: storedBody, ...rest } = stored;
    const sent = JSON.parse(JSON.stringify(observation));
    if (!isDeepStrictEqual(rest, sent) || !isDeepStrictEqual(storedBody, body)) {
      refuse('conflict', 'observation-changed');
    }
  }
  return 'open';
}

export const turnObservationOperations = defineOwnerStorageOperations('History', {
  append: {
    kind: 'write',
    op: 'history.turn-observation.append',
    families: ['workspace', 'core'],
    validateInput: parseAppend,
    bindSubject: ({ owner }: AppendInput) => historyDbKey(owner),
    // Only Core records what was observed; what a Worker reports passes its own check first.
    authorize: (_ctx: StorageReadContext, { caller }: AppendInput) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    // Each observation has its own identity, so a repeated write needs no receipt.
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as ObservationIntake,
    handler: appendObservations,
  },
  list: {
    kind: 'read',
    op: 'history.turn-observation.list',
    families: ['workspace', 'core'],
    validateInput: (payload: unknown): ListInput => {
      const { after } = payload as { after?: unknown };
      if (typeof after !== 'number') return refuse('invalid_request', 'after');
      return { ...parseHistoryRequest(payload), turnId: parseTurnId(payload), after };
    },
    bindSubject: ({ owner }: ListInput) => historyDbKey(owner),
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) =>
      value as { rows: StoredTurnObservation[]; next: number | null } | null,
    handler: ({ tx }: StorageReadContext, { owner, caller, turnId, after }: ListInput) => {
      const turn = readTurnRow(tx, owner, turnId);
      const thread = turn && readThreadRow(tx, owner, turn.turn.threadId);
      if (!thread || !mayReadThreadRecord(thread.thread, caller)) return null;
      const rows: StoredTurnObservation[] = [];
      let bytes = 0;
      let next = after;
      for (;;) {
        const row = tx.get<{ readonly json: string }>(
          `${RECORD_COLUMNS} AND sequence > ? ORDER BY sequence LIMIT 1`,
          turnId,
          next
        );
        if (!row) return { rows, next: null };
        const {
          v: _v,
          keptBytes: _kept,
          ...observation
        } = StoredTurnObservationSchema.parse(JSON.parse(row.json));
        rows.push(observation);
        next = observation.seq;
        bytes += Buffer.byteLength(row.json);
        if (rows.length >= PAGE_ROWS || bytes >= PAGE_BYTES) return { rows, next };
      }
    },
  },
});

/**
 * Records what was seen during a live Turn. Call it as Core, with `CORE_CALLER` in the scope.
 *
 * Observations never decide work: a Turn that is full or has ended keeps nothing more, and the
 * answer says so. A full Turn says it in its last observation.
 */
export async function recordTurnObservations(
  scope: HistoryScope,
  turnId: string,
  observations: readonly NewTurnObservation[]
): Promise<ObservationIntake> {
  const { dataRoot, owner, caller, signal } = scope;
  return (
    await getCoreStorageClient(dataRoot).write(
      await historyTarget(scope, 'write'),
      turnObservationOperations.ops.append,
      { owner, caller, contentRoot: contentMount(dataRoot, owner).root, turnId, observations },
      { signal }
    )
  ).value;
}

/** Lists what was seen during one Turn, in order, or null when the caller may not see the Turn. */
export async function listTurnObservations(
  scope: HistoryScope,
  turnId: string
): Promise<StoredTurnObservation[] | null> {
  const { dataRoot, owner, caller, signal } = scope;
  const target = await historyTarget(scope, 'read');
  const observations: StoredTurnObservation[] = [];
  let after: number | null = 0;
  while (after !== null) {
    const page: { rows: StoredTurnObservation[]; next: number | null } | null =
      await getCoreStorageClient(dataRoot).read(
        target,
        turnObservationOperations.ops.list,
        { owner, caller, turnId, after },
        { signal }
      );
    if (!page) return null;
    observations.push(...page.rows);
    after = page.next;
  }
  return observations;
}
