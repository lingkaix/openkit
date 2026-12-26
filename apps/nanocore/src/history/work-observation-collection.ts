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
