import { NanoHostPhysicalEpochSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';

/** Millisecond precision for retained NanoHost recovery evidence. */
export const nanoHostRecoveryClockSchema = z.iso.datetime({ precision: 3 });

/** Retains the original transport pin on the existing Native recovery claim. */
export const NanoHostCleanupOccurrenceSchema = z.strictObject({
  targetId: z.string().min(1),
  identityId: z.string().min(1),
  deploymentId: z.string().min(1),
  connectionGeneration: z.number().int().positive().safe(),
  physicalEpoch: NanoHostPhysicalEpochSchema,
  firstOperation: z.enum(['bridge.close', 'sandbox.delete']),
  firstRequestId: z.string().regex(/^[a-f0-9]{64}$/),
  deleteRequestId: z.string().regex(/^[a-f0-9]{64}$/),
});

export type NanoHostCleanupOccurrence = z.output<typeof NanoHostCleanupOccurrenceSchema>;

/** The live submit owner stopped this exact grant before entering the Harness queue. */
export const NanoHostUnenqueuedTurnStartSchema = z.strictObject({
  operationId: z.string().min(1),
  requestId: z.string().nullable(),
  runtimeBindingId: z.string().min(1),
  harnessInstanceId: z.string().min(1),
  connectionGeneration: z.number().int().positive().safe(),
  physicalEpoch: NanoHostCleanupOccurrenceSchema.shape.physicalEpoch,
  refusedAt: nanoHostRecoveryClockSchema,
});

export type NanoHostUnenqueuedTurnStart = z.output<typeof NanoHostUnenqueuedTurnStartSchema>;

const workspaceCleanupStepRef = z.strictObject({
  execution: z.strictObject({
    owner: z.strictObject({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }),
    executionId: z.string().min(1),
  }),
  stepId: z.string().min(1),
});

const coverReferenceFields = {
  retirementRef: workspaceCleanupStepRef,
  coverDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
};

/** Exact reference to one already-committed Native cover, never a first-command grant. */
export const NanoHostWorkerRetirementCoveredSchema = z.strictObject({
  kind: z.literal('worker-retirement-covered'),
  ...coverReferenceFields,
});
export type NanoHostWorkerRetirementCovered = z.output<
  typeof NanoHostWorkerRetirementCoveredSchema
>;

/** Physical cleanup evidence shared by claimed and cleanup-only recovery. */
const cleanupCoordinate = z.strictObject({
  connectionGeneration: z.number().int().positive().safe(),
  physicalEpoch: NanoHostPhysicalEpochSchema,
  observedAt: nanoHostRecoveryClockSchema,
});
export const nanoHostPhysicalCleanupSchema = z.union([
  cleanupCoordinate,
  cleanupCoordinate.extend({ proofKind: z.literal('cleanup-occurrence') }),
  cleanupCoordinate.extend({
    proofKind: z.literal('worker-retirement-coverage'),
    ...coverReferenceFields,
  }),
]);

/** Covered cleanup reuses the original M4 fence, never a cleanup-clock substitute. */
export function nanoHostPhysicalCleanupFenceRef(
  attempt: { readonly attemptId: string; readonly fenceRef: string | null },
  cleanup: z.output<typeof nanoHostPhysicalCleanupSchema>
): string | null {
  return 'proofKind' in cleanup && cleanup.proofKind === 'worker-retirement-coverage'
    ? attempt.fenceRef
    : `worker-backend:${attempt.attemptId}:${cleanup.observedAt}`;
}

/** Reference the admitted writer resolves in the original pinned Workspace. */
export const NanoHostWorkspaceCleanupProofSchema = z.strictObject({
  kind: z.literal('workspace-cleaned'),
  step: workspaceCleanupStepRef,
  invocationId: z.string().min(1),
});
export type NanoHostWorkspaceCleanupProof = z.output<typeof NanoHostWorkspaceCleanupProofSchema>;

/** Retained recovery and liveness proof for a submitted NanoHost lease. */
export const NanoHostWorkerRecoveryState = z.strictObject({
  version: z.literal(1),
  sessionCompatibilityKey: z.string().nullable(),
  startupDeadline: nanoHostRecoveryClockSchema,
  heartbeatTimeoutMs: z.number().int().positive().safe(),
  heartbeatDeadline: nanoHostRecoveryClockSchema,
  lastAcceptedHeartbeatAt: nanoHostRecoveryClockSchema.nullable(),
  lastWorkerSequence: z.number().int().nonnegative().safe().nullable(),
  workerProcessKeyHash: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .nullable(),
  recoveryState: z.enum(['awaiting-reconnect', 'needs-evidence']).nullable(),
  recoveryDeadline: nanoHostRecoveryClockSchema.nullable(),
  cleanupOccurrence: NanoHostCleanupOccurrenceSchema.optional(),
  cleanupUnknownAt: nanoHostRecoveryClockSchema.optional(),
  physicalCleanup: nanoHostPhysicalCleanupSchema.optional(),
  workspaceCleanup: NanoHostWorkspaceCleanupProofSchema.optional(),
});
export type NanoHostWorkerRecoveryState = z.output<typeof NanoHostWorkerRecoveryState>;

/** Private reference to an original Harness command, independently read by the deciding writer. */
export const NanoHostHarnessCloseProofSchema = z.strictObject({
  kind: z.literal('harness-close'),
  operationId: z.string().regex(/^[a-f0-9]{64}$/),
  sequence: z.number().int().nonnegative().safe(),
});
