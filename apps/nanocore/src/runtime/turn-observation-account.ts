import { sha256Hex } from '@openkit/protocol/digest';
import { WorkerObservationDataSchema } from '@openkit/worker-protocol';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { ObservationTruncation } from '../storage/work-observation-collection.js';
import { historyIntegrityError } from './history-records.js';
import {
  type AnnouncedContent,
  announcedContent,
  CONTENT_PART_BYTES,
  MissingContentSchema,
  OBSERVATION_ROW_BYTES,
  partRow,
  publicationRow,
  type StoredRecord,
  StoredTurnObservationSchema,
  type TurnObservation,
} from './turn-observation-records.js';

/*
 * How much of its room one Turn has used.
 *
 * The rows that are kept are the only source: the account is one fold over them, so it cannot say
 * anything else than they do. Every amount is what is stored, and never an estimate.
 *
 * An announcement of content takes the room for all of it at once, and exactly that: the rows that will
 * follow have a size that the announcement tells. Only their sequence is not known. Whatever comes
 * between them, the rows that are still to come take the next numbers in some order, so the digits of
 * those numbers count. Therefore content that was let in always fits.
 */

/** The most that one Turn keeps. What comes after it is not kept, and the Turn goes on. */
export const TURN_OBSERVATION_LIMITS = {
  /**
   * Rows, and the receipts that the channel of a Worker writes for what the Worker sends: one for each
   * observation and one for each part.
   */
  units: 4_096,
  /** UTF-8 bytes of the records, without the text of a body that is kept in one. */
  metadata: 8 * 1024 * 1024,
  /** Bytes of bodies and of announced content. Content counts in full from its announcement. */
  bodies: 64 * 1024 * 1024,
  /** The list of calls without an answer, as the last observation of the Turn will show it. */
  calls: 61_440,
} as const;
/** What is left in the last observation of a Turn for everything besides that list. */
const LAST_OBSERVATION_ENVELOPE = OBSERVATION_ROW_BYTES - TURN_OBSERVATION_LIMITS.calls;

export const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The stored bytes of the text of a body, which count as body and not as metadata. */
function textIn({ body }: StoredRecord): number {
  return body && 'representation' in body.reference ? sizeOf(body.reference.body) - 2 : 0;
}

/** The size of a row that is still to come, without the digits of its sequence. */
const sizeToCome = (row: TurnObservation, turnId: string) =>
  sizeOf({ ...row, v: 1, seq: 0, turnId }) - 1;

/** The digits of this many sequences after `last`. */
function digitsAfter(last: number, count: number): number {
  let digits = 0;
  for (let sequence = last + 1; sequence <= last + count; sequence += 1)
    digits += String(sequence).length;
  return digits;
}

/** Whether the channel of a Worker writes a receipt when this row is written. */
const receiptsOf = ({ obs }: TurnObservation) => (obs === 'worker-shim' ? 1 : 0);

/** Content that was announced, while a row or a receipt of it is still to come. */
export interface OpenContent {
  readonly observation: TurnObservation;
  readonly content: AnnouncedContent;
  /**
   * The sizes of the rows of its parts and of its end, without the digits of their sequences. Content
   * with more parts than a Turn has units never fits, so the sizes of those are not here.
   */
  readonly partSizes: readonly number[];
  readonly endSize: number;
  /** The parts that are kept, and their bytes. */
  parts: number;
  bytes: number;
  hasEnded: boolean;
  /** Whether its observer said that it sends no more of it. */
  isAbandoned: boolean;
}

/** A call without an answer, as the last observation of its Turn will name it. */
interface OpenCall {
  readonly corr: string;
  readonly type: string;
  readonly name: string | null;
  readonly ts: string;
}

const MODEL_ANSWERS = ['done', 'error', 'interrupted', 'truncated', 'failed'];
const TOOL_ENDS = ['completed', 'failed', 'interrupted', 'closed'];
const TOOL_STARTS = ['started', 'running', 'updated'];

/** The call that an observation opens, or ends with null. Most observations do neither. */
function callOf({ corr, id, parent, payload, ts, type }: TurnObservation): {
  readonly key: string;
  readonly call: OpenCall | null;
} | null {
  if (type === 'model.observed' && corr) {
    if (payload.direction === 'request')
      return { key: JSON.stringify([type, corr, id]), call: { corr, type, name: null, ts } };
    return parent && MODEL_ANSWERS.includes(String(payload.event))
      ? { key: JSON.stringify([type, corr, parent]), call: null }
      : null;
  }
  if (type !== 'runtime.observed') return null;
  const fact = WorkerObservationDataSchema.safeParse(payload).data?.fact;
  if (fact?.kind !== 'tool' || !fact.callRef) return null;
  const name = corr ?? fact.callRef;
  const key = JSON.stringify([type, name]);
  if (TOOL_ENDS.includes(fact.phase ?? '')) return { key, call: null };
  return TOOL_STARTS.includes(fact.phase ?? '')
    ? { key, call: { corr: name, type, name: fact.toolName ?? null, ts } }
    : null;
}

/** Counts the rows of one Turn, in their order. */
export class ObservationAccount {
  /** The last row. */
  sequence = 0;
  lastId = '';
  /** The observations, without the rows that belong to announced content. */
  observations = 0;
  private units = 0;
  private metadata = 0;
  /** With the bytes of all content that was announced, also when it ended as a gap. */
  private bodies = 0;
  private callBytes = 0;
  private readonly calls = new Map<string, OpenCall>();
  private readonly contents = new Map<string, OpenContent>();

  constructor(readonly turnId: string) {}

  /** The content of an observation that is not complete and is no gap yet, or null. */
  openContent(observationId: string): OpenContent | null {
    const open = this.contents.get(observationId);
    return open && !open.hasEnded ? open : null;
  }

  /** The content that neither came in full nor ended. */
  unfinished(): readonly TurnObservation[] {
    return [...this.contents.values()]
      .filter(({ hasEnded }) => !hasEnded)
      .map(({ observation }) => observation);
  }

  /** Counts the next row. `size` is what is stored of it, also what this version does not know. */
  add(record: StoredRecord, size = sizeOf(record)): void {
    if (record.seq !== this.sequence + 1) throw historyIntegrityError('observation-sequence');
    this.sequence = record.seq;
    this.lastId = record.id;
    this.units += 1 + receiptsOf(record);
    this.metadata += size - textIn(record);
    this.bodies += record.body?.byteLength ?? 0;
    const parent = this.contents.get(record.parent ?? '');
    if (record.type.startsWith('capture.')) {
      if (!parent) throw historyIntegrityError('observation-content');
      if (record.type === 'capture.content') {
        parent.parts += 1;
        parent.bytes += Number(record.payload.bytes);
      } else parent.hasEnded = true;
      this.settle(parent);
      return;
    }
    this.observations += 1;
    const content = announcedContent(record);
    if (content) this.announce(record, content);
    if (parent && MissingContentSchema.safeParse(record.payload).success) {
      parent.isAbandoned = true;
      this.settle(parent);
    }
    const change = callOf(record);
    if (!change) return;
    const before = this.calls.get(change.key);
    this.callBytes -= before ? sizeOf(before) : 0;
    this.calls.delete(change.key);
    if (!change.call) return;
    // A call keeps the first time and the first name that it was seen with.
    const call = before
      ? { ...change.call, name: before.name ?? change.call.name, ts: before.ts }
      : change.call;
    this.calls.set(change.key, call);
    this.callBytes += sizeOf(call);
  }

  private announce(observation: StoredRecord, content: AnnouncedContent): void {
    this.bodies += content.bytes;
    const proof = { byteOffset: 0, bytes: 1, sha256: `sha256:${sha256Hex('')}` };
    const now = new Date(0).toISOString();
    this.contents.set(observation.id, {
      observation,
      content,
      partSizes: Array.from(
        { length: Math.min(content.chunkCount, TURN_OBSERVATION_LIMITS.units) },
        (_, index) => sizeToCome(partRow(observation, { ...proof, index }), this.turnId)
      ),
      endSize: sizeToCome(publicationRow(observation, content, now), this.turnId),
      parts: 0,
      bytes: 0,
      hasEnded: false,
      isAbandoned: false,
    });
  }

  /** Forgets content of which nothing is to come. */
  private settle(open: OpenContent): void {
    const { content, hasEnded, isAbandoned, observation, parts } = open;
    // Core can give content up while its Worker still sends the rest, and each part gets a receipt.
    if (hasEnded && (isAbandoned || !receiptsOf(observation) || parts === content.chunkCount))
      this.contents.delete(observation.id);
  }

  /** The parts of content that are still to come. */
  private partsToCome({ content, isAbandoned, parts }: OpenContent): number {
    return isAbandoned ? 0 : content.chunkCount - parts;
  }

  /** The units that are used, and those that announced content will use. */
  private unitsPromised(): number {
    let units = this.units;
    for (const open of this.contents.values()) {
      const parts = this.partsToCome(open);
      units += parts * receiptsOf(open.observation) + (open.hasEnded ? 0 : parts + 1);
    }
    return units;
  }

  /** The metadata that is stored, and that of the rows which are still to come. */
  private metadataPromised(): number {
    let { metadata } = this;
    let rows = 0;
    for (const open of this.contents.values()) {
      if (open.hasEnded) continue;
      const parts = this.partsToCome(open);
      rows += parts + 1;
      metadata += open.endSize;
      for (let index = open.parts; index < open.parts + parts; index += 1)
        metadata += open.partSizes[index]!;
    }
    return metadata + digitsAfter(this.sequence, rows);
  }

  /** Which limit the last observation crosses, or null when the Turn has room for it. */
  crossing(last: StoredRecord): ObservationTruncation['reason'] | null {
    const list = 2 + this.callBytes + Math.max(0, this.calls.size - 1);
    if (
      list > TURN_OBSERVATION_LIMITS.calls ||
      lastObservationEnvelope(this.turnId, last.ts) > LAST_OBSERVATION_ENVELOPE
    )
      return 'unresolved-call-bytes';
    // The number of parts is only claimed, so it is checked before anything is done for each of them.
    if (this.unitsPromised() > TURN_OBSERVATION_LIMITS.units) return 'row-count';
    if (this.metadataPromised() > TURN_OBSERVATION_LIMITS.metadata || this.hasWideRow(last))
      return 'metadata-bytes';
    return this.bodies > TURN_OBSERVATION_LIMITS.bodies ? 'body-bytes' : null;
  }

  /** Whether a row of this observation is larger than a row can be, with the bytes beside it. */
  private hasWideRow(record: StoredRecord): boolean {
    if (sizeOf(record) > OBSERVATION_ROW_BYTES) return true;
    const open = this.contents.get(record.id);
    if (!open) return false;
    const digits = String(TURN_OBSERVATION_LIMITS.units).length;
    const part = Math.max(0, ...open.partSizes) + Math.min(CONTENT_PART_BYTES, open.content.bytes);
    return Math.max(part, open.endSize) + digits > OBSERVATION_ROW_BYTES;
  }
}

/** The size of the last observation of a Turn without its list of calls, with its longest words. */
const lastObservationEnvelope = (turnId: string, lastObservedTs: string) =>
  sizeOf({
    id: `turn.reap:${turnId}`,
    type: 'turn.reap',
    v: 1,
    seq: Number.MAX_SAFE_INTEGER,
    turnId,
    ts: new Date(0).toISOString(),
    obs: 'nanocore',
    payload: {
      reason: 'observation_limit_reached',
      lastObservedTs,
      unresolvedCalls: [],
      inferredBy: 'pending-request-publication',
      truncation: {
        reason: 'unresolved-call-bytes',
        omittedCount: Number.MAX_SAFE_INTEGER,
        firstOmittedSequence: Number.MAX_SAFE_INTEGER,
        lastOmittedSequence: Number.MAX_SAFE_INTEGER,
        tail: 'unknown',
      },
    },
  }) - 2;

/** How many Turns keep their account in memory. Another one is counted again from its rows. */
const ACCOUNTS = 64;
const PAGE_ROWS = 128;
const accounts = new Map<string, ObservationAccount>();

/**
 * The account of one Turn. The one that is in memory counts only when it ends with the row that is the
 * last one now; after a restart, or after a write that was taken back, the rows are counted again.
 */
export function accountOf(tx: StorageReadTx, turnId: string): ObservationAccount {
  const last = tx.get<{ readonly sequence: number; readonly id: string }>(
    'SELECT sequence, id FROM control_work_observations WHERE turn_id = ? ORDER BY sequence DESC LIMIT 1',
    turnId
  );
  const known = accounts.get(turnId);
  accounts.delete(turnId);
  const isCurrent = known?.sequence === (last?.sequence ?? 0) && known.lastId === (last?.id ?? '');
  const account = isCurrent ? known : new ObservationAccount(turnId);
  while (account.sequence < (last?.sequence ?? 0))
    for (const { record_json } of tx.all<{ readonly record_json: string }>(
      `SELECT record_json FROM control_work_observations WHERE turn_id = ? AND sequence > ?
       ORDER BY sequence LIMIT ${PAGE_ROWS}`,
      turnId,
      account.sequence
    ))
      account.add(
        StoredTurnObservationSchema.parse(JSON.parse(record_json)),
        Buffer.byteLength(record_json)
      );
  accounts.set(turnId, account);
  if (accounts.size > ACCOUNTS) accounts.delete(accounts.keys().next().value!);
  return account;
}

/** Drops the account of a Turn from memory. Its rows still tell it. */
export const forgetAccount = (turnId: string): void => void accounts.delete(turnId);
