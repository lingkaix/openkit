import { z } from 'zod';
import { type ContentBody, ContentBodySchema } from '../storage/content-body.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';

/*
 * The record of what was seen during one Turn.
 *
 * Its room is limited, and running out of it stops no work. An observation that announces content
 * takes the room for all of it at once: for each part, and for the row that ends it. So content that
 * was let in always fits, and what does not fit leaves nothing behind.
 *
 * Announced content ends once. Either it was published, which means that all of it is here and is what
 * was announced, or a gap says why it is not.
 */

/** The most that one Turn keeps. What comes after it is not kept, and the Turn goes on. */
export const TURN_OBSERVATION_LIMITS = {
  rows: 4_096,
  metadata: 8 * 1024 * 1024,
  bodies: 64 * 1024 * 1024,
} as const;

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
  charged: z.object({ rows: chargedAmount, metadata: chargedAmount, bodies: chargedAmount }),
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
    reason: z.string().min(1),
    expectedObservationId: z.string().min(1),
  }),
});

export const contentPartId = (observationId: string, index: number) =>
  `${observationId}/content/${index}`;
/** The row that says how the content of an observation ended. */
export const contentEndId = (observationId: string) => `${observationId}/content/end`;
/** The row that says that a Turn takes no more observations. */
const FULL_ID = 'capture:full';

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Opens the record of one Turn for more. The caller decides whether the Turn still takes it. */
export function openObservationRecord(
  tx: StorageReadTx & StorageWriteTx,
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

  function insert(
    observation: TurnObservation,
    body?: ContentBody,
    charge: StoredRecord['charged'] = { rows: 0, metadata: 0, bodies: 0 }
  ): void {
    const { rows = 0, metadata = 0, bodies = 0 } = last?.charged ?? {};
    const record: StoredRecord = {
      ...observation,
      v: 1,
      seq: (last?.seq ?? 0) + 1,
      turnId,
      ...(body ? { body } : {}),
      charged: {
        rows: rows + charge.rows,
        metadata: metadata + charge.metadata,
        bodies: bodies + charge.bodies,
      },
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
  }

  const partOf = (
    { id, ts, obs }: TurnObservation,
    place: { readonly index: number; readonly byteOffset: number }
  ): TurnObservation => ({
    id: contentPartId(id, place.index),
    type: 'capture.content',
    ts,
    obs,
    parent: id,
    payload: { ...place, encoding: 'base64' },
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

  /** All the room that an observation needs, with the content that it announces. */
  function chargeOf(observation: TurnObservation, text: string | undefined) {
    const content = announcedContent(observation);
    const own = { rows: 1, metadata: size(observation), bodies: Buffer.byteLength(text ?? '') };
    if (!content) return own;
    const { bytes, chunkCount } = content;
    // No part describes itself with more than the last one could.
    const part = size(partOf(observation, { index: chunkCount, byteOffset: bytes }));
    return {
      rows: own.rows + chunkCount + 1,
      metadata:
        own.metadata + chunkCount * part + size(endOf(observation, 'capture.published', content)),
      bodies: own.bodies + bytes,
    };
  }

  const record = {
    find,
    isFull: () => find(FULL_ID) !== null,
    /** Keeps a new observation, or keeps the note that the Turn has no room for it. */
    keep(
      observation: TurnObservation,
      text: string | undefined,
      store: () => ContentBody | undefined
    ): boolean {
      const charge = chargeOf(observation, text);
      const { rows = 0, metadata = 0, bodies = 0 } = last?.charged ?? {};
      // One row stays free for the note that the Turn is full.
      if (
        rows + charge.rows >= TURN_OBSERVATION_LIMITS.rows ||
        metadata + charge.metadata > TURN_OBSERVATION_LIMITS.metadata ||
        bodies + charge.bodies > TURN_OBSERVATION_LIMITS.bodies
      ) {
        insert({
          id: FULL_ID,
          type: 'capture.unavailable',
          ts: now,
          obs: 'nanocore',
          payload: { reason: 'truncated' },
        });
        return false;
      }
      insert(observation, store(), charge);
      const content = announcedContent(observation);
      if (content?.chunkCount === 0) record.publish(observation, content);
      return true;
    },
    /** Keeps one part of announced content. Its room was taken when the content was announced. */
    keepPart(
      observation: TurnObservation,
      place: { readonly index: number; readonly byteOffset: number },
      body: ContentBody | undefined
    ): void {
      insert(partOf(observation, place), body);
    },
    /** Ends announced content that is complete and proved. */
    publish(observation: TurnObservation, content: AnnouncedContent): void {
      insert(endOf(observation, 'capture.published', { ...content }));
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
      insert(endOf(observation, 'capture.unavailable', { reason }));
    },
  };
  return record;
}

/** Ends the record of a Turn that ends: content that did not arrive in full is a gap from now on. */
export function closeTurnObservations(
  tx: StorageReadTx & StorageWriteTx,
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
  const record = openObservationRecord(tx, turnId, now);
  for (const { json } of open)
    record.giveUp(StoredTurnObservationSchema.parse(JSON.parse(json)), 'capture-failed');
}
