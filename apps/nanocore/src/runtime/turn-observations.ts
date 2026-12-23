import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import { CONTENT_BODY_LIMITS, contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { mayReadThreadRecord } from '../storage/storage-caller.js';
import {
  type ObservationCutoff,
  ObservationCutoffSchema,
  type ObservationTruncation,
  WORK_OBSERVATION_TRUNCATION_FEATURE,
} from '../storage/work-observation-collection.js';
import { type HistoryReader, readBody } from './history-events.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  historyIntegrityError,
  readThreadRow,
  readTurnRow,
  type TurnRow,
} from './history-records.js';
import { closeTurnIntake, isEndedTurn } from './history-turns.js';
import {
  announcedContent,
  CONTENT_PART_BYTES,
  contentEndId,
  MissingContentSchema,
  type NewTurnObservation,
  OBSERVATION_RECORDS,
  type ObservationRow,
  openObservationRecord,
  readObservationRow,
  type StoredTurnObservation,
  type TurnObservation,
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
  readonly observation: NewTurnObservation;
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
  const observation = TurnObservationSchema.extend({ body: z.string().optional() }).safeParse(
    input?.observation
  );
  if (!observation.success || typeof input.contentRoot !== 'string') {
    return refuse('invalid_request', 'observation');
  }
  return {
    ...parseHistoryRequest(payload),
    contentRoot: input.contentRoot,
    turnId: parseTurnId(payload),
    observation: observation.data,
  };
}

/** The longest id of an observation with content. The rows of its content put theirs behind it. */
const OBSERVATION_ID_WITH_CONTENT = 400;

const ContentPartSchema = z.object({
  observationId: z.string().min(1).max(OBSERVATION_ID_WITH_CONTENT),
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

/** One stored row as a reader gets it. The bytes of a part of announced content are its body, in base64. */
export function shownObservation(row: ObservationRow): StoredTurnObservation {
  const { record, content } = readObservationRow(row);
  const { v: _v, charged: _charged, ...observation } = record;
  return content
    ? { ...observation, content: Buffer.from(content).toString('base64') }
    : observation;
}

/** Reads one kept observation, with a body that is kept beside it. */
export function readKeptObservation(reader: HistoryReader, row: ObservationRow): void {
  const { body } = readObservationRow(row).record;
  if (body) readBody(reader, body);
}

/** Opens the record of one Turn, and says whether the Turn still takes observations. */
function openTurn({ tx, now }: StorageWriteContext, owner: HistoryRequest['owner'], id: string) {
  const turn = readTurnRow(tx, owner, id) ?? refuse('not_found', 'turn');
  const cutoff = readObservationCutoff(turn);
  return {
    turn,
    cutoff,
    record: openObservationRecord(tx, owner, id, now),
    hasEnded: isEndedTurn(turn.state),
    /** Why a new observation is not kept, or null when the Turn takes it. */
    closed: isEndedTurn(turn.state) ? ('ended' as const) : cutoff ? ('full' as const) : null,
  };
}

/** The first observation that a Turn had no room for, or null while its record is complete. */
export function readObservationCutoff({ record, stored }: TurnRow): ObservationCutoff | null {
  const cutoff = ObservationCutoffSchema.optional().safeParse(record.observationCutoff);
  const isDeclared =
    stored.requiredFeatures?.includes(WORK_OBSERVATION_TRUNCATION_FEATURE) === true;
  if (!cutoff.success || isDeclared !== (cutoff.data !== undefined))
    throw historyIntegrityError('observation-cutoff');
  return cutoff.data ?? null;
}

const digestOf = (observation: TurnObservation, text: string | undefined) =>
  sha256CanonicalJson({ observation, body: text === undefined ? null : sha256Hex(text) });

/** Refuses content that no sequence of parts can be. */
function refuseImpossibleContent(observation: TurnObservation): void {
  const content = announcedContent(observation);
  if (!content) return;
  const { bytes, chunkCount, sha256 } = content;
  if (
    observation.id.length > OBSERVATION_ID_WITH_CONTENT ||
    chunkCount > bytes ||
    bytes > chunkCount * CONTENT_PART_BYTES ||
    (bytes === 0 && sha256 !== `sha256:${sha256Hex('')}`)
  )
    refuse('conflict', 'observation-content-impossible');
}

function appendObservation(ctx: StorageWriteContext, input: AppendInput): ObservationIntake {
  const { body: text, ...observation } = input.observation;
  // These rows are the record's own.
  if (observation.type.startsWith('capture.')) refuse('invalid_request', 'observation-type');
  refuseImpossibleContent(observation);
  const { record, turn, cutoff, closed } = openTurn(ctx, input.owner, input.turnId);
  const stored = record.find(observation.id);
  if (stored) {
    const { v: _v, seq: _seq, turnId: _turn, charged: _charged, body, ...rest } = stored;
    const sent = JSON.parse(JSON.stringify(observation));
    const kept = body?.reference.contentDigest;
    if (
      !isDeepStrictEqual(rest, sent) ||
      kept !== (text === undefined ? undefined : `sha256:${sha256Hex(text)}`)
    )
      refuse('conflict', 'observation-changed');
    return 'open';
  }
  if (cutoff?.observationId === observation.id) {
    if (cutoff.digest !== digestOf(observation, text)) refuse('conflict', 'observation-changed');
    return 'full';
  }
  const missing = MissingContentSchema.safeParse(observation.payload);
  const parent = missing.success ? record.find(observation.parent ?? '') : null;
  const announcer = parent && announcedContent(parent) ? parent : null;
  const giveUp = () => {
    if (missing.success && announcer) record.giveUp(announcer, missing.data.content.reason);
  };
  if (closed) {
    // The row that ends announced content has its room, so a closed record still takes the reason.
    if (closed === 'full') giveUp();
    return closed;
  }
  if (missing.success && !announcer) refuse('conflict', 'observation-content-not-announced');
  const reason = record.keep(observation, text, input.contentRoot);
  if (reason) {
    const position = record.countObservations() + 1;
    closeTurnIntake(ctx, turn, {
      observationId: observation.id,
      digest: digestOf(observation, text),
      retainedSequence: record.lastSequence(),
      summary: {
        reason,
        omittedCount: 1,
        firstOmittedSequence: position,
        lastOmittedSequence: position,
        tail: 'unknown',
      },
    });
  }
  giveUp();
  return reason ? 'full' : 'open';
}

/**
 * Keeps one part of the content of an observation. The parts arrive in order, and with the last one
 * the content must be exactly what its observation announced. Only then it counts as published.
 */
function appendContent(ctx: StorageWriteContext, input: AppendContentInput): ObservationIntake {
  const { owner, turnId, observationId, index, byteOffset, data } = input;
  const { record, closed, hasEnded } = openTurn(ctx, owner, turnId);
  const observation = record.find(observationId);
  const content = observation && announcedContent(observation);
  // The Turn had no room for an observation, so it has none for what belongs to it.
  if (!observation) return closed ?? refuse('conflict', 'observation-content-not-announced');
  if (!content || index >= content.chunkCount)
    return refuse('conflict', 'observation-content-not-announced');
  // Nothing more is kept of content that is given up as a whole.
  if (record.find(contentEndId(observationId))?.type === 'capture.unavailable')
    return hasEnded ? 'ended' : 'open';

  const bytes = data === null ? null : Buffer.from(data, 'base64');
  const stored = record.readPart(observationId, index);
  if (stored) {
    if (bytes && stored.byteOffset === byteOffset && stored.content && bytes.equals(stored.content))
      return 'open';
    return refuse('conflict', 'observation-content-changed');
  }
  if (hasEnded) return 'ended';
  if (data === null || !bytes) {
    record.giveUp(observation, 'credential-excluded');
    return 'open';
  }

  const readPart = (at: number) => {
    const part = record.readPart(observationId, at);
    return part?.content
      ? { ...part, content: part.content }
      : refuse('conflict', 'observation-content-order');
  };
  const before = index === 0 ? null : readPart(index - 1);
  if (byteOffset !== (before ? before.byteOffset + before.bytes : 0))
    return refuse('conflict', 'observation-content-order');
  // What is left must fit the parts that are left. For the last part, nothing is left.
  const left = content.bytes - byteOffset - bytes.byteLength;
  const partsLeft = content.chunkCount - index - 1;
  if (left < partsLeft || left > partsLeft * CONTENT_PART_BYTES)
    return refuse('conflict', 'observation-content-different');
  if (partsLeft === 0) {
    const hash = createHash('sha256');
    for (let earlier = 0; earlier < index; earlier += 1) hash.update(readPart(earlier).content);
    if (`sha256:${hash.update(bytes).digest('hex')}` !== content.sha256)
      return refuse('conflict', 'observation-content-different');
  }
  record.keepPart(observation, { index, byteOffset }, bytes);
  if (partsLeft === 0) record.publish(observation, content);
  return 'open';
}

export const turnObservationOperations = defineOwnerStorageOperations('History', {
  append: {
    kind: 'write',
    op: 'history.turn-observation.append',
    families: ['workspace', 'core'],
    // A Workspace that is archiving still lets its running Turns end.
    whileArchiving: true,
    lifecycleObjects: ['Turn'],
    // That its record is full is a fact of the Turn, which stays in its state.
    effects: ({ tx }: StorageReadContext, { owner, turnId }: AppendInput): LifecycleEffect[] => {
      const turn = readTurnRow(tx, owner, turnId);
      const subjectKey = { id: turnId };
      return turn ? [{ object: 'Turn', subjectKey, endsIn: [turn.state], optional: true }] : [];
    },
    validateInput: parseAppend,
    bindSubject: ({ owner }: AppendInput) => historyDbKey(owner),
    // Only Core records what was observed; what a Worker reports passes its own check first.
    authorize: (_ctx: StorageReadContext, { caller }: AppendInput) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    // An observation has its own identity, so a repeated write needs no receipt.
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as ObservationIntake,
    handler: appendObservation,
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
    validateOutput: (value: unknown) => value as (ObservationList & { next: number | null }) | null,
    handler: ({ tx }: StorageReadContext, { owner, caller, turnId, after }: ListInput) => {
      const turn = readTurnRow(tx, owner, turnId);
      const thread = turn && readThreadRow(tx, owner, turn.turn.threadId);
      if (!thread || !mayReadThreadRecord(thread.thread, caller)) return null;
      const truncation = readObservationCutoff(turn)?.summary ?? null;
      const observations: StoredTurnObservation[] = [];
      let bytes = 0;
      let next = after;
      for (;;) {
        const row = tx.get<ObservationRow>(
          `${OBSERVATION_RECORDS} AND sequence > ? ORDER BY sequence LIMIT 1`,
          turnId,
          next
        );
        if (!row) return { observations, truncation, next: null };
        const observation = shownObservation(row);
        observations.push(observation);
        next = observation.seq;
        bytes += Buffer.byteLength(row.record_json) + (row.content?.byteLength ?? 0);
        if (observations.length >= PAGE_ROWS || bytes >= PAGE_BYTES)
          return { observations, truncation, next };
      }
    },
  },
});

/**
 * Records one thing that was seen during a live Turn. Call it as Core, with `CORE_CALLER` in the scope.
 *
 * Observations never decide work: a Turn that is full or has ended takes nothing new, and the answer
 * says so. A repeat of what is kept is answered like the first time.
 */
export async function recordTurnObservation(
  scope: HistoryScope,
  turnId: string,
  observation: NewTurnObservation
): Promise<ObservationIntake> {
  const { dataRoot, owner, caller, signal } = scope;
  return (
    await getCoreStorageClient(dataRoot).write(
      await historyTarget(scope, 'read'),
      turnObservationOperations.ops.append,
      { owner, caller, contentRoot: contentMount(dataRoot, owner).root, turnId, observation },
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

/** What was seen during one Turn, in order, and what the first omission says when it is incomplete. */
export interface ObservationList {
  readonly observations: readonly StoredTurnObservation[];
  readonly truncation: ObservationTruncation | null;
}

/** Lists what was seen during one Turn, or null when the caller may not see the Turn. */
export async function listTurnObservations(
  scope: HistoryScope,
  turnId: string
): Promise<ObservationList | null> {
  const { dataRoot, owner, caller, signal } = scope;
  const target = await historyTarget(scope, 'read');
  const observations: StoredTurnObservation[] = [];
  for (let after = 0; ; ) {
    const page: (ObservationList & { next: number | null }) | null = await getCoreStorageClient(
      dataRoot
    ).read(
      target,
      turnObservationOperations.ops.list,
      { owner, caller, turnId, after },
      { signal }
    );
    if (!page) return null;
    observations.push(...page.observations);
    // The last page is the newest, so its answer about the omission is too.
    if (page.next === null) return { observations, truncation: page.truncation };
    after = page.next;
  }
}
