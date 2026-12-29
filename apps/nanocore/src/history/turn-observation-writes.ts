import { sha256Hex } from '@openkit/protocol/digest';
import {
  CONTENT_BODY_LIMITS,
  type ContentBody,
  type ContentOwner,
  fileContentBody,
  inlineContentBody,
  storeContentFile,
} from '../storage/content-body.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import {
  accountOf,
  forgetAccount,
  sizeOf,
  TURN_OBSERVATION_LIMITS,
} from './turn-observation-account.js';
import {
  type AnnouncedContent,
  contentEndId,
  contentPartId,
  gapRow,
  OBSERVATION_ROW_BYTES,
  type ObservationRow,
  partRow,
  publicationRow,
  readObservationRow,
  type StoredRecord,
  type TurnObservation,
} from './turn-observation-records.js';
import type { ObservationTruncation } from './work-observation-collection.js';

/*
 * Writes the record of what was seen during one Turn.
 *
 * Its room is limited, and running out of it stops no work. The first observation that does not fit
 * closes the record, and the Turn says so (`closeTurnIntake`). It leaves nothing behind, and neither
 * does what comes after it. Content that was announced before still arrives, or ends as a gap: its room
 * was taken with its announcement (`turn-observation-account.ts`).
 */

/** The observation that a Turn has no room for. */
export interface Crossing {
  readonly reason: ObservationTruncation['reason'];
  /** Its place among the observations, without the rows that belong to announced content. */
  readonly position: number;
  /** The last row that was kept before it. */
  readonly retainedSequence: number;
}

/** Opens the record of one Turn for more. The caller decides whether the Turn still takes it. */
export function openObservationRecord(
  tx: StorageReadTx & StorageWriteTx,
  owner: ContentOwner,
  turnId: string,
  now: string
) {
  const read = (id: string) => {
    const row = tx.get<ObservationRow>(
      'SELECT record_json, content FROM control_work_observations WHERE turn_id = ? AND id = ?',
      turnId,
      id
    );
    return row ? readObservationRow(row) : null;
  };
  const account = () => accountOf(tx, turnId);

  function insert(record: StoredRecord, content: Uint8Array | null = null): void {
    tx.run(
      `INSERT INTO control_work_observations (turn_id, sequence, id, schema_version, record_json, content)
       VALUES (?, ?, ?, 1, ?, ?)`,
      turnId,
      record.seq,
      record.id,
      JSON.stringify(record),
      content
    );
  }
  /** Adds a row whose room was taken with the announcement of its content. */
  function addPromised(row: TurnObservation, content?: Uint8Array): void {
    const counted = account();
    const record = { ...row, v: 1 as const, seq: counted.sequence + 1, turnId };
    counted.add(record);
    insert(record, content);
  }

  const record = {
    find: (id: string) => read(id)?.record ?? null,
    /** Content that was announced and has not ended, or null. */
    openContent: (observationId: string) => account().openContent(observationId),
    /** Keeps a new observation, or keeps nothing and answers which limit it crosses. */
    keep(
      observation: TurnObservation,
      text: string | undefined,
      contentRoot: string
    ): Crossing | null {
      const counted = account();
      const retainedSequence = counted.sequence;
      if (Buffer.byteLength(observation.ts) > TURN_OBSERVATION_LIMITS.timestamp) {
        return {
          reason: 'unresolved-call-bytes',
          position: counted.observations + 1,
          retainedSequence,
        };
      }
      const rowWith = (body?: ContentBody): StoredRecord => ({
        ...observation,
        v: 1,
        seq: retainedSequence + 1,
        turnId,
        ...(body ? { body } : {}),
      });
      let row = rowWith();
      let isFile = false;
      if (text !== undefined) {
        isFile = Buffer.byteLength(text) > CONTENT_BODY_LIMITS.inlineBytes;
        if (!isFile) row = rowWith(inlineContentBody(owner, text));
        isFile ||= sizeOf(row) > OBSERVATION_ROW_BYTES;
        if (isFile) row = rowWith(fileContentBody(owner, text));
      }
      counted.add(row);
      const reason = counted.crossing(row);
      if (reason) {
        forgetAccount(turnId);
        return { reason, position: counted.observations, retainedSequence };
      }
      if (isFile) storeContentFile(contentRoot, text!);
      insert(row);
      const open = counted.openContent(observation.id);
      if (open?.content.chunkCount === 0) record.publish(observation, open.content);
      return null;
    },
    /** Keeps the next part of announced content. */
    keepPart(
      observation: TurnObservation,
      { index, byteOffset }: { readonly index: number; readonly byteOffset: number },
      bytes: Uint8Array
    ): void {
      const sha256 = `sha256:${sha256Hex(bytes)}`;
      addPromised(
        partRow(observation, { index, byteOffset, bytes: bytes.byteLength, sha256 }),
        bytes
      );
    },
    /** One kept part of announced content, or null. Its bytes are gone when the content is a gap. */
    readPart(observationId: string, index: number) {
      const row = read(contentPartId(observationId, index));
      return row?.part ? { ...row.part, content: row.content } : null;
    },
    /** Whether the content of an observation came in full. */
    isPublished: (observationId: string) =>
      read(contentEndId(observationId))?.record.type === 'capture.published',
    /** Ends announced content that is complete and proved. Its parts can be read from now on. */
    publish(observation: TurnObservation, content: AnnouncedContent): void {
      addPromised(publicationRow(observation, content, now));
    },
    /**
     * Ends announced content that will never be complete, unless it has ended. Its bytes are removed.
     * The room of what will not come is free again; the bytes count as announced.
     */
    giveUp(observation: TurnObservation, reason: string): void {
      const open = account().openContent(observation.id);
      if (!open) return;
      for (let index = 0; index < open.parts; index += 1)
        tx.run(
          'UPDATE control_work_observations SET content = NULL WHERE turn_id = ? AND id = ?',
          turnId,
          contentPartId(observation.id, index)
        );
      addPromised(gapRow(observation, reason, now));
    },
  };
  return record;
}

/** Ends the record of a Turn that ends: content that did not arrive in full is a gap from now on. */
export function closeTurnObservations(
  tx: StorageReadTx & StorageWriteTx,
  owner: ContentOwner,
  turnId: string,
  now: string
): void {
  const record = openObservationRecord(tx, owner, turnId, now);
  for (const observation of accountOf(tx, turnId).unfinished())
    record.giveUp(observation, 'capture-failed');
  forgetAccount(turnId);
}
