import {
  NanoHostPhysicalEpochSchema,
  SandboxParticipantFrozenCensusKeySchema,
  SandboxPhysicalStopResultSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';

const text = z.string().min(1);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
/** The original queued inspection matched by the Native seal decision. */
export const NanoHostSealedInspectionSlotSchema = z.strictObject({
  harnessInstanceId: text,
  bindingRef: text,
  operationId: z.string().regex(/^[0-9a-f]{64}$/),
  sequence: z.number().int().nonnegative().safe(),
  commandFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});
const committedStop = SandboxPhysicalStopResultSchema.refine(
  (
    value
  ): value is Extract<z.output<typeof SandboxPhysicalStopResultSchema>, { state: 'deleted' }> =>
    value.state === 'deleted' &&
    value.writerObservation !== undefined &&
    (value.proofKind === 'exact'
      ? value.originPhysicalEpoch === value.observingPhysicalEpoch
      : value.originPhysicalEpoch !== value.observingPhysicalEpoch)
);
const claimRef = z.strictObject({
  participantId: text,
  originalLaunchRef: text,
  sandboxIncarnation: text,
  dbGeneration: z.number().int().positive().safe(),
});
/** Roster pinned by the Native owner, independent from the original physical Stop. */
const RetirementMembershipSchema = SandboxParticipantFrozenCensusKeySchema.pick({
  membershipRevision: true,
  originalMemberSet: true,
});

/** Retains the original creator and Stop, plus the frozen roster for new covers. */
export const NanoHostRetirementProofSchema = z
  .strictObject({
    attemptId: text,
    createRequestId: text,
    placementDigest: digest,
    fenceRef: digest,
    claim: claimRef,
    membership: RetirementMembershipSchema.optional(),
    stop: committedStop,
    observer: z.strictObject({
      targetId: text,
      identityId: text,
      deploymentId: text,
      connectionGeneration: z.number().int().positive().safe(),
    }),
  })
  .refine(
    ({ claim, membership }) =>
      membership === undefined ||
      (membership.originalMemberSet.includes(claim.participantId) &&
        membership.originalMemberSet.length === membership.membershipRevision &&
        membership.originalMemberSet.every(
          (id, index, members) => index === 0 || members[index - 1]! < id
        )),
    'Frozen membership must name the original creator and every contributor in canonical order.'
  );
export type NanoHostRetirementProof = z.output<typeof NanoHostRetirementProofSchema>;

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

/** The original cleanup-only claim stays on its materialization anchor without creating a lease. */
export const NanoHostCleanupOnlyRecoverySchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('cleanup-only'),
  occurrence: NanoHostCleanupOccurrenceSchema.nullable(),
  physicalCleanup: nanoHostPhysicalCleanupSchema.optional(),
  readyBindingProof: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
  imageDecision: z.enum(['not-enqueued', 'result-consumed', 'origin-ended']).optional(),
});
export type NanoHostCleanupOnlyRecovery = z.output<typeof NanoHostCleanupOnlyRecoverySchema>;

/** Covered cleanup reuses the original M4 fence, never a cleanup-clock substitute. */
export function nanoHostPhysicalCleanupFenceRef(
  attempt: { readonly attemptId: string; readonly fenceRef: string | null },
  cleanup: z.output<typeof nanoHostPhysicalCleanupSchema>
): string | null {
  return 'proofKind' in cleanup && cleanup.proofKind === 'worker-retirement-coverage'
    ? attempt.fenceRef
    : `worker-backend:${attempt.attemptId}:${cleanup.observedAt}`;
}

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
});
export type NanoHostWorkerRecoveryState = z.output<typeof NanoHostWorkerRecoveryState>;

/** Reference the admitted writer resolves in the original pinned Workspace. */
export const NanoHostWorkspaceCleanupProofSchema = z.strictObject({
  kind: z.literal('workspace-cleaned'),
  step: workspaceCleanupStepRef,
  invocationId: z.string().min(1),
});
export type NanoHostWorkspaceCleanupProof = z.output<typeof NanoHostWorkspaceCleanupProofSchema>;

/** Private reference to an original Harness command, independently read by the deciding writer. */
export const NanoHostHarnessCloseProofSchema = z.strictObject({
  kind: z.literal('harness-close'),
  operationId: z.string().regex(/^[a-f0-9]{64}$/),
  sequence: z.number().int().nonnegative().safe(),
});
