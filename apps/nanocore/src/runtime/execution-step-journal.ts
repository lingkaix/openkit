import { AgentEnvironmentCredentialDeclarationSchema } from '@openkit/config-schema';
import {
  type ActorRef,
  NanoHostPhysicalEpochSchema,
  SandboxPhysicalStopResultSchema,
  type WorkOwner,
} from '@openkit/protocol';
import { z } from 'zod';
import type { RepairCallOutcome } from '../storage/control-kernel-port.js';
import type {
  KernelExecutionEvidence,
  KernelExecutionGrant,
  KernelInputStep,
} from '../storage/control-kernel-proof-codecs.js';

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
