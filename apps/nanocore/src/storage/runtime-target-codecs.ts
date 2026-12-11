import { NanoHostPhysicalEpochSchema } from '@openkit/protocol';
import { z } from 'zod';

const id = z.string();
const observed = { observedAt: z.string() };
const configured = { targetId: id, identityId: id, deploymentId: id, ...observed };
/** Closed original RuntimeTarget tuples, not physical authority or credential mutation. */
export const ControlRuntimeTargetInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('allocate'), ...configured }).strict(),
  z
    .object({
      kind: z.literal('ready'),
      ...configured,
      connectionGeneration: z.number().int().nonnegative().safe(),
      predecessorFenced: z.boolean(),
      ready: z.boolean(),
      freshEmpty: z.boolean(),
      physicalEpoch: NanoHostPhysicalEpochSchema,
      receiptStoreId: z.string().regex(/^[0-9a-f]{64}$/),
      hostSequence: z.number().int().positive().safe().optional(),
      slotCount: z.union([z.literal(1), z.literal(2)]).optional(),
      liveSandboxes: z.array(id).optional(),
      liveMounts: z.array(id).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('close'),
      targetId: id,
      closedGeneration: z.number().int().nonnegative().safe(),
      authoritativeGeneration: z.number().int().nonnegative().safe().nullable(),
      ...observed,
    })
    .strict(),
  z.object({ kind: z.literal('restart'), ...observed }).strict(),
  z
    .object({
      kind: z.literal('lease-expired'),
      targetId: id,
      expectedObservedAt: z.string().optional(),
      leaseTtlMs: z.number().int().positive().safe().optional(),
      ...observed,
    })
    .strict(),
  z
    .object({
      kind: z.literal('fence'),
      targetId: id,
      physicalIsolationAttested: z.literal(true),
      credentialRotationAttested: z.literal(true),
      ...observed,
    })
    .strict(),
]);
/** Exact internal message for the current target owner. */
export type ControlRuntimeTargetInput = z.infer<typeof ControlRuntimeTargetInputSchema>;
/** Complete original current projection; an absent restart target stays absent. */
export const ControlRuntimeTargetResultSchema = z
  .object({
    targetId: id,
    identityId: id,
    deploymentId: id,
    connectionGeneration: z.number().int().nonnegative().safe(),
    predecessorFenced: z.boolean(),
    ready: z.boolean(),
    freshEmpty: z.boolean(),
    fenced: z.literal(true).optional(),
    physicalEpoch: NanoHostPhysicalEpochSchema.nullable(),
    receiptStoreId: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    observedAt: z.string(),
    slotCount: z.number().int().positive().safe(),
  })
  .nullable();
/** Original row after covering FULL acknowledgement. */
export type ControlRuntimeTargetResult = z.infer<typeof ControlRuntimeTargetResultSchema>;
/** Only known target refusals cross the trusted private error projection. */
export class RuntimeTargetRefusal extends Error {
  static readonly staleHostSequence = 'NanoHost readiness hostSequence is stale.';
}
/** Exact domain refusal, never a raw SQLite failure. */
export const ControlRuntimeTargetRefusalSchema = z
  .object({
    operation: z.literal('runtime-target'),
    code: z.literal('runtime_target_refused'),
    message: z.string(),
    status: z.literal(409),
  })
  .strict();
