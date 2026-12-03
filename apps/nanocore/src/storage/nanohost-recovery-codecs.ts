import { WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { NanoHostPhysicalEpochSchema } from '../runtime/nanohost-physical-epoch.js';

/** Millisecond timestamps shared by the Native recovery owner and its codecs. */
export const NanoHostRecoveryClockSchema = z.iso.datetime({ precision: 3 });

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
  refusedAt: NanoHostRecoveryClockSchema,
});

export type NanoHostUnenqueuedTurnStart = z.output<typeof NanoHostUnenqueuedTurnStartSchema>;

/** Retained observation of cleanup in the pinned transport association. */
export const NanoHostPhysicalCleanupSchema = z.strictObject({
  connectionGeneration: z.number().int().positive().safe(),
  physicalEpoch: NanoHostCleanupOccurrenceSchema.shape.physicalEpoch,
  observedAt: NanoHostRecoveryClockSchema,
});

/** Retained liveness and cleanup evidence for the original Worker lease. */
export const NanoHostWorkerRecoveryState = z.strictObject({
  version: z.literal(1),
  sessionCompatibilityKey: z.string().nullable(),
  startupDeadline: NanoHostRecoveryClockSchema,
  heartbeatTimeoutMs: z.number().int().positive().safe(),
  heartbeatDeadline: NanoHostRecoveryClockSchema,
  lastAcceptedHeartbeatAt: NanoHostRecoveryClockSchema.nullable(),
  lastWorkerSequence: z.number().int().nonnegative().safe().nullable(),
  workerProcessKeyHash: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .nullable(),
  recoveryState: z.enum(['awaiting-reconnect', 'needs-evidence']).nullable(),
  recoveryDeadline: NanoHostRecoveryClockSchema.nullable(),
  cleanupOccurrence: NanoHostCleanupOccurrenceSchema.optional(),
  cleanupUnknownAt: NanoHostRecoveryClockSchema.optional(),
  physicalCleanup: NanoHostPhysicalCleanupSchema.optional(),
});
export type NanoHostWorkerRecoveryState = z.output<typeof NanoHostWorkerRecoveryState>;

/** Reference the admitted writer resolves in the original pinned Workspace. */
export const NanoHostWorkspaceCleanupProofSchema = z.strictObject({
  kind: z.literal('workspace-cleaned'),
  step: z.strictObject({
    execution: z.strictObject({
      owner: z.strictObject({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }),
      executionId: z.string().min(1),
    }),
    stepId: z.string().min(1),
  }),
  invocationId: z.string().min(1),
});
export type NanoHostWorkspaceCleanupProof = z.output<typeof NanoHostWorkspaceCleanupProofSchema>;

/** Private reference to an original Harness command, independently read by the deciding writer. */
export const NanoHostHarnessCloseProofSchema = z.strictObject({
  kind: z.literal('harness-close'),
  operationId: z.string().regex(/^[a-f0-9]{64}$/),
  sequence: z.number().int().nonnegative().safe(),
});
