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
 * The rows of what was seen during one Turn: their shapes, and how they are read.
 *
 * An observation can announce content. Its parts follow as rows of their own, and one more row says how
 * the content ended. Either it was published, which means that all of it is here and is what was
 * announced, or a gap says why it is not. The bytes of a part are beside its record, in the column
 * `content` of the row, and nobody reads them before the whole content is published.
 *
 * These rows have a size that the announcement tells already: whatever is not known then has a fixed
 * width. `turn-observation-account.ts` counts on it.
 */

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

/**
 * One part of announced content: its place, and the proof of its bytes. The proof stays when the
 * content ends as a gap and the bytes are gone, so a repeat of the part is still known.
 */
const ContentPartPayloadSchema = z.object({
  index: z.number().int().nonnegative(),
  byteOffset: z.string().regex(/^[0-9]{8}$/),
  bytes: z.string().regex(/^[0-9]{5}$/),
  sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
export interface ContentPart {
  readonly index: number;
  readonly byteOffset: number;
  readonly bytes: number;
  readonly sha256: string;
}

/** An observation as it is kept. */
export type StoredTurnObservation = TurnObservation & {
  readonly seq: number;
  readonly turnId: string;
  readonly body?: ContentBody | undefined;
  /** The bytes of one part of announced content, in base64. */
  readonly content?: string | undefined;
};

// A newer version may add fields to a record, so an unknown one is not an error.
export const StoredTurnObservationSchema = z.object({
  ...TurnObservationSchema.shape,
  v: z.literal(1),
  seq: z.number().int().positive(),
  turnId: z.string().min(1),
  body: ContentBodySchema.optional(),
});
export type StoredRecord = z.infer<typeof StoredTurnObservationSchema>;

/** One row of the record. `content` holds the bytes of a part of announced content. */
export interface ObservationRow {
  readonly record_json: string;
  readonly content: Uint8Array | null;
  /** Whether this is a part of content that was published. */
  readonly is_published?: number;
}

/** Selects the kept observations of a database, as `shownObservation` needs them. */
export const OBSERVATION_RECORDS = `
  SELECT turn_id, sequence, schema_version, record_json, content,
    json_extract(record_json, '$.type') = 'capture.content' AND EXISTS (
      SELECT 1 FROM control_work_observations AS ended
      WHERE ended.turn_id = control_work_observations.turn_id
        AND ended.id = json_extract(control_work_observations.record_json, '$.parent') || '/content/end'
        AND json_extract(ended.record_json, '$.type') = 'capture.published'
    ) AS is_published
  FROM control_work_observations`;

/** Reads one row, and proves that the bytes beside its record are the ones that the record names. */
export function readObservationRow({ record_json, content }: ObservationRow) {
  const record = StoredTurnObservationSchema.parse(JSON.parse(record_json));
  const part = record.type === 'capture.content' ? readPart(record) : null;
  if (
    content &&
    (part?.bytes !== content.byteLength || part.sha256 !== `sha256:${sha256Hex(content)}`)
  )
    throw historyIntegrityError('observation-content');
  return { record, part, content };
}

function readPart({ payload }: StoredRecord): ContentPart {
  const { byteOffset, bytes, ...part } = ContentPartPayloadSchema.parse(payload);
  return { ...part, byteOffset: Number(byteOffset), bytes: Number(bytes) };
}

/**
 * One stored row as a reader gets it. The bytes of a part of published content are its body, in base64.
 * Of content that is not published, a reader gets the places of its parts and nothing else.
 */
export function shownObservation(row: ObservationRow): StoredTurnObservation {
  const { record, part, content } = readObservationRow(row);
  const { v: _v, ...observation } = record;
  if (!part) return observation;
  const { sha256, ...place } = part;
  if (!row.is_published) return { ...observation, payload: place };
  if (!content) throw historyIntegrityError('observation-content');
  return {
    ...observation,
    payload: { ...place, sha256 },
    content: Buffer.from(content).toString('base64'),
  };
}

const AnnouncedContentSchema = z.object({
  content: z.object({
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    chunkCount: z.number().int().nonnegative(),
  }),
});
export type AnnouncedContent = z.infer<typeof AnnouncedContentSchema>['content'];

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

/** The row for one part of the content that this observation announces. */
export const partRow = (
  { id, ts, obs }: TurnObservation,
  { index, byteOffset, bytes, sha256 }: ContentPart
): TurnObservation => ({
  id: contentPartId(id, index),
  type: 'capture.content',
  ts,
  obs,
  parent: id,
  payload: {
    index,
    byteOffset: String(byteOffset).padStart(8, '0'),
    bytes: String(bytes).padStart(5, '0'),
    sha256,
  },
});

const endRow = (
  { id }: TurnObservation,
  now: string,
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
/** The row for content that is complete and proved. It is never shorter than the one for a gap. */
export const publicationRow = (
  observation: TurnObservation,
  content: AnnouncedContent,
  now: string
) => endRow(observation, now, 'capture.published', { ...content });
/** The row for content that will never be complete. */
export const gapRow = (observation: TurnObservation, reason: string, now: string) =>
  endRow(observation, now, 'capture.unavailable', { reason });
