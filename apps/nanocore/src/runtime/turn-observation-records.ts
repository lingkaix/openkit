import { z } from 'zod';
import {
  CONTENT_BODY_LIMITS,
  type ContentBody,
  ContentBodySchema,
  type ContentOwner,
  fileContentBody,
  inlineContentBody,
  readInlineContentBody,
  storeContentFile,
} from '../storage/content-body.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { ObservationTruncation } from '../storage/work-observation-collection.js';

/*
 * The record of what was seen during one Turn.
 *
 * Its room is limited, and running out of it stops no work. An observation that announces content
 * takes the room for all of it at once: for each part, and for the row that ends it. So content that
 * was let in always fits, and what does not fit leaves nothing behind. The first observation that does
 * not fit closes the record, and the Turn says so (`closeTurnIntake`).
 *
 * Announced content ends once. Either it was published, which means that all of it is here and is what
 * was announced, or a gap says why it is not.
 */

/** The most that one Turn keeps. What comes after it is not kept, and the Turn goes on. */
export const TURN_OBSERVATION_LIMITS = {
  /** Observations, and the parts and endings of the content that they announce. */
  rows: 4_096,
  /** Stored records without the text of their bodies. */
  metadata: 8 * 1024 * 1024,
  bodies: 64 * 1024 * 1024,
} as const;
/** The most that one stored record takes, with a body that is kept in it. */
export const OBSERVATION_ROW_BYTES = 65_536;
/** Base64 text in one row. A larger part takes two rows. Each holds whole groups of four characters. */
const PIECE_CHARACTERS = 32_768;
const PIECE_BYTES = (PIECE_CHARACTERS / 4) * 3;
/** The most bytes that one part of announced content holds. */
export const CONTENT_PART_BYTES = (CONTENT_BODY_LIMITS.inlineBytes / 4) * 3;

/** One thing that Core, the model gateway, a Worker or a Host saw during a Turn. */
export const TurnObservationSchema = z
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

const chargedAmount = z.number().int().nonnegative();
// A newer version may add fields to a record, so an unknown one is not an error.
export const StoredTurnObservationSchema = z.object({
  ...TurnObservationSchema.shape,
  v: z.literal(1),
  seq: z.number().int().positive(),
  turnId: z.string().min(1),
  body: ContentBodySchema.optional(),
  /** Room that the Turn has used or promised, up to and with this observation. */
  charged: z
    .object({ rows: chargedAmount, metadata: chargedAmount, bodies: chargedAmount })
    // A record of an earlier release does not have it.
    .default({ rows: 0, metadata: 0, bodies: 0 }),
});
type StoredRecord = z.infer<typeof StoredTurnObservationSchema>;

/** The kept observations of one Turn. */
export const OBSERVATION_RECORDS =
  'SELECT record_json AS json FROM control_work_observations WHERE turn_id = ?';

const AnnouncedContentSchema = z.object({
  content: z.object({
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    chunkCount: z.number().int().nonnegative(),
  }),
});
type AnnouncedContent = z.infer<typeof AnnouncedContentSchema>['content'];

/** What an observation says about the content that follows it, or null when none follows. */
export function announcedContent({ payload }: TurnObservation): AnnouncedContent | null {
  return AnnouncedContentSchema.safeParse(payload).data?.content ?? null;
}

/** An observer that will not send the content which its parent announced. */
export const MissingContentSchema = z.object({
  content: z.object({
    state: z.literal('unavailable'),
    reason: z.string().min(1).max(64),
    expectedObservationId: z.string().min(1),
  }),
});

export const contentPartId = (observationId: string, index: number) =>
  `${observationId}/content/${index}`;
/** The row that says how the content of an observation ended. */
export const contentEndId = (observationId: string) => `${observationId}/content/end`;

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The size of a record without the text of its body. That text counts as a body. */
function metadataSize(record: StoredRecord): number {
  const { body } = record;
  if (!body || !('representation' in body.reference)) return size(record);
  return size({ ...record, body: { ...body, reference: { ...body.reference, body: '' } } });
}

type Charge = StoredRecord['charged'];
const NOTHING: Charge = { rows: 0, metadata: 0, bodies: 0 };

/** Opens the record of one Turn for more. The caller decides whether the Turn still takes it. */
export function openObservationRecord(
  tx: StorageReadTx & StorageWriteTx,
  owner: ContentOwner,
  turnId: string,
  now: string
) {
  const read = (where: string, ...parameters: string[]): StoredRecord | null => {
    const row = tx.get<{ readonly json: string }>(
      `${OBSERVATION_RECORDS} ${where}`,
      turnId,
      ...parameters
    );
    return row ? StoredTurnObservationSchema.parse(JSON.parse(row.json)) : null;
  };
  const find = (id: string) => read('AND id = ?', id);
  let last = read('ORDER BY sequence DESC LIMIT 1');

  /**
   * The next row. `promised` is the room that an observation takes besides its own row, or null for a
   * row whose room was taken before.
   */
  function next(
    observation: TurnObservation,
    body: ContentBody | undefined,
    promised: Charge | null
  ): StoredRecord {
    const taken = last?.charged ?? NOTHING;
    for (let own = 0; ; ) {
      const record: StoredRecord = {
        ...observation,
        v: 1,
        seq: (last?.seq ?? 0) + 1,
        turnId,
        ...(body ? { body } : {}),
        charged: promised
          ? {
              rows: taken.rows + promised.rows + 1,
              metadata: taken.metadata + promised.metadata + own,
              bodies: taken.bodies + promised.bodies + (body?.byteLength ?? 0),
            }
          : taken,
      };
      // The record holds the total that its own size is part of, so a longer total can add a digit.
      const bytes = metadataSize(record);
      if (!promised || bytes === own) return record;
      own = bytes;
    }
  }

  function insert(record: StoredRecord): void {
    tx.run(
      `INSERT INTO control_work_observations (turn_id, sequence, id, schema_version, record_json)
       VALUES (?, ?, ?, 1, ?)`,
      turnId,
      record.seq,
      record.id,
      JSON.stringify(record)
    );
    last = record;
  }

  const pieceOf = (
    { id, ts, obs }: TurnObservation,
    place: { readonly index: number; readonly byteOffset: number },
    isSecond: boolean
  ): TurnObservation => ({
    id: isSecond ? `${contentPartId(id, place.index)}/2` : contentPartId(id, place.index),
    type: 'capture.content',
    ts,
    obs,
    parent: id,
    payload: { index: place.index, byteOffset: place.byteOffset, encoding: 'base64' },
  });
  const endOf = (
    { id }: TurnObservation,
    type: 'capture.published' | 'capture.unavailable',
    payload: TurnObservation['payload']
  ): TurnObservation => ({
    id: contentEndId(id),
    type,
    ts: now,
    obs: 'nanocore',
    parent: id,
    payload,
  });

  /** The room for the content that an observation announces. No row of it can need more. */
  function promisedFor(observation: TurnObservation): Charge {
    const content = announcedContent(observation);
    if (!content) return NOTHING;
    const { bytes, chunkCount } = content;
    const largest = (row: TurnObservation, body?: ContentBody) =>
      metadataSize({
        ...row,
        v: 1,
        seq: 2 * TURN_OBSERVATION_LIMITS.rows,
        turnId,
        ...(body ? { body } : {}),
        charged: { ...TURN_OBSERVATION_LIMITS },
      });
    const piece = largest(pieceOf(observation, { index: chunkCount, byteOffset: bytes }, true), {
      ...inlineContentBody(owner, ''),
      byteLength: PIECE_CHARACTERS,
    });
    // Nobody knows yet how large each part will be. This is the most rows that such parts can need: a
    // part takes a second row when it is larger than one piece, and every other part has a byte.
    const seconds = Math.min(chunkCount, Math.floor((bytes - chunkCount) / PIECE_BYTES));
    const pieces = chunkCount === 0 ? 0 : chunkCount + seconds;
    return {
      rows: pieces + 1,
      metadata: pieces * piece + largest(endOf(observation, 'capture.published', content)),
      bodies: bytes,
    };
  }

  const record = {
    find,
    /** How many observations are kept, without the rows that belong to announced content. */
    countObservations: (): number =>
      tx.get<{ readonly count: number }>(
        `SELECT count(*) AS count FROM control_work_observations
         WHERE turn_id = ? AND json_extract(record_json, '$.type') NOT LIKE 'capture.%'`,
        turnId
      )!.count,
    lastSequence: () => last?.seq ?? 0,
    /** Keeps a new observation, or keeps nothing and answers which limit it crosses. */
    keep(
      observation: TurnObservation,
      text: string | undefined,
      contentRoot: string
    ): ObservationTruncation['reason'] | null {
      const promised = promisedFor(observation);
      const inline =
        text === undefined || Buffer.byteLength(text) <= CONTENT_BODY_LIMITS.inlineBytes
          ? next(
              observation,
              text === undefined ? undefined : inlineContentBody(owner, text),
              promised
            )
          : null;
      const isFile = text !== undefined && (!inline || size(inline) > OBSERVATION_ROW_BYTES);
      const row =
        inline && !isFile ? inline : next(observation, fileContentBody(owner, text!), promised);
      if (row.charged.rows > TURN_OBSERVATION_LIMITS.rows) return 'row-count';
      if (
        row.charged.metadata > TURN_OBSERVATION_LIMITS.metadata ||
        size(row) > OBSERVATION_ROW_BYTES
      )
        return 'metadata-bytes';
      if (row.charged.bodies > TURN_OBSERVATION_LIMITS.bodies) return 'body-bytes';
      if (isFile) storeContentFile(contentRoot, text!);
      insert(row);
      const content = announcedContent(observation);
      if (content?.chunkCount === 0) record.publish(observation, content);
      return null;
    },
    /** Keeps one part of announced content. Its room was taken when the content was announced. */
    keepPart(
      observation: TurnObservation,
      { index, byteOffset }: { readonly index: number; readonly byteOffset: number },
      data: string
    ): void {
      for (let at = 0; at < data.length; at += PIECE_CHARACTERS) {
        const place = { index, byteOffset: byteOffset + (at / 4) * 3 };
        const body = inlineContentBody(owner, data.slice(at, at + PIECE_CHARACTERS));
        insert(next(pieceOf(observation, place, at > 0), body, null));
      }
    },
    /** One kept part of announced content, or null. */
    readPart(observationId: string, index: number) {
      const first = find(contentPartId(observationId, index));
      if (!first) return null;
      const second = find(`${first.id}/2`);
      const data = [first, second]
        .map((piece) => (piece?.body && readInlineContentBody(owner, piece.body)) ?? '')
        .join('');
      return { byteOffset: Number(first.payload.byteOffset), bytes: Buffer.from(data, 'base64') };
    },
    /** Ends announced content that is complete and proved. */
    publish(observation: TurnObservation, content: AnnouncedContent): void {
      insert(next(endOf(observation, 'capture.published', { ...content }), undefined, null));
    },
    /** Ends announced content that will never be complete. Nothing of it stays readable. */
    giveUp(observation: TurnObservation, reason: string): void {
      if (find(contentEndId(observation.id))) return;
      tx.run(
        `UPDATE control_work_observations SET record_json = json_remove(record_json, '$.body')
         WHERE turn_id = ? AND json_extract(record_json, '$.type') = 'capture.content'
           AND json_extract(record_json, '$.parent') = ?`,
        turnId,
        observation.id
      );
      insert(next(endOf(observation, 'capture.unavailable', { reason }), undefined, null));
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
  const open = tx.all<{ readonly json: string }>(
    `${OBSERVATION_RECORDS}
       AND json_extract(record_json, '$.payload.content.chunkCount') IS NOT NULL
       AND json_extract(record_json, '$.type') <> 'capture.published'
       AND NOT EXISTS (
         SELECT 1 FROM control_work_observations ended
         WHERE ended.turn_id = control_work_observations.turn_id
           AND ended.id = control_work_observations.id || '/content/end'
       )
     ORDER BY sequence`,
    turnId
  );
  if (open.length === 0) return;
  const record = openObservationRecord(tx, owner, turnId, now);
  for (const { json } of open)
    record.giveUp(StoredTurnObservationSchema.parse(JSON.parse(json)), 'capture-failed');
}
