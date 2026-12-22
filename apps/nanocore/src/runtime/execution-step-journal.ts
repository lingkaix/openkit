import { AgentEnvironmentCredentialDeclarationSchema } from '@openkit/config-schema';
import {
  type ActorRef,
  ArtifactIdSchema,
  type AuditEvent,
  ExecutionAttemptIdSchema,
  LaunchIdSchema,
  NanoHostPhysicalEpochSchema,
  SandboxPhysicalStopResultSchema,
  ThreadIdSchema,
  TurnIdSchema,
  type WorkOwner,
  WorkOwnerSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  WorkerCanonicalTerminalEventDataSchema,
  WorkerLineageSchema,
  WorkerSequenceSchema,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import type { DurableOriginalCommitRecord } from '../storage/lifecycle-commit-p03.js';
import type { StorageIntent, StorageReceipt, StorageResult } from '../storage/storage-owner.js';
import type { ExecutionBackendCorrelation } from './execution-backend.js';
import type { NanoHostCreatorSession } from './nanohost-effect-identity.js';
import type { NanoHostRuntimeTargetRecord } from './nanohost-runtime-target-records.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';

const boundedReference = z.string().min(1).max(512);
const inputDigest = z.string().regex(/^[a-f0-9]{64}$/);
const evidenceDigest = z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/);
const kernelExecutionRef = z.strictObject({
  owner: WorkOwnerSchema,
  executionId: boundedReference,
});
const kernelExecutionStepRef = z.strictObject({
  execution: kernelExecutionRef,
  stepId: boundedReference,
});
const grantCoordinates = z.strictObject({
  attemptId: ExecutionAttemptIdSchema,
  backendId: boundedReference,
  bindingRef: boundedReference.nullable(),
  inputRef: boundedReference.nullable(),
  operationId: boundedReference,
  execution: kernelExecutionRef,
  turnId: TurnIdSchema,
  generation: boundedReference,
});

/** Original preparation and submitted grants have distinct closed clock facts. */
export const KernelExecutionGrantSchema = z.union([
  grantCoordinates.extend({
    deadline: z.null(),
    preparationStep: kernelExecutionStepRef,
  }),
  grantCoordinates.extend({ deadline: z.iso.datetime() }),
]);

export const KernelGrantStepSchema = z.strictObject({
  version: z.literal(1),
  grant: KernelExecutionGrantSchema,
  requestDigest: evidenceDigest,
  submission: z.boolean(),
});

export type KernelExecutionGrant = z.infer<typeof KernelGrantStepSchema>;

/** A local reference to exact original content, never the bytes themselves. */
export const SelectedKernelInputSchema = z.strictObject({
  input: z.strictObject({
    owner: WorkOwnerSchema,
    inputId: boundedReference,
    digest: inputDigest,
  }),
  order: z.number().int().nonnegative(),
  originalInvocationId: boundedReference,
  grant: KernelExecutionGrantSchema,
});

const inputObservationCoordinates = {
  obligation: kernelExecutionStepRef,
  selected: SelectedKernelInputSchema,
  boundary: boundedReference,
};
const boundedEvidence = {
  ref: boundedReference,
  digest: evidenceDigest,
};
const inputEvidence = z.union([
  z.strictObject({ ...boundedEvidence, backendId: boundedReference }),
  z.strictObject({ ...boundedEvidence, owner: WorkOwnerSchema }),
]);

/** Exact linked findings, including honest unknown and non-submission. */
export const KernelInputProofSchema = z.union([
  z.strictObject({
    ...inputObservationCoordinates,
    kind: z.literal('intake'),
    finding: z.enum(['accepted', 'consumed']),
    evidence: inputEvidence,
  }),
  z.strictObject({
    ...inputObservationCoordinates,
    kind: z.literal('intake'),
    finding: z.literal('unknown'),
    evidence: inputEvidence.nullable(),
  }),
  z.strictObject({
    ...inputObservationCoordinates,
    kind: z.literal('non-submission'),
    reason: z.enum(['refused-before-contact', 'removed-before-processing']),
    evidence: inputEvidence,
  }),
]);

export const KernelExecutionProofIntentSchema = z.strictObject({
  deploymentId: boundedReference,
  sourceOwner: boundedReference,
  verb: z.literal('apply-execution-proof'),
  occurrenceKey: boundedReference,
  requestId: z.uuid(),
  target: KernelExecutionGrantSchema,
  expectedGeneration: boundedReference.nullable(),
  inputDigest: evidenceDigest,
});

/** Immutable invocation obligation or linked outcome. */
export const KernelInputStepSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    version: z.literal(1),
    kind: z.literal('input-obligation'),
    selected: SelectedKernelInputSchema,
  }),
  z.strictObject({
    version: z.literal(1),
    kind: z.literal('input-proof'),
    intent: KernelExecutionProofIntentSchema,
    proof: KernelInputProofSchema,
  }),
]);

export type KernelInputStep = z.infer<typeof KernelInputStepSchema>;

export const KernelFenceProofSchema = z.strictObject({
  kind: z.literal('fence'),
  fence: z.strictObject({ ...boundedEvidence, backendId: boundedReference }),
  coveredScopeRefs: z.array(boundedReference).min(1).max(256),
});

export const KernelSubmissionProofSchema = z.union([
  z.strictObject({
    kind: z.literal('submission'),
    disposition: z.enum(['accepted', 'not_accepted']),
    evidence: z.strictObject({ ...boundedEvidence, backendId: boundedReference }),
  }),
  z.strictObject({
    kind: z.literal('submission'),
    disposition: z.literal('unknown'),
    evidence: z.strictObject({ ...boundedEvidence, backendId: boundedReference }).nullable(),
  }),
]);

export const KernelHandoffSchema = z.strictObject({
  ...boundedEvidence,
  owner: WorkOwnerSchema,
  kind: z.enum(['terminal-publication', 'output', 'evidence', 'outside-workspace-collection']),
});

/** Submission, fence and handoff facts remain independent on the original execution. */
export const KernelExecutionEvidenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    version: z.literal(1),
    kind: z.literal('submission'),
    intent: KernelExecutionProofIntentSchema,
    proof: KernelSubmissionProofSchema,
  }),
  z.strictObject({
    version: z.literal(1),
    kind: z.literal('fence'),
    intent: KernelExecutionProofIntentSchema,
    proof: KernelFenceProofSchema,
  }),
  z.strictObject({
    version: z.literal(1),
    kind: z.literal('handoff'),
    intent: KernelExecutionProofIntentSchema,
    handoff: KernelHandoffSchema,
  }),
]);

export type KernelExecutionEvidence = z.infer<typeof KernelExecutionEvidenceSchema>;

const admissionIdentity = z.string().min(1);
/** Canonical Sandbox Turn admission reservation schema shared with turn-launch-records. */
export const SandboxTurnAdmissionSchema = z.strictObject({
  workspaceId: admissionIdentity,
  dbGeneration: z.number().int().positive(),
  threadId: admissionIdentity,
  turnId: admissionIdentity,
  attemptId: admissionIdentity,
  incarnationId: admissionIdentity,
  harnessInstanceId: admissionIdentity,
  bindingId: admissionIdentity,
  harnessKind: admissionIdentity,
  requestedSession: admissionIdentity.nullable(),
  sourceReportRunId: admissionIdentity.nullable(),
  expectedThreadRevision: z.number().int().positive(),
  expectedTurnRevision: z.number().int().positive(),
  operationId: z.string().regex(/^[0-9a-f]{64}$/),
  sequence: z.number().int().nonnegative(),
  claimDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  deadlineAt: z.string().datetime(),
  kind: z.enum(['join', 'bind']),
});

export type SandboxTurnAdmission = z.infer<typeof SandboxTurnAdmissionSchema>;

/** SQLite-verifiable slice of the frozen Thread continuity basis passed by value to T1. */
export const FrozenThreadContinuityBasisSchema = z.strictObject({
  harnessKind: z.string().min(1).nullable(),
  currentRun: z.string().min(1).nullable(),
  reportingRunId: z.string().min(1).nullable(),
  sourceLaunchId: z.string().min(1).nullable(),
  packageSnapshotId: z.string().min(1).nullable(),
  sessionRef: z.string().min(1).nullable(),
  nativeHandleDigest: z.string().min(1).nullable(),
  retainedStorage: z
    .strictObject({
      storageRef: z.string().min(1),
      workSlotRef: z.string().min(1),
      attachmentGeneration: z.number().int().positive(),
    })
    .nullable(),
});

export type FrozenThreadContinuityBasis = z.infer<typeof FrozenThreadContinuityBasisSchema>;

/** Validated Sandbox Create receipt outcome schema. */
export const CreateReceiptOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('created'),
    outcomeDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({
    kind: z.literal('effect_failed'),
    outcomeDigest: z.string().regex(/^[0-9a-f]{64}$/),
    storageEvidence: z.strictObject({
      kind: z.enum(['not_touched', 'prior_available', 'detached_available', 'unusable']),
    }),
  }),
]);

/** Retained scheduler execution attempt record schema. */
export const SchedulerExecutionAttemptSchema = z.object({
  attemptId: ExecutionAttemptIdSchema,
  queueEntryId: z.string().min(1),
  backendId: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  launchId: LaunchIdSchema.nullable(),
  preparationInputJson: z.string(),
  inputRef: z.string().min(1).nullable(),
  bindingRef: z.string().min(1).nullable(),
  phase: z.enum(['open', 'closing', 'closed']),
  disposition: z.enum(['not_accepted', 'accepted', 'unknown']),
  operationId: z.string().min(1).nullable(),
  deadline: z.string().datetime().nullable(),
  terminalCause: z.string().nullable(),
  outcomeRef: z.string().nullable(),
  fenceRef: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/** Exact authenticated Core final-status coordinates. */
export const ControlWorkerFinalStatusInputSchema = z
  .object({
    lineage: WorkerLineageSchema,
    sandboxBindingRef: z.string().min(1),
    tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
    byteLength: z.number().int().nonnegative().safe(),
  })
  .strict();

/** Original terminal record and clocks. */
export const ControlWorkerFinalStatusPayloadSchema = z
  .object({
    terminalData: WorkerCanonicalTerminalEventDataSchema,
    sequence: WorkerSequenceSchema,
    acceptedAt: z.string(),
    eventAcceptedAt: z.string(),
    requireContinuous: z.literal(true).optional(),
  })
  .strict();

/** Existing final and event stream facts returned after durable commit. */
export const ControlWorkerFinalStatusResultSchema = z
  .object({
    finalStatusDuplicate: z.boolean(),
    eventDuplicate: z.boolean(),
    nextFinalStatusSequence: WorkerSequenceSchema,
    nextEventSequence: WorkerSequenceSchema,
  })
  .strict();

export type ControlWorkerFinalStatusInput = z.infer<typeof ControlWorkerFinalStatusInputSchema>;
export type ControlWorkerFinalStatusPayload = z.infer<typeof ControlWorkerFinalStatusPayloadSchema>;
export type ControlWorkerFinalStatusCommand = Omit<ControlWorkerFinalStatusInput, 'byteLength'> & {
  readonly payload: ControlWorkerFinalStatusPayload;
};
export type ControlWorkerFinalStatusResult = z.infer<typeof ControlWorkerFinalStatusResultSchema>;

export const ControlWorkerFinalStatusRefusalSchema = z
  .object({
    operation: z.literal('worker-control-final-status'),
    code: z.enum([
      'worker_control_unauthorized',
      'worker_control_lineage_mismatch',
      'worker_control_reconnect_required',
      'worker_control_lease_not_live',
      'worker_control_sequence_conflict',
      'worker_control_sequence_stale',
      'worker_control_final_evidence_unavailable',
    ]),
    message: z.string(),
    status: z.union([z.literal(401), z.literal(403), z.literal(409), z.literal(503)]),
  })
  .strict();

export class WorkerFinalStatusRefusal extends Error {
  constructor(
    readonly code: z.infer<typeof ControlWorkerFinalStatusRefusalSchema>['code'],
    message: string,
    readonly status: 401 | 403 | 409 | 503
  ) {
    super(message);
  }
}

export function readWorkerFinalEvidenceOrNull<Args extends unknown[], Value>(
  read: (...args: Args) => Value,
  ...args: Args
): Value | null {
  try {
    return read(...args);
  } catch (error) {
    if (
      error instanceof WorkerFinalStatusRefusal &&
      error.code === 'worker_control_final_evidence_unavailable'
    )
      return null;
    throw error;
  }
}

export function refuseWorkerFinalEvidence(): never {
  throw new WorkerFinalStatusRefusal(
    'worker_control_final_evidence_unavailable',
    'Core Worker final owner cannot verify the original final evidence.',
    503
  );
}

/** Strict prepared-image settlement identity validated at admission and settlement (RG-A8). */
export const WorkerImageSettlementIdentitySchema = z
  .object({
    authoredArtifactId: ArtifactIdSchema,
    authoredArtifactVersion: z.literal(1),
    authoredContentDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    inputDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict();

export type WorkerImageSettlementIdentity = z.infer<typeof WorkerImageSettlementIdentitySchema>;

/** Immutable durable prepared-image settlement record schema (RG-A8). */
export const WorkerImageSettlementSchema = WorkerImageSettlementIdentitySchema.extend({
  requestId: z.string().regex(/^[0-9a-f]{64}$/),
  operation: z.enum(['image.acquire', 'image.build']),
  outcome: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('success'),
        imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      })
      .strict(),
    z
      .object({
        kind: z.literal('failure'),
        failureCode: z.literal('effect_failed'),
      })
      .strict(),
  ]),
}).strict();

export type WorkerImageSettlement = z.infer<typeof WorkerImageSettlementSchema>;

/** Emitted when prepared-image settlement cannot yet be durably confirmed (retried on later sync). */
export class WorkerImageSettlementDeferred extends Error {
  readonly status = 503;
  readonly code = 'recovery_required';
  constructor(
    message = 'Worker image settlement is deferred pending durable confirmation.',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WorkerImageSettlementDeferred';
  }
}

/** Emitted when a settled prepared-image outcome contradicts an already committed settlement. */
export class WorkerImageSettlementConflict extends Error {
  readonly status = 409;
  constructor(
    message = 'Worker image settlement contradicts the committed settlement.',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WorkerImageSettlementConflict';
  }
}

/** Observations from one admitted NanoHost owner. */
export interface NanoHostCoreReads {
  readTarget(targetId: string): StorageResult<'nanohost', NanoHostRuntimeTargetRecord | null>;
  readBackendSession(
    key: { readonly attemptId: string } | { readonly packageSnapshotId: string }
  ): StorageResult<'nanohost', WorkerBackendSessionRecord | null>;
  readCreator(
    session: WorkerBackendSessionRecord
  ): StorageResult<'nanohost', NanoHostCreatorSession | null>;
  readOriginalCommit(
    originalKey: string
  ): StorageResult<'nanohost', DurableOriginalCommitRecord | null>;
  readResident(bindingRef: string): StorageResult<
    'nanohost',
    {
      readonly binding: string;
      readonly origin: string;
      readonly target: string;
      readonly drain: string;
      readonly refusalDrained: boolean;
    } | null
  >;
  listDrainingResidents(
    after: string | null,
    limit: number
  ): StorageResult<
    'nanohost',
    { readonly bindings: readonly string[]; readonly next: string | null }
  >;
}

export interface WorkInputRef {
  readonly owner: WorkOwner;
  readonly inputId: string;
  readonly digest: string;
}

export type ExecutionGrant = ExecutionBackendCorrelation & {
  readonly execution: ExecutionJournalRef;
  readonly turnId: string;
  readonly generation: string;
} & (
    | { readonly deadline: null; readonly preparationStep: ExecutionStepRef }
    | { readonly deadline: string }
  );

export type SubmittedNanoHostGrant = Extract<ExecutionGrant, { readonly deadline: string }>;

export interface SelectedExecutionInput {
  readonly input: WorkInputRef;
  readonly order: number;
  readonly originalInvocationId: string;
  readonly grant: ExecutionGrant;
}

interface ExecutionEvidenceRef {
  readonly ref: string;
  readonly digest: string;
}

export interface BackendEvidenceRef extends ExecutionEvidenceRef {
  readonly backendId: string;
}

export interface WorkEvidenceRef extends ExecutionEvidenceRef {
  readonly owner: WorkOwner;
}

export type ExecutionInputProof<Evidence extends ExecutionEvidenceRef = BackendEvidenceRef> = {
  readonly obligation: ExecutionStepRef;
  readonly selected: SelectedExecutionInput;
  readonly boundary: string;
} & (
  | {
      readonly kind: 'intake';
      readonly finding: 'accepted' | 'consumed';
      readonly evidence: Evidence;
    }
  | { readonly kind: 'intake'; readonly finding: 'unknown'; readonly evidence: Evidence | null }
  | {
      readonly kind: 'non-submission';
      readonly reason: 'refused-before-contact' | 'removed-before-processing';
      readonly evidence: Evidence;
    }
);

export type ExecutionOperationProof =
  | ({ readonly kind: 'submission' } & (
      | { readonly disposition: 'accepted' | 'not_accepted'; readonly evidence: BackendEvidenceRef }
      | { readonly disposition: 'unknown'; readonly evidence: BackendEvidenceRef | null }
    ))
  | {
      readonly kind: 'fence';
      readonly fence: BackendEvidenceRef;
      readonly coveredScopeRefs: readonly string[];
    };

export interface ExecutionHandoff extends WorkEvidenceRef {
  readonly kind: 'terminal-publication' | 'output' | 'evidence' | 'outside-workspace-collection';
}

export type ExecutionProofIntent = StorageIntent<string, 'apply-execution-proof', ExecutionGrant>;

export type ExecutionProofReceipt = StorageReceipt<
  ExecutionProofIntent,
  { readonly step: ExecutionStepRef }
>;

export type RepairCallIntent = StorageIntent<
  'control-kernel',
  'repair.model-call',
  {
    readonly entryStep: ExecutionStepRef;
    readonly attemptId: string;
    readonly invocationId: string;
    readonly callId: string;
    readonly routeRef: string;
    readonly allocationRef: string;
  }
>;

export type RepairCallReservation = Extract<
  StorageReceipt<RepairCallIntent, { readonly step: ExecutionStepRef }>,
  { readonly disposition: 'applied' }
>;

export interface RepairCallOutcome {
  readonly disposition: 'succeeded' | 'failed' | 'unknown';
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export type RepairCallInspection =
  | { readonly state: 'reserved'; readonly reservation: RepairCallReservation }
  | { readonly state: 'terminal'; readonly auditEventId: AuditEvent['id'] }
  | { readonly state: 'refused'; readonly reason: 'policy' | 'vault' | 'budget' }
  | { readonly state: 'absent' | 'unknown' | 'conflict' };

/** Observer facts shared by retained retirement inspection receipts. */
export interface NanoHostRetirementProof {
  readonly observer: {
    readonly targetId: string;
    readonly identityId: string;
    readonly deploymentId: string;
    readonly connectionGeneration: number;
  };
}

/** Sharing actor identity schema for Core journal codecs. */
export const ControlCoreSharingActorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('local'), userId: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('session'),
    userId: z.string().min(1),
    adminTokenId: z.string().min(1).optional(),
  }),
  z.strictObject({
    kind: z.literal('token'),
    userId: z.string().min(1),
    tokenId: z.string().min(1),
    tokenScope: z.string().min(1),
  }),
]);

/** Authenticated idle Delete outcome retained on the existing linked consumption. */
export const CoreIdleDeleteReceiptSchema = z.strictObject({
  observer: z.strictObject({
    targetId: z.string().min(1),
    identityId: z.string().min(1),
    deploymentId: z.string().min(1),
    connectionGeneration: z.number().int().positive().safe(),
    physicalEpoch: NanoHostPhysicalEpochSchema,
  }),
  result: z.union([
    SandboxPhysicalStopResultSchema.options[1].extend({ proofKind: z.literal('exact') }),
    z.strictObject({
      requestId: z.string().regex(/^[0-9a-f]{64}$/),
      failureCode: z.literal('effect_failed'),
    }),
  ]),
});
export type CoreIdleDeleteReceipt = z.output<typeof CoreIdleDeleteReceiptSchema>;

/** Bounded pre-AEP claim. The Work owner retains the original input bytes. */
export const SchedulerPreparationClaimSchema = z.strictObject({
  version: z.literal(1),
  queueEntryId: z.string().min(1),
  admissionHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  inputId: z.string().min(1),
  inputDigest: z.string().regex(/^[0-9a-f]{64}$/),
  preparationDigest: z.string().regex(/^[0-9a-f]{64}$/),
  credential: z
    .strictObject({
      agentId: z.string().min(1),
      declaration: AgentEnvironmentCredentialDeclarationSchema.refine(
        (value) => value.id === 'security_honey_inbound'
      ),
    })
    .nullable(),
});
export type SchedulerPreparationClaim = z.infer<typeof SchedulerPreparationClaimSchema>;

/** Closed secret-free B09 selection persisted before a successor may seal or retire a resident. */
export const SchedulerRetirementSelectionSchema = z.strictObject({
  version: z.literal(1),
  queueEntryId: z.string().min(1),
  admissionHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  workspaceId: z.string().min(1),
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  launchId: z.string().min(1),
  packageSnapshotId: z.string().min(1),
  agentId: z.string().min(1),
  workSlotRef: z.string().min(1),
  storageChoice: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('fresh') }),
      z.strictObject({
        kind: z.literal('selected'),
        storageRef: z.string().min(1),
        expectedRevision: z.number().int().positive().safe(),
        reuseWorkSlotRef: z.string().min(1).optional(),
      }),
    ])
    .nullable(),
  credentialDeclarations: z.array(AgentEnvironmentCredentialDeclarationSchema),
  capabilityIds: z.array(z.string().min(1)).optional(),
  harnessLoginReferenceId: z.string().min(1).nullable().optional(),
});
export type SchedulerRetirementSelection = z.infer<typeof SchedulerRetirementSelectionSchema>;

/** Owner-qualified existing execution identity; this reference grants no authority. */
export interface ExecutionJournalRef {
  readonly owner: Readonly<WorkOwner>;
  readonly executionId: string;
}

/** One immutable invocation in its owning execution, not a retry or replay request. */
export interface ExecutionStepRef {
  readonly execution: ExecutionJournalRef;
  readonly stepId: string;
}

/** Release-authored step kinds from the durable execution transition and lifecycle owners. */
export type ExecutionStepKind =
  | 'admit'
  | 'queue-capacity-wait'
  | 'reserve'
  | 'resolve-setup'
  | 'validate-setup'
  | 'materialize'
  | 'open-session'
  | 'inspect-session'
  | 'deliver-start'
  | 'deliver-steer'
  | 'observe'
  | 'collect'
  | 'terminal-publication'
  | 'cancel'
  | 'human-wait'
  | 'consume-receipt'
  | 'inspect-cleanup'
  | 'fence'
  | 'release';

/** Ended outcomes exclude intent; later evidence cannot revise any of these outcomes. */
export type EndedExecutionStepState = 'completed' | 'failed' | 'unknown' | 'cancelled';

/**
 * Control facts stay separate from diagnostic attributes and never derive authority from them.
 * References name existing immutable inputs, decisions, declarations and fence evidence, not bodies or credentials.
 */
export interface ExecutionStepControl {
  readonly definitionVersion: string;
  readonly kind: ExecutionStepKind;
  /** Existing selected placement for this step only; null for a local step, never execution-wide. */
  readonly target: ExecutionStepTarget | null;
  readonly workId: string;
  readonly operationId: string | null;
  readonly attemptId: string | null;
  readonly invocationId: string;
  readonly actor: Readonly<ActorRef>;
  readonly inputRefs: readonly string[];
  readonly outputRefs: readonly string[];
  readonly fingerprint: string;
  readonly permittingDecisionRef: string | null;
  readonly authorityRefs: readonly string[];
  readonly retryDeclarationRef: string | null;
  readonly retryPermitted: boolean;
  readonly deadlineUnixNano: bigint | null;
  readonly physicalFenceRefs: readonly string[];
}

/** Existing backend/target/allocation references; this value neither selects placement nor grants authority. */
export interface ExecutionStepTarget {
  readonly backendKind: string;
  readonly targetId: string;
  readonly allocationRef: string | null;
}

/** Persisted reference and original cap of the parent invocation; distinct executions link rather than reparent. */
export interface ExecutionInvocationParent {
  readonly ref: ExecutionStepRef;
  readonly deadlineUnixNano: bigint | null;
}

/** Exact private carriage correlation; a repeatable request hash is not an invocation identity. */
export interface ExecutionInvocationCarriage {
  readonly operation: string;
  readonly requestId: string;
  readonly sequence: number | null;
  readonly bindingRef: string | null;
  /** Original Work reference and the bounded pre-AEP credential declaration. */
  readonly schedulerPreparation?: SchedulerPreparationClaim | undefined;
  /** Secret-free B09 successor selection retained at setup finalization before retirement seals. */
  readonly retirementSelection?: SchedulerRetirementSelection | undefined;
  /** Exact original scheduler operation grant retained before effects can begin. */
  readonly kernelGrant?: KernelExecutionGrant | undefined;
  /** Bounded terminal usage joined to the original repair Call and Audit by the kernel step. */
  readonly repairTerminal?:
    | { readonly version: 1; readonly outcome: RepairCallOutcome }
    | undefined;
  /** Versioned kernel-only input obligation or linked proof on the original step. */
  readonly kernelInput?: KernelInputStep | undefined;
  /** Verified local or backend evidence retained independently on the original execution. */
  readonly kernelEvidence?: KernelExecutionEvidence | undefined;
  /** Authenticated result on the exact server-owned idle Delete consumption. */
  readonly idleDeleteReceipt?: CoreIdleDeleteReceipt | undefined;
  /** Additive authored image reference for boot re-derivation of `core-image-acquire/v1` wants (R4). */
  readonly imageReference?: string | undefined;
}

/** Original local clock anchor; a missing process witness after restart cannot authorize a fresh allowance. */
export interface ExecutionInvocationClock {
  readonly processWitness: string;
  readonly admittedUnixNano: bigint;
  readonly admittedMonotonicNano: bigint;
}

/** Persisted invocation facts plus a narrowed read-time allowance; this view is not an execution grant. */
export interface ExecutionInvocation {
  readonly ref: ExecutionStepRef;
  readonly state: 'intent' | EndedExecutionStepState;
  readonly control: ExecutionStepControl;
  readonly parent: ExecutionInvocationParent | null;
  readonly carriage: ExecutionInvocationCarriage;
  readonly clock: ExecutionInvocationClock;
  /** Derived, never persisted or renewed; zero for ended, expired or unproved clock authority. */
  readonly remainingMs: number;
}

/** Inspectable execution root; the current-step set permits fan-out without introducing a fan-out producer. */
export interface ExecutionJournalExecution {
  readonly ref: ExecutionJournalRef;
  readonly definitionVersion: string;
  readonly workId: string;
  readonly fingerprint: string;
  readonly phase: 'open' | 'closing' | 'closed';
  readonly revision: number;
  readonly terminalCause: string | null;
  readonly exclusionRefs: readonly string[];
  readonly span: ExecutionJournalSpan;
  readonly openSteps: readonly ExecutionStepRef[];
}

/** Initial root facts for an existing work identity, not a new public Run or placement owner. */
export interface ExecutionJournalAdmission {
  readonly ref: ExecutionJournalRef;
  readonly definitionVersion: string;
  readonly workId: string;
  readonly fingerprint: string;
  readonly exclusionRefs: readonly string[];
  readonly span: ExecutionJournalSpan & { readonly endTimeUnixNano: null };
}

/** Intent supplied before an effect; the owning journal captures its clock anchor, ordinal and revision. */
export interface ExecutionJournalIntent {
  readonly execution: ExecutionJournalAdmission;
  readonly stepId: string;
  readonly parentStepId: string | null;
  readonly control: ExecutionStepControl;
  readonly parent: ExecutionInvocationParent | null;
  readonly carriage: ExecutionInvocationCarriage;
  readonly inspectedStep: ExecutionStepRef | null;
  readonly span: ExecutionJournalSpan & { readonly endTimeUnixNano: null };
}

/** Conditional end and next local transition; the existing receipt commits in the same owning transaction. */
export interface ExecutionJournalSettlement {
  readonly ref: ExecutionStepRef;
  readonly expectedExecutionRevision: number;
  /** Only the Workspace command may settle this exact observed child at the current root revision. */
  readonly observedChild?: Pick<
    ExecutionJournalIntent,
    'control' | 'parent' | 'carriage' | 'inspectedStep'
  >;
  readonly state: EndedExecutionStepState;
  readonly outputRefs: readonly string[];
  readonly span: ExecutionJournalSpan & { readonly endTimeUnixNano: bigint };
  readonly nextPhase: 'open' | 'closing' | 'closed';
  readonly terminalCause: string | null;
  readonly exclusionRefs: readonly string[];
}

/**
 * Lossless OTel AnyValue, including an unset value; int is exact signed int64, never a double or string.
 * Bytes contain integers from 0 through 255. These declarations perform no validation or serialization.
 */
export type ExecutionJournalAnyValue =
  | { readonly type: 'empty' }
  | { readonly type: 'string'; readonly value: string }
  | { readonly type: 'boolean'; readonly value: boolean }
  | { readonly type: 'int'; readonly value: bigint }
  | { readonly type: 'double'; readonly value: number }
  | { readonly type: 'bytes'; readonly value: readonly number[] }
  | { readonly type: 'array'; readonly value: readonly ExecutionJournalAnyValue[] }
  | { readonly type: 'kvlist'; readonly value: readonly ExecutionJournalAttribute[] };

/** One typed key/value entry; arrays preserve stored order without SDK narrowing. */
export interface ExecutionJournalAttribute {
  readonly key: string;
  readonly value: ExecutionJournalAnyValue;
}

/** Point observation, including admitted unverified Worker markers; never a child duration or control input. */
export interface ExecutionJournalEvent {
  readonly timeUnixNano: bigint;
  readonly name: string;
  readonly attributes: readonly ExecutionJournalAttribute[];
  readonly droppedAttributesCount: number;
}

/** Non-authoritative OTel link; IDs are nonzero lowercase hex of trace/span width, not runtime identities. */
export interface ExecutionJournalLink {
  /** Exactly 32 lowercase hexadecimal digits. */
  readonly traceId: string;
  /** Exactly 16 lowercase hexadecimal digits. */
  readonly spanId: string;
  readonly traceState?: string;
  readonly flags: number;
  readonly attributes: readonly ExecutionJournalAttribute[];
  readonly droppedAttributesCount: number;
}

/** Stable instrumentation descriptor with its exact optional metadata and pinned schema URL. */
export interface ExecutionJournalInstrumentationScope {
  readonly name: string;
  readonly version?: string;
  readonly attributes: readonly ExecutionJournalAttribute[];
  readonly droppedAttributesCount: number;
  readonly schemaUrl?: string;
}

/** Resource descriptor shared by spans without discarding its stored types or schema metadata. */
export interface ExecutionJournalResource {
  readonly attributes: readonly ExecutionJournalAttribute[];
  readonly droppedAttributesCount: number;
  readonly schemaUrl?: string;
}

/**
 * Stored span model, not an SDK span or export buffer. Times are integer Unix nanoseconds.
 * Open roots/steps have a null end and are inspectable but unexported. Ended unknown steps use ERROR.
 * Diagnostic fields exclude prompts, arguments, output bodies, credentials and private reasoning.
 */
export interface ExecutionJournalSpan {
  /** Nonzero, exactly 32 lowercase hexadecimal digits. */
  readonly traceId: string;
  /** Nonzero, exactly 16 lowercase hexadecimal digits. */
  readonly spanId: string;
  /** When present, nonzero and exactly 16 lowercase hexadecimal digits. */
  readonly parentSpanId?: string;
  readonly traceState?: string;
  readonly flags: number;
  readonly name: string;
  readonly kind: 'UNSPECIFIED' | 'INTERNAL' | 'SERVER' | 'CLIENT' | 'PRODUCER' | 'CONSUMER';
  readonly startTimeUnixNano: bigint;
  readonly endTimeUnixNano: bigint | null;
  readonly status: {
    readonly code: 'UNSET' | 'OK' | 'ERROR';
    readonly description?: string;
  };
  readonly attributes: readonly ExecutionJournalAttribute[];
  readonly droppedAttributesCount: number;
  readonly events: readonly ExecutionJournalEvent[];
  readonly droppedEventsCount: number;
  readonly links: readonly ExecutionJournalLink[];
  readonly droppedLinksCount: number;
  readonly instrumentationScope: ExecutionJournalInstrumentationScope;
  readonly resource: ExecutionJournalResource;
}

/** Immutable ended invocation and its single span/sample source; reads and exports never resample it. */
export interface EndedExecutionStep {
  readonly ref: ExecutionStepRef;
  readonly state: EndedExecutionStepState;
  readonly control: ExecutionStepControl;
  /** The persisted execution root's nonzero 16-digit span ID; distinct executions link, not reparent. */
  readonly rootSpanId: string;
  readonly span: ExecutionJournalSpan & { readonly endTimeUnixNano: bigint };
}

/**
 * A separate ended inspection/cleanup invocation whose span links to the inspected step's trace/span.
 * Its evidence cannot rewrite the original outcome, reopen work or itself prove release of exclusion.
 * Late Host observations belong here, never on an already-ended original span.
 */
export interface LinkedExecutionInspection {
  readonly inspectedStep: ExecutionStepRef;
  readonly inspection: EndedExecutionStep;
}

/**
 * Read-only boundary for the durable execution owner's journal; no implementation or wiring is supplied.
 * Reads preserve exact types, values, counts, order and metadata. Missing or unreadable authority is not empty history.
 * Callers retain scope admission and disclosure checks; correlation IDs and diagnostic attributes grant neither.
 */
export interface ExecutionStepJournalReader {
  /**
   * Reads the persisted root and all current open-step references without advancing work.
   * @param executionRef Existing execution selected under current admission and authorization.
   * @returns Stored root and open-step set; open spans remain inspectable and unexported.
   * @throws When required authority is missing, unavailable, conflicting or unsupported.
   */
  readExecution(executionRef: ExecutionJournalRef): Promise<ExecutionJournalExecution>;

  /**
   * Reads exact invocation authority and conservatively narrowed original allowance, never a new budget.
   * @param stepRef Exact invocation selected under current admission and authorization.
   * @returns Stored facts and remainingMs; zero refuses execution but not eligible result-only evidence.
   * @throws When required authority is missing, unavailable, conflicting or unsupported.
   */
  readInvocation(stepRef: ExecutionStepRef): Promise<ExecutionInvocation>;

  /**
   * Reads immutable ended steps for exactly one owner-qualified execution; never advances or replays it.
   * @param executionRef Existing execution selected under current admission and authorization.
   * @returns Ended steps in journal order, with original outcomes and span values unchanged.
   * @throws When required authority is missing, unavailable, conflicting or unsupported; no empty fallback.
   */
  readEndedSteps(executionRef: ExecutionJournalRef): Promise<readonly EndedExecutionStep[]>;

  /**
   * Reads separate linked inspection evidence without revising or resampling the original step.
   * @param stepRef Exact original step selected under current admission and authorization.
   * @returns Separate ended inspection invocations in journal order; unknown originals remain unknown.
   * @throws When the original or linked authority is missing, unavailable, conflicting or unsupported.
   */
  readLinkedInspections(stepRef: ExecutionStepRef): Promise<readonly LinkedExecutionInspection[]>;
}
