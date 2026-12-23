import { AgentEnvironmentCredentialDeclarationSchema } from '@openkit/config-schema';
import {
  ArtifactIdSchema,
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
import { z } from 'zod';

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

export interface WorkInputRef {
  readonly owner: WorkOwner;
  readonly inputId: string;
  readonly digest: string;
}

export interface RepairCallOutcome {
  readonly disposition: 'succeeded' | 'failed' | 'unknown';
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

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
