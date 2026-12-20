import { ArtifactIdSchema } from '@openkit/protocol';
import { z } from 'zod';

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Private immutable candidate lineage carried in process, never on the Host wire. */
export const WorkerImageSettlementIdentitySchema = z
  .object({
    authoredArtifactId: ArtifactIdSchema,
    authoredArtifactVersion: z.literal(1),
    authoredContentDigest: digest,
    inputDigest: digest,
  })
  .strict();

/** Non-authorizing provenance for one preparation image result. */
export type WorkerImageSettlementIdentity = z.infer<typeof WorkerImageSettlementIdentitySchema>;

/** Exact completed result retained independently of a live Workspace or user credential. */
export const WorkerImageSettlementSchema = WorkerImageSettlementIdentitySchema.extend({
  requestId: z.string().regex(/^[0-9a-f]{64}$/),
  operation: z.enum(['image.acquire', 'image.build']),
  outcome: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('success'), imageDigest: digest }).strict(),
    z.object({ kind: z.literal('failure'), failureCode: z.literal('effect_failed') }).strict(),
  ]),
}).strict();

/** Durable validated image outcome without commands or dispatch authority. */
export type WorkerImageSettlement = z.infer<typeof WorkerImageSettlementSchema>;

/** Contradictory immutable settlement; it must never become retryable storage deferral. */
export class WorkerImageSettlementConflict extends Error {
  readonly status = 409;
  constructor() {
    super('Worker image settlement conflicts with its immutable result.');
  }
}

/** Delivery deferral for local persistence failure, distinct from a rejected Host result. */
export class WorkerImageSettlementDeferred extends Error {
  readonly status = 503;
  readonly code = 'recovery_required';
  constructor() {
    super('Worker image settlement persistence is deferred.');
  }
}
