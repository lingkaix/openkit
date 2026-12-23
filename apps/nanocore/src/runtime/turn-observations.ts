import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  CONTENT_BODY_LIMITS,
  contentMount,
  inlineContentBody,
  readInlineContentBody,
  storeContentBody,
} from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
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
import {
  announcedContent,
  contentEndId,
  contentPartId,
  MissingContentSchema,
  type NewTurnObservation,
  OBSERVATION_RECORDS,
  openObservationRecord,
  type StoredTurnObservation,
  StoredTurnObservationSchema,
  TurnObservationSchema,
} from './turn-observation-records.js';
import { type HistoryScope, historyTarget } from './work-history.js';

export type { StoredTurnObservation } from './turn-observation-records.js';

const PAGE_ROWS = 200;
const PAGE_BYTES = 4 * 1024 * 1024;

/** Whether the Turn still takes observations, and if not, why. */
export type ObservationIntake = 'open' | 'full' | 'ended';

interface AppendInput extends HistoryRequest {
  readonly contentRoot: string;
  readonly turnId: string;
  readonly observations: readonly NewTurnObservation[];
}

interface AppendContentInput extends HistoryRequest {
  readonly turnId: string;
  readonly observationId: string;
  readonly index: number;
  readonly byteOffset: number;
  readonly data: string | null;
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

const ContentPartSchema = z.object({
  observationId: z.string().min(1).max(400),
  index: z.number().int().nonnegative(),
  byteOffset: z.number().int().nonnegative(),
  /** The bytes in base64, or null when Core may not keep them. Then it keeps no part of the content. */
  data: z.base64().min(1).max(CONTENT_BODY_LIMITS.inlineBytes).nullable(),
});
export type ObservationContentPart = z.infer<typeof ContentPartSchema>;

function parseAppendContent(payload: unknown): AppendContentInput {
  const part = ContentPartSchema.safeParse(payload);
  if (!part.success) return refuse('invalid_request', 'observation-content');
  return { ...parseHistoryRequest(payload), turnId: parseTurnId(payload), ...part.data };
}

/** Reads one kept observation, with a body that is kept beside it. */
export function readKeptObservation(reader: HistoryReader, recordJson: string): void {
  const { body } = StoredTurnObservationSchema.parse(JSON.parse(recordJson));
  if (body) readBody(reader, body);
}

/** Opens the record of one Turn, and says whether the Turn has ended. */
function openTurn({ tx, now }: StorageWriteContext, owner: HistoryRequest['owner'], id: string) {
  const turn = readTurnRow(tx, owner, id) ?? refuse('not_found', 'turn');
  return { record: openObservationRecord(tx, id, now), hasEnded: isEndedTurn(turn.state) };
}

/** Why a new observation is not kept, or null when the Turn takes it. */
function closedIntake({ record, hasEnded }: ReturnType<typeof openTurn>): 'ended' | 'full' | null {
  return hasEnded ? 'ended' : record.isFull() ? 'full' : null;
}

function appendObservations(ctx: StorageWriteContext, input: AppendInput): ObservationIntake {
  const { owner } = input;
  const turn = openTurn(ctx, owner, input.turnId);
  const { record } = turn;
  for (const { body: text, ...observation } of input.observations) {
    const store = () =>
      text === undefined ? undefined : storeContentBody(input.contentRoot, owner, text);
    const stored = record.find(observation.id);
    if (stored) {
      const { v: _v, seq: _seq, turnId: _turn, charged: _charged, body, ...rest } = stored;
      const sent = JSON.parse(JSON.stringify(observation));
      if (!isDeepStrictEqual(rest, sent) || !isDeepStrictEqual(body, store()))
        refuse('conflict', 'observation-changed');
      continue;
    }
    const closed = closedIntake(turn);
    if (closed) return closed;
    const missing = MissingContentSchema.safeParse(observation.payload);
    const announcer = missing.success && record.find(observation.parent ?? '');
    if (missing.success && !(announcer && announcedContent(announcer)))
      refuse('conflict', 'observation-content-not-announced');
    if (!record.keep(observation, text, store)) return 'full';
    if (missing.success && announcer) record.giveUp(announcer, missing.data.content.reason);
  }
  return 'open';
}

/**
 * Keeps one part of the content of an observation. The parts arrive in order, and with the last one
 * the content must be exactly what its observation announced. Only then it counts as published.
 */
function appendContent(ctx: StorageWriteContext, input: AppendContentInput): ObservationIntake {
  const { owner, turnId, observationId, index, byteOffset, data } = input;
  const turn = openTurn(ctx, owner, turnId);
  const { record } = turn;
  const observation = record.find(observationId);
  const content = observation && announcedContent(observation);
  // The Turn had no room for an observation, so it has none for what belongs to it.
  if (!observation) {
    return closedIntake(turn) ?? refuse('conflict', 'observation-content-not-announced');
  }
  if (!content || index >= content.chunkCount)
    return refuse('conflict', 'observation-content-not-announced');
  // Nothing more is kept of content that is given up as a whole.
  if (record.find(contentEndId(observationId))?.type === 'capture.unavailable')
    return turn.hasEnded ? 'ended' : 'open';

  const body = data === null ? undefined : inlineContentBody(owner, data);
  const stored = record.find(contentPartId(observationId, index));
  if (stored) {
    if (stored.payload.byteOffset === byteOffset && isDeepStrictEqual(stored.body, body))
      return 'open';
    return refuse('conflict', 'observation-content-changed');
  }
  if (turn.hasEnded) return 'ended';
  if (data === null) {
    record.giveUp(observation, 'credential-excluded');
    return 'open';
  }

  const readPart = (at: number) => {
    const part = record.find(contentPartId(observationId, at));
    const text = part?.body && readInlineContentBody(owner, part.body);
    if (!part || text === undefined) return refuse('conflict', 'observation-content-order');
    return { start: Number(part.payload.byteOffset), bytes: Buffer.from(text, 'base64') };
  };
  const bytes = Buffer.from(data, 'base64');
  const before = index === 0 ? null : readPart(index - 1);
  if (byteOffset !== (before ? before.start + before.bytes.byteLength : 0))
    return refuse('conflict', 'observation-content-order');
  if (index === content.chunkCount - 1) {
    const hash = createHash('sha256');
    for (let earlier = 0; earlier < index; earlier += 1) hash.update(readPart(earlier).bytes);
    hash.update(bytes);
    if (
      byteOffset + bytes.byteLength !== content.bytes ||
      `sha256:${hash.digest('hex')}` !== content.sha256
    )
      return refuse('conflict', 'observation-content-different');
  }
  record.keepPart(observation, { index, byteOffset }, body);
  if (index === content.chunkCount - 1) record.publish(observation, content);
  return 'open';
}

export const turnObservationOperations = defineOwnerStorageOperations('History', {
  append: {
    kind: 'write',
    op: 'history.turn-observation.append',
    families: ['workspace', 'core'],
    // A Workspace that is archiving still lets its running Turns end.
    whileArchiving: true,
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
  appendContent: {
    kind: 'write',
    op: 'history.turn-observation.append-content',
    families: ['workspace', 'core'],
    whileArchiving: true,
    validateInput: parseAppendContent,
    bindSubject: ({ owner }: AppendContentInput) => historyDbKey(owner),
    authorize: (_ctx: StorageReadContext, { caller }: AppendContentInput) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as ObservationIntake,
    handler: appendContent,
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
          `${OBSERVATION_RECORDS} AND sequence > ? ORDER BY sequence LIMIT 1`,
          turnId,
          next
        );
        if (!row) return { rows, next: null };
        const {
          v: _v,
          charged: _charged,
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
 * Observations never decide work: a Turn that is full or has ended takes nothing new, and the answer
 * says so. A repeat of what is kept is answered like the first time.
 */
export async function recordTurnObservations(
  scope: HistoryScope,
  turnId: string,
  observations: readonly NewTurnObservation[]
): Promise<ObservationIntake> {
  const { dataRoot, owner, caller, signal } = scope;
  return (
    await getCoreStorageClient(dataRoot).write(
      await historyTarget(scope, 'read'),
      turnObservationOperations.ops.append,
      { owner, caller, contentRoot: contentMount(dataRoot, owner).root, turnId, observations },
      { signal }
    )
  ).value;
}

/** Keeps one part of the content that an earlier observation of a live Turn announced. */
export async function recordObservationContent(
  scope: HistoryScope,
  turnId: string,
  part: ObservationContentPart
): Promise<ObservationIntake> {
  const { dataRoot, owner, caller, signal } = scope;
  return (
    await getCoreStorageClient(dataRoot).write(
      await historyTarget(scope, 'read'),
      turnObservationOperations.ops.appendContent,
      { owner, caller, turnId, ...part },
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
