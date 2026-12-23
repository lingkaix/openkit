import { sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import {
  CONTENT_BODY_LIMITS,
  type ContentBody,
  ContentBodySchema,
  type ContentOwner,
  fileContentBody,
  inlineContentBody,
  storeContentFile,
} from '../storage/content-body.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { ObservationTruncation } from '../storage/work-observation-collection.js';
import { historyIntegrityError } from './history-records.js';

/*
 * The record of what was seen during one Turn.
 *
 * Its room is limited, and running out of it stops no work. An observation that announces content
 * takes the room for all of it at once: one row for each part, and one for its end. Every one of these
 * rows costs what the announcement already tells, so content that was let in always fits, and what
 * does not fit leaves nothing behind. The first observation that does not fit closes the record, and
 * the Turn says so (`closeTurnIntake`).
 *
 * Announced content ends once. Either it was published, which means that all of it is here and is what
 * was announced, or a gap says why it is not. The bytes of a part are beside its record, in the column
 * `content` of the row.
 */

/** The most that one Turn keeps. What comes after it is not kept, and the Turn goes on. */
export const TURN_OBSERVATION_LIMITS = {
  /** Observations, and the parts and endings of the content that they announce. */
  rows: 4_096,
  /** What `metadataCharge` counts for each of these rows. */
  metadata: 8 * 1024 * 1024,
  /** Bytes of bodies and of announced content. Content counts in full from its announcement. */
  bodies: 64 * 1024 * 1024,
} as const;
/** The most that one stored record takes, with a body that is kept in it. */
export const OBSERVATION_ROW_BYTES = 65_536;
/** The most bytes that one part of announced content holds. */
export const CONTENT_PART_BYTES = 49_152;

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

/** One part of announced content: its place, and the proof of its bytes while they are kept. */
const ContentPartPayloadSchema = z.object({
  index: z.number().int().nonnegative(),
  byteOffset: z.number().int().nonnegative(),
  bytes: z.number().int().positive(),
  sha256: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
});

/** An observation as it is kept. */
export type StoredTurnObservation = TurnObservation & {
  readonly seq: number;
  readonly turnId: string;
  readonly body?: ContentBody | undefined;
  /** The bytes of one part of announced content, in base64. */
  readonly content?: string | undefined;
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

/** One row of the record. `content` holds the bytes of a part of announced content. */
export interface ObservationRow {
  readonly record_json: string;
  readonly content: Uint8Array | null;
}

/** The kept observations of one Turn. */
export const OBSERVATION_RECORDS =
  'SELECT record_json, content FROM control_work_observations WHERE turn_id = ?';

/** Reads one row, and proves that the bytes beside its record are the ones that the record names. */
export function readObservationRow({ record_json, content }: ObservationRow) {
  const record = StoredTurnObservationSchema.parse(JSON.parse(record_json));
  const part =
    record.type === 'capture.content' ? ContentPartPayloadSchema.parse(record.payload) : null;
  const isProven = content
    ? part?.bytes === content.byteLength && part.sha256 === `sha256:${sha256Hex(content)}`
    : part?.sha256 === undefined;
  if (!isProven) throw historyIntegrityError('observation-content');
  return { record, part, content };
}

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
    reason: z.string().regex(/^[a-z-]{1,64}$/),
    expectedObservationId: z.string().min(1),
  }),
});

export const contentPartId = (observationId: string, index: number) =>
  `${observationId}/content/${index}`;
/** The row that says how the content of an observation ended. */
export const contentEndId = (observationId: string) => `${observationId}/content/end`;

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

type Charge = StoredRecord['charged'];
const EMPTY_DIGEST = `sha256:${sha256Hex('')}`;

/**
 * What one record counts against the metadata of its Turn: its UTF-8 size, without the text of its
 * body. The sequence of a row, its running total, and the place, length and digest of a part count with
 * the most digits that they can have. So a row costs the same whenever it comes, however its content
 * was divided, and after the bytes of a part are gone; and the stored rows never take more.
 */
function metadataCharge(record: StoredRecord): number {
  const { body, type, payload } = record;
  const fixed = {
    ...record,
    seq: 9_999,
    charged: { rows: 9_999, metadata: 99_999_999, bodies: 99_999_999 },
    ...(type === 'capture.content'
      ? {
          payload: {
            ...payload,
            index: 9_999,
            byteOffset: 99_999_999,
            bytes: 99_999,
            sha256: EMPTY_DIGEST,
          },
        }
      : {}),
  };
  if (!body || !('representation' in body.reference)) return size(fixed);
  return size({ ...fixed, body: { ...body, reference: { ...body.reference, body: '' } } });
}

/** Opens the record of one Turn for more. The caller decides whether the Turn still takes it. */
export function openObservationRecord(
  tx: StorageReadTx & StorageWriteTx,
  owner: ContentOwner,
  turnId: string,
  now: string
) {
  const read = (where: string, ...parameters: string[]) => {
    const row = tx.get<ObservationRow>(`${OBSERVATION_RECORDS} ${where}`, turnId, ...parameters);
    return row ? readObservationRow(row) : null;
  };
  const find = (id: string) => read('AND id = ?', id)?.record ?? null;
  let last = read('ORDER BY sequence DESC LIMIT 1')?.record ?? null;

  /** The next row. `taken` is the room that it takes besides what the Turn has used or promised. */
  function next(
    observation: TurnObservation,
    taken: Partial<Charge>,
    body?: ContentBody
  ): StoredRecord {
    const before = last?.charged;
    return {
      ...observation,
      v: 1,
      seq: (last?.seq ?? 0) + 1,
      turnId,
      ...(body ? { body } : {}),
      charged: {
        rows: (before?.rows ?? 0) + (taken.rows ?? 0),
        metadata: (before?.metadata ?? 0) + (taken.metadata ?? 0),
        bodies: (before?.bodies ?? 0) + (taken.bodies ?? 0),
      },
    };
  }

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
    last = record;
  }

  const partOf = (
    { id, ts, obs }: TurnObservation,
    payload: z.infer<typeof ContentPartPayloadSchema>
  ): TurnObservation => ({
    id: contentPartId(id, payload.index),
    type: 'capture.content',
    ts,
    obs,
    parent: id,
    payload,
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

  const chargeOf = (row: TurnObservation) => metadataCharge(next(row, {}));
  /** The room for the parts of announced content from this one on, and for its end. */
  function roomFrom(first: number, observation: TurnObservation, content: AnnouncedContent) {
    let metadata = chargeOf(endOf(observation, 'capture.published', { ...content }));
    // The id of a part ends in its index, so parts do not all cost the same.
    for (let index = first; index < content.chunkCount; index += 1)
      metadata += chargeOf(partOf(observation, { index, byteOffset: 0, bytes: 1 }));
    return { rows: content.chunkCount - first + 1, metadata };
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
      const content = announcedContent(observation);
      const used = last?.charged.rows ?? 0;
      if (used + 1 + (content ? content.chunkCount + 1 : 0) > TURN_OBSERVATION_LIMITS.rows)
        return 'row-count';
      const promised = content ? roomFrom(0, observation, content) : { rows: 0, metadata: 0 };
      const rowWith = (body?: ContentBody) =>
        next(
          observation,
          {
            rows: 1 + promised.rows,
            metadata: metadataCharge(next(observation, {}, body)) + promised.metadata,
            bodies: (body?.byteLength ?? 0) + (content?.bytes ?? 0),
          },
          body
        );
      const inline =
        text === undefined || Buffer.byteLength(text) <= CONTENT_BODY_LIMITS.inlineBytes
          ? rowWith(text === undefined ? undefined : inlineContentBody(owner, text))
          : null;
      const isFile = text !== undefined && (!inline || size(inline) > OBSERVATION_ROW_BYTES);
      const row = inline && !isFile ? inline : rowWith(fileContentBody(owner, text!));
      if (
        row.charged.metadata > TURN_OBSERVATION_LIMITS.metadata ||
        size(row) > OBSERVATION_ROW_BYTES
      )
        return 'metadata-bytes';
      if (row.charged.bodies > TURN_OBSERVATION_LIMITS.bodies) return 'body-bytes';
      if (isFile) storeContentFile(contentRoot, text!);
      insert(row);
      if (content?.chunkCount === 0) record.publish(observation, content);
      return null;
    },
    /** Keeps one part of announced content. Its room was taken when the content was announced. */
    keepPart(
      observation: TurnObservation,
      { index, byteOffset }: { readonly index: number; readonly byteOffset: number },
      bytes: Uint8Array
    ): void {
      const sha256 = `sha256:${sha256Hex(bytes)}`;
      const part = partOf(observation, { index, byteOffset, bytes: bytes.byteLength, sha256 });
      insert(next(part, {}), bytes);
    },
    /** One kept part of announced content, or null. Its bytes are gone when the content is a gap. */
    readPart(observationId: string, index: number) {
      const row = read('AND id = ?', contentPartId(observationId, index));
      return row?.part ? { ...row.part, content: row.content } : null;
    },
    /** Ends announced content that is complete and proved. */
    publish(observation: TurnObservation, content: AnnouncedContent): void {
      insert(next(endOf(observation, 'capture.published', { ...content }), {}));
    },
    /**
     * Ends announced content that will never be complete. Nothing of it stays readable. The room of the
     * parts that did not come is free again; the bytes count as announced.
     */
    giveUp(observation: TurnObservation, reason: string): void {
      const content = announcedContent(observation);
      if (!content || find(contentEndId(observation.id))) return;
      const { changes } = tx.run(
        `UPDATE control_work_observations
         SET content = NULL, record_json = json_remove(record_json, '$.payload.sha256')
         WHERE turn_id = ? AND json_extract(record_json, '$.type') = 'capture.content'
           AND json_extract(record_json, '$.parent') = ?`,
        turnId,
        observation.id
      );
      const gap = endOf(observation, 'capture.unavailable', { reason });
      const promised = roomFrom(changes, observation, content);
      insert(next(gap, { rows: 1 - promised.rows, metadata: chargeOf(gap) - promised.metadata }));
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
  const open = tx.all<ObservationRow>(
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
  for (const row of open) record.giveUp(readObservationRow(row).record, 'capture-failed');
}
