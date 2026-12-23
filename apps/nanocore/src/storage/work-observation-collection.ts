import { z } from 'zod';

/** Retained observation truncation boundary summary. */
export const ObservationTruncationSchema = z
  .strictObject({
    reason: z.enum(['unresolved-call-bytes', 'row-count', 'metadata-bytes', 'body-bytes']),
    omittedCount: z.int().positive(),
    firstOmittedSequence: z.int().positive(),
    lastOmittedSequence: z.int().positive(),
    tail: z.literal('unknown'),
  })
  .refine(
    (value) => value.lastOmittedSequence - value.firstOmittedSequence + 1 === value.omittedCount,
    { message: 'Observation omission count does not match its intake range' }
  );

export type ObservationTruncation = z.infer<typeof ObservationTruncationSchema>;

export const WORK_OBSERVATION_TRUNCATION_FEATURE = 'openkit.work-observations.truncation.v1';

/** The original crossing identity and the retained SQL boundary are private to the deciding owner. */
export const ObservationCutoffSchema = z.strictObject({
  observationId: z.string().min(1).max(512),
  workerSequence: z.int().nonnegative().optional(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  retainedSequence: z.int().nonnegative(),
  summary: ObservationTruncationSchema,
});
export type ObservationCutoff = z.infer<typeof ObservationCutoffSchema>;

/**
 * Whether a kept row is an observation that a Turn received, and not one that Core added about it.
 * Only these have a place in the numbers of an `ObservationTruncation`.
 */
export function countsAsObservation(row: {
  readonly id: string;
  readonly type: string;
  readonly parent?: string | undefined;
}): boolean {
  if (row.type.startsWith('capture.')) return false;
  // 0.2.0-rc.4 and earlier releases used other names for the rows that they added.
  const isAddedByEarlierRelease =
    row.type === 'content.published' ||
    row.type === 'turn.reap' ||
    row.type === 'worker.collection-lost' ||
    (row.type === 'model.capture-gap' && row.id === `${row.parent}:publication`);
  return !isAddedByEarlierRelease;
}
