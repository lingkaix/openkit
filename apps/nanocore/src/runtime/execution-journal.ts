import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { AgentEnvironmentPackageSchema } from '@openkit/config-schema';
import {
  ActorRefSchema,
  canonicalIdentifierName,
  deriveEntityId,
  PermissionDecisionIdSchema,
  PolicyDigestV1Schema,
  type PolicyGrantV1Schema,
  type WorkOwner,
  WorkOwnerSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { appendAuditEvent, auditEventFromRow, prepareAuditEvent } from '../audit-events.js';
import {
  commandInputHash,
  type WorkerCollectionOperation,
  workerCollectionLossKind,
} from '../storage/control-store-input.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import type { NanoHostRecoveryLease } from '../storage/nanohost-submitted-lease.js';
import {
  type StorageDecision,
  type StorageReceiptLookup,
  storageReceipt,
  storageRequestId,
} from '../storage/storage-owner.js';
import { readMaterializationLaunch, readTurnSandboxRun } from '../storage/turn-launch-records.js';
import type { SchedulerExecutionAttemptRecord } from './execution-attempt-records.js';
import {
  CoreIdleDeleteReceiptSchema,
  CreateReceiptOutcomeSchema,
  type EndedExecutionStep,
  type ExecutionGrant,
  type ExecutionHandoff,
  type ExecutionInvocation,
  type ExecutionJournalAnyValue,
  type ExecutionJournalExecution,
  type ExecutionJournalIntent,
  type ExecutionJournalRef,
  type ExecutionJournalSettlement,
  type ExecutionJournalSpan,
  type ExecutionProofIntent,
  type ExecutionProofReceipt,
  type ExecutionStepControl,
  type ExecutionStepJournalReader,
  type ExecutionStepRef,
  FrozenThreadContinuityBasisSchema,
  type KernelExecutionEvidence,
  KernelExecutionEvidenceSchema,
  KernelExecutionProofIntentSchema,
  KernelGrantStepSchema,
  KernelInputProofSchema,
  KernelInputStepSchema,
  type NanoHostCoreReads,
  type RepairCallInspection,
  type RepairCallIntent,
  type RepairCallOutcome,
  type RepairCallReservation,
  SandboxTurnAdmissionSchema,
  type SchedulerPreparationClaim,
  SchedulerPreparationClaimSchema,
  type SchedulerRetirementSelection,
  SchedulerRetirementSelectionSchema,
  type SelectedExecutionInput,
  SelectedKernelInputSchema,
} from './execution-step-journal.js';
import {
  createNanoHostEffectRequest,
  type NanoHostCreatorSession,
  nanoHostIncarnationIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import { NanoHostCleanupFencePendingError } from './nanohost-runtime-target-records.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';

/** Release-authored interpretation for the first existing administrative image-acquisition invocation. */
export const CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION = 'core-image-acquire/v1';

/** Core Sandbox allocation authorization committed atomically with its durable Host desired Run. */
export const CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION = 'core-sandbox-allocation/v1';

/** COORD 23:5x idle physical cleanup; each keyed operation has its own existing Core root. */
export const CORE_IDLE_CLEANUP_EXECUTION_DEFINITION = 'core-idle-cleanup/v1';
/** Exact predecessor retirement decision before a bound release refusal can be acknowledged. */
export const CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION = 'core-sandbox-release-refusal/v1';
/** Local Core acknowledgement of an immutable Harness result, never native dispatch authority. */
export const CORE_HARNESS_CONSUME_EXECUTION_DEFINITION = 'core-harness-consume/v1';
/** Exact Workspace recovery decisions; local completion never proves physical close or readmission. */
export const CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION = 'core-workspace-recovery/v1';

/** Exact suspect-only Core consumer; this definition never grants an effect by itself. */
export const CORE_CONTAINMENT_EXECUTION_DEFINITION = 'containment';

/** Kernel-only governed model-call lineage and single-Call accounting. */
export const CORE_REPAIR_EXECUTION_DEFINITION = 'core-repair/v1';

/** The Core control half of a durable scheduler attempt and its independent input obligations. */
export const CORE_SCHEDULER_EXECUTION_DEFINITION = 'core-scheduler-attempt/v1';

/** Local lifecycle receipts are independent of the backend grant's trace and writer scopes. */
export const CORE_SCHEDULER_LIFECYCLE_DEFINITION = 'core-scheduler-lifecycle/v1';

/** Observed Core identity/revision; selection must reread its owning rows before advancement. */
export interface ExecutionCandidate {
  readonly ref: ExecutionStepRef;
  readonly revision: number;
}

/** Resolves exact original journal entries for the admitted NanoHost resident page. */
export function listExecutionCandidates(
  db: CoreDb,
  after: string | null,
  page: ReturnType<NanoHostCoreReads['listDrainingResidents']>
): { readonly candidates: readonly ExecutionCandidate[]; readonly next: string | null } {
  const limit = 128;
  if (
    page.state !== 'ready' ||
    page.value.bindings.length > limit ||
    (page.value.next !== null && page.value.next === after)
  )
    throw new NanoHostCleanupFencePendingError();
  const originals = db.sqlite.prepare(`SELECT s.execution_id AS executionId,
    s.step_id AS stepId, r.revision FROM control_execution_steps s
    JOIN control_executions r ON r.id = s.execution_id
    WHERE json_extract(s.invocation_json, '$.carriage.bindingRef') = ?
      AND json_extract(s.control_json, '$.definitionVersion') = 'core-idle-cleanup/v1'
      AND json_extract(s.invocation_json, '$.carriage.operation') IN ('bridge.close', 'sandbox.delete')
      AND json_extract(s.control_json, '$.kind') <> 'consume-receipt'
    ORDER BY s.execution_id, s.step_id`);
  return {
    candidates: page.value.bindings.flatMap((binding) => {
      const candidates: ExecutionCandidate[] = (
        originals.all(binding) as { executionId: string; stepId: string; revision: number }[]
      ).map((row) => ({
        ref: {
          execution: { owner: { kind: 'server' }, executionId: row.executionId },
          stepId: row.stepId,
        },
        revision: row.revision,
      }));
      if (candidates.length > 0) return candidates;
      const refusal = db.sqlite
        .prepare(`SELECT r.id AS executionId, r.revision
        FROM control_executions r JOIN control_execution_steps s
          ON s.execution_id = r.id AND s.step_id = 'fence'
        JOIN scheduler_execution_attempts a
          ON a.attempt_id = json_extract(s.control_json, '$.attemptId')
        WHERE r.definition_version = ? AND r.work_id = ? AND r.phase = 'open'
          AND a.phase = 'closing' AND a.deadline IS NULL
          AND a.terminal_cause = 'sandbox-release-refusal' LIMIT 1`)
        .get(CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION, binding) as
        | { executionId: string; revision: number }
        | undefined;
      return refusal
        ? [
            {
              ref: {
                execution: { owner: { kind: 'server' }, executionId: refusal.executionId },
                stepId: 'fence',
              },
              revision: refusal.revision,
            },
          ]
        : [];
    }),
    next: page.value.next,
  };
}

/** Exact ownership exclusion is independent of candidate pages, resident availability and root terminality. */
export function hasIdleCleanupExecution(
  db: CoreDb,
  session: WorkerBackendSessionRecord,
  creator: NanoHostCreatorSession | null
): boolean {
  const sandboxId = nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId);
  for (const operation of ['bridge.close', 'sandbox.delete'] as const) {
    const request =
      operation === 'bridge.close'
        ? createNanoHostEffectRequest(session, session.attemptId, operation, {
            attemptId: session.attemptId,
            sandboxId,
          })
        : creator &&
          createNanoHostEffectRequest(creator, creator.attemptId, operation, {
            attemptId: creator.attemptId,
            sandboxId,
          });
    // Its producer refuses a Delete without a creator, so no such Delete journal can exist.
    if (!request) continue;
    const ref: ExecutionStepRef = {
      execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${request.requestId}` },
      stepId: `effect:${request.requestId}`,
    };
    if (
      !db.sqlite
        .prepare('SELECT 1 FROM control_executions WHERE id = ?')
        .get(ref.execution.executionId)
    )
      continue;
    const root = readRoot(db, ref.execution);
    const invocation = readExecutionJournalInvocation(db, ref);
    if (
      root.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
      root.workId !== request.requestId ||
      invocation.control.attemptId !== session.attemptId ||
      invocation.carriage.operation !== operation ||
      invocation.carriage.requestId !== request.requestId ||
      invocation.control.target?.targetId !== session.runtimeTargetId ||
      invocation.control.target.allocationRef !== invocation.carriage.bindingRef ||
      !invocation.control.authorityRefs.includes(session.sandboxBindingRef) ||
      !invocation.control.physicalFenceRefs.includes(session.originPhysicalEpoch)
    )
      throw new Error('Idle cleanup membership conflicts with its exact retained owner.');
    return true;
  }
  return false;
}

/** Release-authored interpretation for the existing Workspace Worker-Turn producers. */
export const WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION = 'workspace-worker-turn/v1';

/** Actual Workspace producers; admission, reservation and observations keep their existing owners. */
const workspaceStepKinds = new Set([
  'resolve-setup',
  'validate-setup',
  'materialize',
  'open-session',
  'inspect-session',
  'deliver-start',
  'deliver-steer',
  'collect',
  'terminal-publication',
  'cancel',
  'consume-receipt',
  'inspect-cleanup',
  'release',
]);

/** Open Worker results whose sibling steps cannot change their original authority. */
const observedWorkspaceChildKinds = new Set([
  'open-session',
  'inspect-session',
  'deliver-start',
  'deliver-steer',
  'collect',
  'consume-receipt',
]);

/** Containment uses only accepted control kinds and original authority references. */
function requireContainmentControl(control: ExecutionStepControl): void {
  if (control.definitionVersion !== CORE_CONTAINMENT_EXECUTION_DEFINITION) return;
  if (
    ![
      'fence',
      'cancel',
      'inspect-cleanup',
      'collect',
      'release',
      'consume-receipt',
      'human-wait',
    ].includes(control.kind) ||
    control.actor.kind !== 'system' ||
    control.actor.id !== 'security.containment' ||
    control.actor.responsibleUserId === null ||
    control.permittingDecisionRef === null ||
    control.authorityRefs.length === 0 ||
    !control.inputRefs.includes(control.workId) ||
    control.deadlineUnixNano === null ||
    control.retryPermitted ||
    control.retryDeclarationRef !== null
  )
    throw new Error('Containment control has no exact native producer authority.');
}

// A witness is process-local evidence, not a clock registry or a restart allowance.
const processWitness = randomUUID();

/** Returns the existing boot witness for a Core producer whose deciding writer runs in another isolate. */
export function executionJournalProcessWitness(): string {
  return processWitness;
}
const text = z.string().min(1);
const count = z.number().int().nonnegative().safe();
const integer = z.union([
  z.bigint(),
  z
    .string()
    .regex(/^(?:0|-?[1-9][0-9]*)$/)
    .transform((value) => BigInt(value)),
]);
const nano = integer.refine((value) => value >= 0n && value <= 18_446_744_073_709_551_615n);
const int64 = integer.refine(
  (value) => value >= -9_223_372_036_854_775_808n && value <= 9_223_372_036_854_775_807n
);
const double = z.preprocess(
  (value) => (typeof value === 'number' && !Number.isFinite(value) ? String(value) : value),
  z.union([
    z.number(),
    z.enum(['NaN', 'Infinity', '-Infinity', '-0']).transform((value) => Number(value)),
  ])
);
const anyValue: z.ZodType<ExecutionJournalAnyValue> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('empty') }),
    z.object({ type: z.literal('string'), value: z.string() }),
    z.object({ type: z.literal('boolean'), value: z.boolean() }),
    z.object({ type: z.literal('int'), value: int64 }),
    z.object({ type: z.literal('double'), value: double }),
    z.object({ type: z.literal('bytes'), value: z.array(z.number().int().min(0).max(255)) }),
    z.object({ type: z.literal('array'), value: z.array(anyValue) }),
    z.object({
      type: z.literal('kvlist'),
      value: z.array(z.object({ key: z.string(), value: anyValue })),
    }),
  ])
);
const attributes = z.array(z.object({ key: z.string(), value: anyValue }));
const traceId = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .refine((value) => /[1-9a-f]/.test(value));
const spanId = z
  .string()
  .regex(/^[0-9a-f]{16}$/)
  .refine((value) => /[1-9a-f]/.test(value));
const descriptor = z.object({
  attributes,
  droppedAttributesCount: count,
  schemaUrl: z.string().optional(),
});
const spanSchema: z.ZodType<ExecutionJournalSpan> = z
  .object({
    traceId,
    spanId,
    parentSpanId: spanId.optional(),
    traceState: z.string().optional(),
    flags: count.max(0xffff_ffff),
    name: text,
    kind: z.enum(['UNSPECIFIED', 'INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER']),
    startTimeUnixNano: nano,
    endTimeUnixNano: nano.nullable(),
    status: z
      .object({ code: z.enum(['UNSET', 'OK', 'ERROR']), description: z.string().optional() })
      .transform(({ description, ...status }) => ({
        ...status,
        ...(description === undefined ? {} : { description }),
      })),
    attributes,
    droppedAttributesCount: count,
    events: z.array(
      z.object({
        timeUnixNano: nano,
        name: text,
        attributes,
        droppedAttributesCount: count,
      })
    ),
    droppedEventsCount: count,
    links: z.array(
      z
        .object({
          traceId,
          spanId,
          traceState: z.string().optional(),
          flags: count.max(0xffff_ffff),
          attributes,
          droppedAttributesCount: count,
        })
        .transform(({ traceState, ...link }) => ({
          ...link,
          ...(traceState === undefined ? {} : { traceState }),
        }))
    ),
    droppedLinksCount: count,
    instrumentationScope: descriptor
      .extend({ name: text, version: z.string().optional() })
      .transform(({ version, schemaUrl, ...scope }) => ({
        ...scope,
        ...(version === undefined ? {} : { version }),
        ...(schemaUrl === undefined ? {} : { schemaUrl }),
      })),
    resource: descriptor.transform(({ schemaUrl, ...resource }) => ({
      ...resource,
      ...(schemaUrl === undefined ? {} : { schemaUrl }),
    })),
  })
  .transform(({ parentSpanId, traceState, ...span }) => ({
    ...span,
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    ...(traceState === undefined ? {} : { traceState }),
  }))
  .refine(
    (span) => span.endTimeUnixNano === null || span.endTimeUnixNano >= span.startTimeUnixNano
  );
const ownerSchema = WorkOwnerSchema;
const refSchema = z.object({ owner: ownerSchema, executionId: text });
const stepRefSchema = z.object({ execution: refSchema, stepId: text });
const definition = z.enum([
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION,
  CORE_HARNESS_CONSUME_EXECUTION_DEFINITION,
  CORE_CONTAINMENT_EXECUTION_DEFINITION,
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  CORE_REPAIR_EXECUTION_DEFINITION,
  CORE_SCHEDULER_EXECUTION_DEFINITION,
  CORE_SCHEDULER_LIFECYCLE_DEFINITION,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
]);
const controlSchema = z.object({
  definitionVersion: definition,
  kind: z.enum([
    'admit',
    'queue-capacity-wait',
    'reserve',
    'resolve-setup',
    'validate-setup',
    'materialize',
    'open-session',
    'inspect-session',
    'deliver-start',
    'deliver-steer',
    'observe',
    'collect',
    'terminal-publication',
    'cancel',
    'human-wait',
    'consume-receipt',
    'inspect-cleanup',
    'fence',
    'release',
  ]),
  target: z
    .object({ backendKind: text, targetId: text, allocationRef: text.nullable() })
    .nullable(),
  workId: text,
  operationId: text.nullable(),
  attemptId: text.nullable(),
  invocationId: text,
  actor: ActorRefSchema,
  inputRefs: z.array(text),
  outputRefs: z.array(text),
  fingerprint: text,
  permittingDecisionRef: text.nullable(),
  authorityRefs: z.array(text),
  retryDeclarationRef: text.nullable(),
  retryPermitted: z.boolean(),
  deadlineUnixNano: nano.nullable(),
  physicalFenceRefs: z.array(text),
});
const repairOutcomeSchema = z
  .strictObject({
    disposition: z.enum(['succeeded', 'failed', 'unknown']),
    inputTokens: count.optional(),
    outputTokens: count.optional(),
  })
  .transform(
    ({ disposition, inputTokens, outputTokens }): RepairCallOutcome => ({
      disposition,
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
    })
  );

const invocationSchema = z.object({
  parent: z.object({ ref: stepRefSchema, deadlineUnixNano: nano.nullable() }).nullable(),
  carriage: z.object({
    operation: text,
    requestId: text,
    sequence: count.nullable(),
    bindingRef: text.nullable(),
    schedulerPreparation: SchedulerPreparationClaimSchema.optional(),
    retirementSelection: SchedulerRetirementSelectionSchema.optional(),
    kernelGrant: KernelGrantStepSchema.optional(),
    repairTerminal: z
      .strictObject({ version: z.literal(1), outcome: repairOutcomeSchema })
      .optional(),
    kernelInput: KernelInputStepSchema.optional(),
    kernelEvidence: KernelExecutionEvidenceSchema.optional(),
    idleDeleteReceipt: CoreIdleDeleteReceiptSchema.optional(),
    imageReference: text.optional(),
  }),
  clock: z.object({ processWitness: text, admittedUnixNano: nano, admittedMonotonicNano: nano }),
});
const phase = z.enum(['open', 'closing', 'closed']);
const state = z.enum(['intent', 'completed', 'failed', 'unknown', 'cancelled']);
const rootRowSchema = z.object({
  id: text,
  schema_version: z.literal(1),
  owner_json: text,
  work_id: text,
  definition_version: definition,
  input_fingerprint: text,
  phase,
  revision: count.min(1),
  terminal_cause: text.nullable(),
  exclusion_refs_json: text,
  span_json: text,
});
const stepRowSchema = z.object({
  execution_id: text,
  step_id: text,
  schema_version: z.literal(1),
  ordinal: count.min(1),
  parent_step_id: text.nullable(),
  state,
  invocation_id: text,
  control_json: text,
  invocation_json: text,
  span_json: text,
  inspected_execution_id: text.nullable(),
  inspected_step_id: text.nullable(),
});

/** Serializes exact typed values; only typed doubles use JSON's special-value spellings. */
export function encodeExecutionJournalValue(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return item.toString();
    if (
      item &&
      typeof item === 'object' &&
      'type' in item &&
      item.type === 'double' &&
      'value' in item
    ) {
      const number = item.value;
      if (typeof number === 'number' && (!Number.isFinite(number) || Object.is(number, -0))) {
        return { ...item, value: Object.is(number, -0) ? '-0' : String(number) };
      }
    }
    return item;
  });
}

/** Decodes the retained original span with the journal's exact typed-value rules. */
export function decodeExecutionJournalSpan(value: unknown): ExecutionJournalSpan {
  return spanSchema.parse(value);
}

/** Closed native transport for the existing journal owner; decimal JSON preserves exact typed integers. */
export const ControlExecutionJournalInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('aep-snapshot-record'),
    workspaceId: z.string().min(1),
    createdAt: z.string().min(1),
    environmentPackage: AgentEnvironmentPackageSchema,
  }),
  z.strictObject({
    kind: z.literal('aep-snapshot-read-named'),
    workspaceId: z.string().min(1),
    launchId: z.string().min(1),
    snapshotId: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('aep-snapshot-require-by-id'),
    workspaceId: z.string().min(1),
    snapshotId: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('admit-sandbox-turn'),
    reservation: SandboxTurnAdmissionSchema,
    expectedContinuityBasis: FrozenThreadContinuityBasisSchema.optional(),
    readback: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal('record-sandbox-turn-session'),
    reservation: SandboxTurnAdmissionSchema,
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({
    kind: z.literal('retain-original-create'),
    attemptId: z.string().min(1),
    turnId: z.string().min(1),
    requestId: z.string().regex(/^[0-9a-f]{64}$/),
    target: z.strictObject({
      identityId: z.string().min(1),
      deploymentId: z.string().min(1),
      targetId: z.string().min(1),
    }),
    outcome: CreateReceiptOutcomeSchema,
  }),
  z.strictObject({
    kind: z.literal('retain-original-stop'),
    attemptId: z.string().min(1),
    turnId: z.string().min(1),
    proofJson: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('task-retirement'),
    workspaceId: z.string().min(1),
    dbGeneration: z.number().int().positive(),
    taskId: z.string().min(1),
    threadId: z.string().min(1),
    stopOriginalKey: z.string().min(1),
  }),
  z.object({ kind: z.literal('intent'), inputJson: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal('settle'),
      inputJson: z.string().min(1),
      consumeIntentJson: z.string().min(1).optional(),
    })
    .strict(),
]);
/** One existing journal mutation, never a SQL or callback transport. */
export type ControlExecutionJournalInput = z.infer<typeof ControlExecutionJournalInputSchema>;

/** Parses lossless intent framing before the existing synchronous owner validates the transition. */
export function decodeExecutionJournalIntent(inputJson: string): ExecutionJournalIntent {
  return z
    .object({
      execution: z
        .object({
          ref: refSchema,
          definitionVersion: definition,
          workId: text,
          fingerprint: text,
          exclusionRefs: z.array(text),
          span: spanSchema.refine((value) => value.endTimeUnixNano === null),
        })
        .strict(),
      stepId: text,
      parentStepId: text.nullable(),
      control: controlSchema,
      parent: invocationSchema.shape.parent,
      carriage: invocationSchema.shape.carriage,
      inspectedStep: stepRefSchema.nullable(),
      span: spanSchema.refine((value) => value.endTimeUnixNano === null),
    })
    .strict()
    .parse(JSON.parse(inputJson)) as ExecutionJournalIntent;
}

/** Parses lossless conditional settlement framing without changing its original comparison fields. */
export function decodeExecutionJournalSettlement(inputJson: string): ExecutionJournalSettlement {
  return z
    .object({
      ref: stepRefSchema,
      expectedExecutionRevision: count.min(1),
      observedChild: z
        .strictObject({
          control: controlSchema,
          parent: invocationSchema.shape.parent,
          carriage: invocationSchema.shape.carriage,
          inspectedStep: stepRefSchema.nullable(),
        })
        .optional(),
      state: state.exclude(['intent']),
      outputRefs: z.array(text),
      span: spanSchema.refine((value) => value.endTimeUnixNano !== null),
      nextPhase: phase,
      terminalCause: text.nullable(),
      exclusionRefs: z.array(text),
    })
    .strict()
    .parse(JSON.parse(inputJson)) as ExecutionJournalSettlement;
}

/** Decodes the actual native invocation, including its worker-owned remaining-time calculation. */
export function decodeExecutionJournalInvocation(value: string): ExecutionInvocation {
  return z
    .object({
      ref: stepRefSchema,
      state,
      control: controlSchema,
      ...invocationSchema.shape,
      remainingMs: z.number().nonnegative().finite(),
    })
    .strict()
    .parse(JSON.parse(value));
}

/** Decodes an ended native step without coercing an open intent into completion. */
export function decodeEndedExecutionStep(value: string): EndedExecutionStep {
  return z
    .object({
      ref: stepRefSchema,
      state: state.exclude(['intent']),
      control: controlSchema,
      rootSpanId: spanId,
      span: spanSchema.refine((item) => item.endTimeUnixNano !== null),
    })
    .strict()
    .parse(JSON.parse(value)) as EndedExecutionStep;
}

/** Identifies the local Stop proof linked to one original Workspace release. */
export const originalWorkspaceStopPrefix = 's5-stop:';
/** Prefix of the exact local no-carriage proof attached to a sealed inspection. */
export const sealedWorkspaceInspectionPrefix = 'worker.no-send/v1:';
const verifiedWorkspaceStop = Symbol('verified-workspace-stop');

/** Applies original Stop or sealed-command evidence after the Workspace worker verifies its peers. */
export function applyOriginalWorkspaceStop(
  db: WorkspaceDb,
  value: Extract<ControlExecutionJournalInput, { kind: 'intent' | 'settle' }>,
  verifyIntent: (db: WorkspaceDb, intent: ExecutionJournalIntent, launchId: string) => void
): string {
  return applyControlExecutionJournal(db, value, verifyIntent, undefined, verifiedWorkspaceStop);
}

/** Applies one existing Workspace journal mutation on the admitted writer, with exact Turn lineage. */
export function applyControlExecutionJournal(
  db: WorkspaceDb,
  value: ControlExecutionJournalInput,
  verifyIntent: (db: WorkspaceDb, intent: ExecutionJournalIntent, launchId: string) => void,
  verifiedUntouchedPreparation?: true,
  authority?: typeof verifiedWorkspaceStop
): string {
  if (isMainThread || !db.sqlite.inTransaction)
    throw new Error('Workspace execution mutations require the native writer transaction.');
  const command = ControlExecutionJournalInputSchema.parse(value);
  if (
    command.kind === 'aep-snapshot-record' ||
    command.kind === 'aep-snapshot-read-named' ||
    command.kind === 'aep-snapshot-require-by-id' ||
    command.kind === 'retain-original-stop' ||
    command.kind === 'retain-original-create' ||
    command.kind === 'admit-sandbox-turn' ||
    command.kind === 'record-sandbox-turn-session' ||
    command.kind === 'task-retirement'
  )
    throw new Error('Guarded journal decision requires both admitted proof owners.');
  const input =
    command.kind === 'intent'
      ? decodeExecutionJournalIntent(command.inputJson)
      : decodeExecutionJournalSettlement(command.inputJson);
  const ref = 'execution' in input ? input.execution.ref : input.ref.execution;
  const stepId = 'stepId' in input ? input.stepId : input.ref.stepId;
  if (
    authority === verifiedWorkspaceStop &&
    !stepId.startsWith(originalWorkspaceStopPrefix) &&
    !(
      'outputRefs' in input &&
      input.outputRefs?.some((value) => value.startsWith(sealedWorkspaceInspectionPrefix))
    )
  )
    throw new Error('The protected Workspace entry requires its original Stop step.');
  if (stepId.startsWith(`${workerCollectionLossKind}:`))
    throw new Error('Collection loss belongs to the guarded native journal owner.');
  const workId = 'execution' in input ? input.execution.workId : readRoot(db, ref).workId;
  if (ref.owner.kind !== 'workspace' || ref.owner.workspaceId !== db.workspaceId)
    throw new Error('Workspace execution owner conflicts.');
  const turn = db.db.get<{ record_json: string; thread_id: string }>(
    sql`SELECT record_json, thread_id FROM control_turns WHERE id=${workId}`
  );
  if (!turn) throw new Error('Workspace execution requires its admitted Turn.');
  // Materialization precedes T1. The first intent is checked against the Core attempt by the writer.
  const run = readTurnSandboxRun(db.sqlite, {
    workspaceId: db.workspaceId,
    threadId: turn.thread_id,
    turnId: workId,
  });
  const record = {
    owner: JSON.parse(turn.record_json).owner,
    launchId:
      run?.launch.launchId ??
      readMaterializationLaunch(db.sqlite, workId) ??
      ('execution' in input && input.control.kind === 'materialize'
        ? input.control.authorityRefs[1]
        : null),
  };
  if (!isDeepStrictEqual(record.owner, ref.owner) || !record.launchId)
    throw new Error('Workspace execution requires its actual Worker binding.');
  const roots = db.sqlite
    .prepare('SELECT id FROM control_executions WHERE work_id=?')
    .all(workId) as { id: string }[];
  if (roots.some((root) => root.id !== ref.executionId))
    throw new Error('Workspace execution root conflicts.');
  if (command.kind === 'intent') {
    const intent = input as ExecutionJournalIntent;
    verifyIntent(db, intent, record.launchId);
    return encodeExecutionJournalValue(
      writeExecutionJournalIntent(db, intent, undefined, authority)
    );
  }
  const settlement = input as ExecutionJournalSettlement;
  if (settlement.outputRefs?.some((value) => value.startsWith(`${workerCollectionLossKind}:`)))
    throw new Error('Collection loss requires the guarded native journal decision.');
  if (settlement.state === 'cancelled' && !verifiedUntouchedPreparation) {
    const original = storedStep(db, settlement.ref);
    if (
      original.root.definitionVersion === WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION &&
      original.control.kind === 'release' &&
      db.sqlite
        .prepare(`SELECT 1 FROM control_execution_steps
        WHERE execution_id=? AND state='completed'
          AND json_extract(control_json,'$.attemptId')=?
          AND json_extract(invocation_json,'$.carriage.operation')='worker.materialize' LIMIT 1`)
        .get(ref.executionId, original.control.attemptId)
    )
      throw new Error('Cancelling a materialized Worker release requires its admitted PRE proof.');
  }
  const ended = settleExecutionJournalStep(
    db,
    settlement.observedChild
      ? observedWorkspaceChildSettlement(db, settlement, settlement.observedChild, record.launchId)
      : settlement,
    authority
  );
  if (command.consumeIntentJson) {
    const consume = decodeExecutionJournalIntent(command.consumeIntentJson);
    if (
      !isDeepStrictEqual(consume.execution.ref, ref) ||
      consume.execution.workId !== workId ||
      consume.control.kind !== 'consume-receipt' ||
      consume.control.operationId !== ended.control.operationId ||
      !isDeepStrictEqual(consume.inspectedStep, settlement.ref) ||
      !isDeepStrictEqual(consume.carriage, storedStep(db, settlement.ref).invocation.carriage) ||
      (settlement.observedChild &&
        !matchesObservedChildConsumption(ended.control, settlement.outputRefs[0], consume))
    )
      throw new Error('Receipt consumption conflicts with its original outcome.');
    // The existing request savepoint makes the observed outcome and ACK obligation indivisible.
    writeExecutionJournalIntent(db, consume);
  }
  return encodeExecutionJournalValue(ended);
}

/** Chooses only the revision again while the admitted Workspace writer owns the transaction. */
function observedWorkspaceChildSettlement(
  db: WorkspaceDb,
  settlement: ExecutionJournalSettlement,
  original: NonNullable<ExecutionJournalSettlement['observedChild']>,
  launchId: string
): ExecutionJournalSettlement {
  const stored = storedStep(db, settlement.ref);
  const { root, row, control, invocation, span } = stored;
  if (
    row.state !== 'intent' ||
    root.phase !== 'open' ||
    settlement.nextPhase !== root.phase ||
    settlement.terminalCause !== root.terminalCause ||
    !isDeepStrictEqual(settlement.exclusionRefs, root.exclusionRefs) ||
    settlement.expectedExecutionRevision > root.revision ||
    (control.operationId !== null && !observedWorkspaceChildKinds.has(control.kind)) ||
    control.attemptId === null ||
    !isDeepStrictEqual(control.authorityRefs, [root.workId, launchId, control.attemptId]) ||
    !isDeepStrictEqual(control, original.control) ||
    !isDeepStrictEqual(invocation.parent, original.parent) ||
    !isDeepStrictEqual(invocation.carriage, original.carriage) ||
    (original.inspectedStep !== null &&
      !isDeepStrictEqual(original.inspectedStep.execution.owner, root.ref.owner)) ||
    row.inspected_execution_id !== (original.inspectedStep?.execution.executionId ?? null) ||
    row.inspected_step_id !== (original.inspectedStep?.stepId ?? null) ||
    !isDeepStrictEqual({ ...settlement.span, endTimeUnixNano: null, status: span.status }, span) ||
    (control.kind === 'consume-receipt' &&
      !isDeepStrictEqual(settlement.outputRefs, control.inputRefs))
  )
    throw new Error('Observed Workspace child settlement conflicts with its original authority.');
  if (control.operationId === null && !hasAcknowledgedHarnessWait(db, settlement, stored))
    throw new Error('Observed Harness wait requires its original completed child and receipt.');
  return { ...settlement, expectedExecutionRevision: root.revision };
}

/** Workspace wait carriers produced by queueAndWaitForHarnessOperation's successful branch. */
const harnessWaitOperations = new Map<ExecutionStepControl['kind'], string>([
  ['open-session', 'session.open'],
  ['inspect-session', 'session.inspect'],
  ['deliver-start', 'turn.start'],
  ['deliver-steer', 'turn.steer'],
  ['cancel', 'turn.interrupt'],
  ['inspect-cleanup', 'session.close'],
]);

/** A wait can rebase only after the one original Harness command and its ACK are complete. */
function hasAcknowledgedHarnessWait(
  db: WorkspaceDb,
  settlement: ExecutionJournalSettlement,
  wait: ReturnType<typeof storedStep>
): boolean {
  const operation = harnessWaitOperations.get(wait.control.kind);
  const { carriage, parent } = wait.invocation;
  const [operationId] = settlement.outputRefs;
  if (
    settlement.state !== 'completed' ||
    settlement.outputRefs.length !== 1 ||
    !operation ||
    carriage.operation !== `worker.${operation}.wait` ||
    carriage.bindingRef === null ||
    carriage.sequence !== null ||
    parent !== null ||
    wait.row.parent_step_id !== null ||
    wait.row.inspected_step_id !== null
  )
    return false;

  const execution = settlement.ref.execution;
  const children = db.sqlite
    .prepare(`SELECT step_id FROM control_execution_steps
      WHERE execution_id = ? AND parent_step_id = ? LIMIT 2`)
    .all(execution.executionId, settlement.ref.stepId) as { step_id: string }[];
  if (children.length !== 1) return false;
  const childRef = { execution, stepId: children[0]!.step_id };
  const child = storedStep(db, childRef);
  const childCarriage = child.invocation.carriage;
  const [fingerprint] = child.control.outputRefs;
  if (
    child.row.state !== 'completed' ||
    child.control.kind !== wait.control.kind ||
    child.control.attemptId !== wait.control.attemptId ||
    child.control.operationId !== operationId ||
    childCarriage.operation !== operation ||
    childCarriage.requestId !== operationId ||
    childCarriage.sequence === null ||
    childCarriage.bindingRef !== carriage.bindingRef ||
    !isDeepStrictEqual(child.control.actor, wait.control.actor) ||
    !isDeepStrictEqual(child.control.authorityRefs, wait.control.authorityRefs) ||
    !isDeepStrictEqual(child.control.target, wait.control.target) ||
    !isDeepStrictEqual(child.invocation.parent, {
      ref: settlement.ref,
      deadlineUnixNano: wait.control.deadlineUnixNano,
    }) ||
    child.span.parentSpanId !== wait.span.spanId ||
    child.control.outputRefs.length !== 1 ||
    fingerprint === undefined ||
    !/^[a-f0-9]{64}$/.test(fingerprint)
  )
    return false;

  const receipts = db.sqlite
    .prepare(`SELECT step_id FROM control_execution_steps
      WHERE inspected_execution_id = ? AND inspected_step_id = ? AND execution_id = ?
      AND json_extract(control_json, '$.kind') = 'consume-receipt' LIMIT 2`)
    .all(execution.executionId, childRef.stepId, execution.executionId) as { step_id: string }[];
  if (receipts.length !== 1) return false;
  const receipt = storedStep(db, { execution, stepId: receipts[0]!.step_id });
  return (
    receipt.row.state === 'completed' &&
    isDeepStrictEqual(receipt.invocation.carriage, childCarriage) &&
    matchesObservedChildConsumption(
      child.control,
      fingerprint,
      {
        control: receipt.control,
        parent: receipt.invocation.parent,
        parentStepId: receipt.row.parent_step_id,
      },
      [fingerprint]
    )
  );
}

/** A consume obligation must carry the same original result and authority in the same savepoint. */
function matchesObservedChildConsumption(
  control: ExecutionStepControl,
  result: string | undefined,
  consume: Pick<ExecutionJournalIntent, 'control' | 'parent' | 'parentStepId'>,
  outputRefs: readonly string[] = []
): boolean {
  return (
    control.operationId !== null &&
    result !== undefined &&
    consume.parent === null &&
    consume.parentStepId === null &&
    isDeepStrictEqual(consume.control, {
      ...control,
      kind: 'consume-receipt',
      target: null,
      invocationId: consume.control.invocationId,
      inputRefs: [result],
      outputRefs,
      fingerprint: commandInputHash({ child: control.fingerprint, result }),
      deadlineUnixNano: null,
    })
  );
}

/** Parses known fields while refusing unknown core versions, tags and malformed required content. */
function decode<T>(schema: z.ZodType<T>, bytes: string): T {
  return schema.parse(JSON.parse(bytes));
}

/** Reads one stored execution and one stored step without asking who may continue them. */
export function readKeptExecution(value: unknown): void {
  const row = rootRowSchema.parse(value);
  decode(ownerSchema, row.owner_json);
  decode(spanSchema, row.span_json);
  decode(z.array(text), row.exclusion_refs_json);
}
export function readKeptExecutionStep(value: unknown) {
  const row = stepRowSchema.parse(value);
  const control = decode(controlSchema, row.control_json);
  decode(invocationSchema, row.invocation_json);
  decode(spanSchema, row.span_json);
  return control;
}

/** Enforces the physical owner and prevents a primitive from opening its own transaction. */
function requireWriter(db: CoreDb | WorkspaceDb, ref: ExecutionJournalRef): void {
  requireScope(db, ref.owner);
  refSchema.parse(ref);
  if (!db.sqlite.inTransaction)
    throw new Error('Execution journal requires the owning transaction.');
}

/** Requires the caller's physical database and disclosure owner to name the same authority. */
function requireScope(db: CoreDb | WorkspaceDb, owner: WorkOwner): void {
  ownerSchema.parse(owner);
  if (
    db.scope === 'core'
      ? owner.kind !== 'server'
      : owner.kind !== 'workspace' || owner.workspaceId !== db.workspaceId
  ) {
    throw new Error('Execution journal scope or owner conflicts.');
  }
}

/** Refuses a known definition used in the wrong physical scope, not just unknown versions. */
function requireDefinition(db: CoreDb | WorkspaceDb, value: string): void {
  const admitted =
    db.scope === 'core'
      ? value === CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION ||
        value === CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION ||
        value === CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
        value === CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION ||
        value === CORE_HARNESS_CONSUME_EXECUTION_DEFINITION ||
        value === CORE_CONTAINMENT_EXECUTION_DEFINITION ||
        value === CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION ||
        value === CORE_REPAIR_EXECUTION_DEFINITION ||
        value === CORE_SCHEDULER_EXECUTION_DEFINITION ||
        value === CORE_SCHEDULER_LIFECYCLE_DEFINITION
      : value === WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION;
  if (!admitted) throw new Error('Execution definition conflicts with its physical owner.');
}

/** Reads an exact root; absence, invalid metadata and unknown definitions fail closed. */
function readRoot(db: CoreDb | WorkspaceDb, ref: ExecutionJournalRef): ExecutionJournalExecution {
  requireScope(db, ref.owner);
  refSchema.parse(ref);
  const row = rootRowSchema.parse(
    db.sqlite.prepare('SELECT * FROM control_executions WHERE id = ?').get(ref.executionId)
  );
  const owner = decode(ownerSchema, row.owner_json);
  requireDefinition(db, row.definition_version);
  if (!isDeepStrictEqual(owner, ref.owner)) throw new Error('Execution owner conflicts.');
  const span = decode(spanSchema, row.span_json);
  if ((row.phase === 'closed') !== (span.endTimeUnixNano !== null)) {
    throw new Error('Execution root phase conflicts with its span.');
  }
  const steps = db.sqlite
    .prepare(
      "SELECT step_id FROM control_execution_steps WHERE execution_id = ? AND state = 'intent' ORDER BY ordinal"
    )
    .all(row.id) as { step_id: string }[];
  return {
    ref,
    definitionVersion: row.definition_version,
    workId: row.work_id,
    fingerprint: row.input_fingerprint,
    phase: row.phase,
    revision: row.revision,
    terminalCause: row.terminal_cause,
    exclusionRefs: decode(z.array(text), row.exclusion_refs_json),
    span,
    openSteps: steps.map((step) => ({ execution: ref, stepId: text.parse(step.step_id) })),
  };
}

/** Shares the existing validated root read with native causal admission; SQL remains the deciding owner. */
export { readRoot as readExecutionJournalRoot };

/** Decodes retained step facts without interpreting diagnostic values as control authority. */
function storedStep(
  db: CoreDb | WorkspaceDb,
  ref: ExecutionStepRef,
  preloadedRoot?: ExecutionJournalExecution
) {
  stepRefSchema.parse(ref);
  const root = preloadedRoot ?? readRoot(db, ref.execution);
  const row = stepRowSchema.parse(
    db.sqlite
      .prepare('SELECT * FROM control_execution_steps WHERE execution_id = ? AND step_id = ?')
      .get(ref.execution.executionId, ref.stepId)
  );
  const control = decode(controlSchema, row.control_json);
  requireContainmentControl(control);
  if (
    db.scope === 'core' &&
    root.definitionVersion === CORE_IDLE_CLEANUP_EXECUTION_DEFINITION &&
    !['inspect-cleanup', 'collect', 'release', 'consume-receipt'].includes(control.kind)
  )
    throw new Error('Core idle cleanup step has no admitted producer.');
  if (
    root.definitionVersion === CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION &&
    !['admit', 'inspect-cleanup'].includes(control.kind) &&
    !(
      control.kind === 'consume-receipt' &&
      root.ref.executionId.startsWith(retirementInspectionPrefix)
    )
  )
    throw new Error('Core recovery step has no admitted producer.');
  if (
    root.definitionVersion === CORE_HARNESS_CONSUME_EXECUTION_DEFINITION &&
    control.kind !== 'consume-receipt'
  )
    throw new Error('Core Harness consumption has no admitted producer.');
  if (db.scope === 'workspace' && !workspaceStepKinds.has(control.kind)) {
    throw new Error('Workspace execution step has no admitted producer.');
  }
  if (
    root.definitionVersion === CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION &&
    control.kind !== 'fence'
  )
    throw new Error('Core Sandbox release refusal has no admitted producer.');
  const invocation = decode(invocationSchema, row.invocation_json);
  if (
    invocation.carriage.retirementSelection &&
    (root.definitionVersion !== CORE_SCHEDULER_LIFECYCLE_DEFINITION ||
      control.kind !== 'resolve-setup')
  )
    throw new Error('Attempt retirement selection is outside its finalized setup.');
  if (
    invocation.carriage.idleDeleteReceipt &&
    (root.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
      control.kind !== 'consume-receipt' ||
      invocation.carriage.operation !== 'sandbox.delete')
  )
    throw new Error('Idle Delete receipt is outside its owning consumption.');
  if (
    invocation.carriage.kernelInput &&
    (root.definitionVersion !== CORE_SCHEDULER_EXECUTION_DEFINITION ||
      (invocation.carriage.kernelInput.kind === 'input-obligation'
        ? control.kind !== 'admit'
        : control.kind !== 'observe' && control.kind !== 'consume-receipt'))
  )
    throw new Error('Input proof is outside its Core scheduler step.');

  requireKernelExecutionCarriage(root.definitionVersion, control, invocation.carriage);
  const span = decode(spanSchema, row.span_json);
  if (
    control.invocationId !== row.invocation_id ||
    control.definitionVersion !== root.definitionVersion ||
    control.workId !== root.workId ||
    (row.state === 'intent') !== (span.endTimeUnixNano === null) ||
    (row.state === 'unknown' && span.status.code !== 'ERROR')
  ) {
    throw new Error('Execution step conflicts with retained authority.');
  }
  if ((row.inspected_execution_id === null) !== (row.inspected_step_id === null)) {
    throw new Error('Execution inspection reference is incomplete.');
  }
  return { root, row, control, invocation, span };
}

/** Computes a conservative allowance from this live process's original anchor, never from reopening. */
export function readExecutionJournalInvocation(
  db: CoreDb | WorkspaceDb,
  ref: ExecutionStepRef,
  ancestors = new Set<string>()
): ExecutionInvocation {
  const identity = encodeExecutionJournalValue(ref);
  if (ancestors.has(identity)) throw new Error('Execution parent lineage contains a cycle.');
  ancestors.add(identity);
  const stored = storedStep(db, ref);
  const { clock } = stored.invocation;
  const expiry = stored.control.deadlineUnixNano;
  let remainingMs = 0;
  if (stored.row.state === 'intent' && clock.processWitness === processWitness && expiry !== null) {
    const now = BigInt(Date.now()) * 1_000_000n;
    const elapsed = process.hrtime.bigint() - clock.admittedMonotonicNano;
    if (elapsed >= 0n && now >= clock.admittedUnixNano) {
      const wallRemaining = Number(expiry - now);
      const monotonicRemaining = Number(expiry - clock.admittedUnixNano - elapsed);
      const remaining = Math.min(wallRemaining, monotonicRemaining);
      if (remaining > 0) remainingMs = remaining / 1_000_000;
    }
  }
  const parent = stored.invocation.parent;
  if (parent !== null && remainingMs > 0) {
    const originalParent = readExecutionJournalInvocation(db, parent.ref, ancestors);
    if (
      parent.deadlineUnixNano !== originalParent.control.deadlineUnixNano ||
      (parent.deadlineUnixNano !== null && (expiry === null || expiry > parent.deadlineUnixNano))
    ) {
      throw new Error('Execution parent cap conflicts.');
    }
    remainingMs = Math.min(remainingMs, originalParent.remainingMs);
  }
  return {
    ref,
    state: stored.row.state,
    control: stored.control,
    ...stored.invocation,
    remainingMs,
  };
}

/** Reads the exact original obligations of a Worker Turn that never entered effect delivery. */
export function readUnusedWorkerTurnJournal(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  pkg: AgentEnvironmentPackage
) {
  const roots = workspace.sqlite
    .prepare('SELECT id FROM control_executions WHERE work_id=? LIMIT 2')
    .all(attempt.turnId) as { id: string }[];
  if (roots.length !== 1) return;
  const ref: ExecutionJournalRef = {
    owner: { kind: 'workspace', workspaceId: workspace.workspaceId },
    executionId: roots[0]!.id,
  };
  const root = readRoot(workspace, ref);
  const rows = workspace.sqlite
    .prepare('SELECT step_id, span_json FROM control_execution_steps WHERE execution_id=? LIMIT 4')
    .all(ref.executionId) as { step_id: string; span_json: string }[];
  if (rows.length !== 3) return;
  const steps = rows.map((row) =>
    readExecutionJournalInvocation(workspace, {
      execution: ref,
      stepId: row.step_id,
    })
  );
  const materialize = steps.find(({ control }) => control.kind === 'materialize');
  const release = steps.find(({ control }) => control.kind === 'release');
  const terminal = steps.find(({ control }) => control.kind === 'terminal-publication');
  if (!materialize || !release || !terminal) return;
  const fingerprint = commandInputHash({
    turnId: attempt.turnId,
    attemptId: attempt.attemptId,
    bindingRef: attempt.bindingRef,
    packageSnapshotId: pkg.snapshotId,
  });
  if (
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    root.workId !== attempt.turnId ||
    root.fingerprint !== fingerprint ||
    !isDeepStrictEqual(
      root.exclusionRefs,
      root.phase === 'closed' ? [] : [attempt.attemptId, attempt.bindingRef]
    ) ||
    !materialize.control.target ||
    materialize.control.target.allocationRef !== attempt.bindingRef ||
    materialize.control.target.backendKind !== pkg.backend.preferred ||
    !isDeepStrictEqual(release.control.target, materialize.control.target) ||
    terminal.control.target !== null ||
    steps.some(
      ({ control, carriage, parent }) =>
        control.attemptId !== attempt.attemptId ||
        control.operationId !== null ||
        control.permittingDecisionRef !== null ||
        control.fingerprint !== fingerprint ||
        !isDeepStrictEqual(control.actor, pkg.scope.triggerActor) ||
        !isDeepStrictEqual(control.inputRefs, [attempt.turnId, pkg.snapshotId]) ||
        !isDeepStrictEqual(control.authorityRefs, [
          attempt.turnId,
          attempt.launchId,
          attempt.attemptId,
        ]) ||
        control.physicalFenceRefs.length !== 0 ||
        control.retryPermitted ||
        control.retryDeclarationRef !== null ||
        control.deadlineUnixNano !== null ||
        parent !== null ||
        carriage.operation !== `worker.${control.kind}` ||
        carriage.requestId !== (pkg.scope.requestId ?? attempt.turnId) ||
        carriage.sequence !== null ||
        carriage.bindingRef !== attempt.bindingRef ||
        (control.kind !== 'terminal-publication' && control.outputRefs.length !== 0)
    )
  )
    return;
  const untouched = materialize.state === 'intent' && release.state === 'intent';
  const expectedPhase =
    terminal.state === 'intent' ? 'open' : release.state === 'cancelled' ? 'closed' : 'closing';
  if (
    root.phase !== expectedPhase ||
    (terminal.state === 'intent'
      ? !untouched || root.terminalCause !== null || terminal.control.outputRefs.length !== 0
      : terminal.state !== 'completed' ||
        root.terminalCause !== 'failed' ||
        !['intent', 'cancelled'].includes(materialize.state) ||
        !['intent', 'cancelled'].includes(release.state) ||
        (release.state === 'cancelled' && materialize.state !== 'cancelled'))
  )
    return;
  return { root, rows, materialize, release, terminal, untouched };
}

/** Reads an ended step with its original root span identity; open intents are not exportable. */
function endedStep(
  db: CoreDb | WorkspaceDb,
  ref: ExecutionStepRef,
  preloadedRoot?: ExecutionJournalExecution
): EndedExecutionStep {
  const stored = storedStep(db, ref, preloadedRoot);
  if (stored.row.state === 'intent' || stored.span.endTimeUnixNano === null)
    throw new Error('Execution step has not ended.');
  return {
    ref,
    state: stored.row.state,
    control: stored.control,
    rootSpanId: stored.root.span.spanId,
    span: { ...stored.span, endTimeUnixNano: stored.span.endTimeUnixNano },
  };
}

/** Reads the exact completed or failed Workspace/Core occurrence on its current snapshot. */
export { endedStep as readExecutionJournalEndedStep };

/** Projects ended steps in their stored order on the same snapshot as the supplied root. */
export function readExecutionJournalEndedSteps(
  db: CoreDb | WorkspaceDb,
  root: ExecutionJournalExecution
) {
  const { ref } = root;
  const rows = db.sqlite
    .prepare(
      "SELECT step_id FROM control_execution_steps WHERE execution_id = ? AND state <> 'intent' ORDER BY ordinal"
    )
    .all(ref.executionId) as { step_id: string }[];
  return rows.map((row) =>
    endedStep(db, { execution: ref, stepId: text.parse(row.step_id) }, root)
  );
}

/** Reads the original linked inspection projection on the deciding connection without an async boundary. */
export function readExecutionJournalLinkedInspections(
  db: CoreDb | WorkspaceDb,
  ref: ExecutionStepRef
) {
  const owner = ref.execution.owner;
  requireScope(db, owner);
  const root = storedStep(db, ref).root;
  const rows = db.sqlite
    .prepare(
      "SELECT execution_id, step_id FROM control_execution_steps WHERE inspected_execution_id = ? AND inspected_step_id = ? AND state <> 'intent' ORDER BY execution_id, ordinal"
    )
    .all(ref.execution.executionId, ref.stepId) as { execution_id: string; step_id: string }[];
  return rows.map((row) => ({
    inspectedStep: ref,
    inspection: endedStep(
      db,
      {
        execution: { owner, executionId: row.execution_id },
        stepId: row.step_id,
      },
      row.execution_id === ref.execution.executionId ? root : undefined
    ),
  }));
}

/** Checks the linked cleanup inspection that lets a Worker release cover an unknown step. */
function hasLinkedWorkerCleanupInspection(
  db: CoreDb | WorkspaceDb,
  original: ExecutionStepRef,
  attemptId: string | null,
  releaseRefs: readonly string[]
): boolean {
  const proofs = db.sqlite
    .prepare(`SELECT step_id FROM control_execution_steps
      WHERE execution_id=? AND inspected_execution_id=? AND inspected_step_id=?
        AND state='completed'`)
    .all(original.execution.executionId, original.execution.executionId, original.stepId) as {
    step_id: string;
  }[];
  return proofs.some(({ step_id }) => {
    const proof = storedStep(db, { execution: original.execution, stepId: step_id });
    return (
      proof.control.kind === 'inspect-cleanup' &&
      proof.control.attemptId === attemptId &&
      isDeepStrictEqual(proof.control.outputRefs, releaseRefs)
    );
  });
}

/** Verifies the retained release and linked cleanup for one unknown Worker Turn occurrence. */
export function hasGovernedWorkerTurnCleanup(
  db: WorkspaceDb,
  ref: ExecutionStepRef,
  coreFenceRef: string
): boolean {
  const original = storedStep(db, ref);
  if (
    original.row.state !== 'unknown' ||
    original.root.phase !== 'closed' ||
    original.root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION
  )
    return false;
  const rows = db.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
      WHERE execution_id=? AND json_extract(control_json,'$.attemptId')=?
        AND json_extract(invocation_json,'$.carriage.operation')='worker.release'
        AND state='completed' LIMIT 2`)
    .all(ref.execution.executionId, original.control.attemptId) as { stepId: string }[];
  if (rows.length !== 1) return false;
  const release = storedStep(db, { execution: ref.execution, stepId: rows[0]!.stepId });
  return (
    release.control.kind === 'release' &&
    isDeepStrictEqual(release.control.outputRefs, [coreFenceRef]) &&
    release.invocation.carriage.bindingRef === original.invocation.carriage.bindingRef &&
    hasLinkedWorkerCleanupInspection(
      db,
      ref,
      original.control.attemptId,
      release.control.outputRefs
    )
  );
}

/**
 * Creates a read-only view over the caller's existing owning connection; it opens no database or timer.
 * @param db Existing connection selected under current scope admission.
 * @param owner Current disclosure owner, never inferred from correlation or a path.
 * @returns Lossless history readers; retained facts grant no execution authority.
 * @throws For unsupported scope or missing, corrupt, conflicting or unknown required authority.
 */
export function createExecutionStepJournalReader(
  db: CoreDb | WorkspaceDb,
  owner: WorkOwner
): ExecutionStepJournalReader {
  requireScope(db, owner);
  /** Checks each supplied reference against the construction owner before SQL. */
  const check = (ref: ExecutionJournalRef): void => {
    if (!isDeepStrictEqual(ref.owner, owner)) throw new Error('Execution reader owner conflicts.');
  };
  return {
    async readExecution(ref) {
      check(ref);
      return readRoot(db, ref);
    },
    async readInvocation(ref) {
      check(ref.execution);
      return readExecutionJournalInvocation(db, ref);
    },
    async readEndedSteps(ref) {
      check(ref);
      const root = readRoot(db, ref);
      return readExecutionJournalEndedSteps(db, root);
    },
    async readLinkedInspections(ref) {
      check(ref.execution);
      return readExecutionJournalLinkedInspections(db, ref);
    },
  };
}

const createReservationPrefix = 'worker-storage:reservation:';

/** Identifies the tracked reservation on the exact original Create step. */
export function nanoHostCreateReservationRef(
  requestId: string,
  generation: string | number,
  state: 'prepared' | 'requested'
): string {
  return `${createReservationPrefix}${requestId}:${generation}:${state}`;
}

/** Reads Core's reservation record without inferring it from a Native binding. */
export function readNanoHostCreateReservationState(
  control: ExecutionStepControl,
  carriage: ExecutionInvocation['carriage']
): 'prepared' | 'requested' | null {
  if (control.kind !== 'materialize' || carriage.operation !== 'sandbox.create') return null;
  const refs = control.authorityRefs.filter((ref) => ref.startsWith(createReservationPrefix));
  if (refs.length === 0) return null;
  const requestId = carriage.requestId;
  const generation = control.inputRefs[3];
  if (
    refs.length !== 1 ||
    refs[0] !== control.authorityRefs.at(-1) ||
    control.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    !requestId ||
    !/^[0-9a-f]{64}$/.test(requestId) ||
    control.operationId !== requestId ||
    !control.attemptId ||
    !generation ||
    !/^[1-9][0-9]*$/.test(generation) ||
    !Number.isSafeInteger(Number(generation))
  )
    throw new Error('NanoHost Create reservation record conflicts.');
  if (refs[0] === nanoHostCreateReservationRef(requestId, generation, 'prepared'))
    return 'prepared';
  if (refs[0] === nanoHostCreateReservationRef(requestId, generation, 'requested'))
    return 'requested';
  throw new Error('NanoHost Create reservation record conflicts.');
}

const verifiedKernelStep = Symbol('verified-kernel-step');
const verifiedIdleDelete = Symbol('verified-idle-delete');
const verifiedRetirementInspection = Symbol('verified-retirement-inspection');
const retirementInspectionPrefix = 'storage-inspect:';

/** Addresses the original inspection on the existing Core recovery journal. */
export function retirementInspectionRef(requestId: string): ExecutionStepRef {
  return {
    execution: {
      owner: { kind: 'server' },
      executionId: `${retirementInspectionPrefix}${requestId}`,
    },
    stepId: `effect:${requestId}`,
  };
}

/** Writes the original admitted inspection or its authenticated linked consumption. */
export function writeRetirementInspectionStep(db: CoreDb, intent: ExecutionJournalIntent) {
  const ref = intent.carriage.requestId && retirementInspectionRef(intent.carriage.requestId);
  if (
    !ref ||
    intent.execution.definitionVersion !== CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION ||
    intent.carriage.operation !== 'storage.inspect' ||
    !isDeepStrictEqual(ref.execution, intent.execution.ref) ||
    (intent.control.kind === 'consume-receipt'
      ? intent.stepId !== `${ref.stepId}:consume` || !isDeepStrictEqual(intent.inspectedStep, ref)
      : intent.control.kind !== 'inspect-cleanup' ||
        intent.stepId !== ref.stepId ||
        intent.inspectedStep !== null)
  )
    throw new Error('Retirement inspection requires its original request identity.');
  return writeExecutionJournalIntent(db, intent, undefined, verifiedRetirementInspection);
}

/** Records carriage only on the server journal's authenticated Delete consumption. */
export function writeCoreIdleDeleteConsumption(
  db: CoreDb,
  intent: ExecutionJournalIntent,
  processWitness: string
): ExecutionInvocation {
  if (!db.sqlite.inTransaction) {
    throw new Error(
      'Execution journal idle Delete consumption requires an active write transaction.'
    );
  }
  if (
    intent.execution.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
    intent.control.kind !== 'consume-receipt' ||
    intent.carriage.operation !== 'sandbox.delete' ||
    !intent.carriage.idleDeleteReceipt ||
    !intent.inspectedStep
  )
    throw new Error('Idle Delete receipt is outside its owning consumption.');
  return writeExecutionJournalIntent(db, intent, processWitness, verifiedIdleDelete);
}

/**
 * Persists the original intent in its owning transaction and advances the exact Create reservation reference.
 * @param db Existing owning Core or Workspace connection inside its write transaction.
 * @param input Exact root, original authority and separate stable invocation identity.
 * @returns Retained invocation; an identical repeat does not renew its clock or revision.
 * @throws For changed identity/input, closed authority, malformed values or absent transaction.
 */
export function writeExecutionJournalIntent(
  db: CoreDb | WorkspaceDb,
  input: ExecutionJournalIntent,
  producerProcessWitness?: string,
  authority?:
    | typeof verifiedKernelStep
    | typeof verifiedIdleDelete
    | typeof verifiedRetirementInspection
    | typeof verifiedWorkspaceStop
): ExecutionInvocation {
  requireWriter(db, input.execution.ref);
  const admission = input.execution;
  const control = controlSchema.parse(input.control);
  requireContainmentControl(control);
  const span = spanSchema.parse(input.span);
  if (input.carriage.idleDeleteReceipt && authority !== verifiedIdleDelete)
    throw new Error('Idle Delete receipt requires its authenticated result writer.');
  if (input.stepId.startsWith(originalWorkspaceStopPrefix) && authority !== verifiedWorkspaceStop)
    throw new Error('The original Workspace Stop requires its native journal owner.');
  if (
    admission.ref.executionId.startsWith(retirementInspectionPrefix) &&
    authority !== verifiedRetirementInspection
  )
    throw new Error('Retirement inspection requires its original writer.');
  if (
    (admission.definitionVersion === CORE_REPAIR_EXECUTION_DEFINITION ||
      admission.definitionVersion === CORE_SCHEDULER_LIFECYCLE_DEFINITION ||
      input.carriage.kernelGrant ||
      input.carriage.kernelInput ||
      input.carriage.kernelEvidence ||
      (admission.definitionVersion === CORE_SCHEDULER_EXECUTION_DEFINITION &&
        control.kind === 'release') ||
      input.carriage.repairTerminal) &&
    authority !== verifiedKernelStep
  )
    throw new Error('A kernel proof step requires its verifying native writer.');
  if (
    input.carriage.kernelInput &&
    (admission.definitionVersion !== CORE_SCHEDULER_EXECUTION_DEFINITION ||
      (input.carriage.kernelInput.kind === 'input-obligation'
        ? control.kind !== 'admit'
        : control.kind !== 'observe' && control.kind !== 'consume-receipt'))
  )
    throw new Error('Input proof is outside its Core scheduler step.');
  if (
    input.carriage.schedulerPreparation &&
    (admission.definitionVersion !== CORE_SCHEDULER_LIFECYCLE_DEFINITION ||
      control.kind !== 'admit' ||
      input.stepId !== 'claim')
  )
    throw new Error('Attempt preparation is outside its original claim.');
  if (
    input.carriage.retirementSelection &&
    (admission.definitionVersion !== CORE_SCHEDULER_LIFECYCLE_DEFINITION ||
      control.kind !== 'resolve-setup')
  )
    throw new Error('Attempt retirement selection is outside its finalized setup.');
  requireKernelExecutionCarriage(admission.definitionVersion, control, input.carriage);
  const rootSpan = spanSchema.parse(admission.span);
  definition.parse(admission.definitionVersion);
  requireDefinition(db, admission.definitionVersion);
  if (
    db.scope === 'core' &&
    admission.definitionVersion === CORE_IDLE_CLEANUP_EXECUTION_DEFINITION &&
    !['inspect-cleanup', 'collect', 'release', 'consume-receipt'].includes(control.kind)
  )
    throw new Error('Core idle cleanup step has no admitted producer.');
  if (db.scope === 'workspace' && !workspaceStepKinds.has(control.kind)) {
    throw new Error('Workspace execution step has no admitted producer.');
  }
  if (
    admission.definitionVersion === CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION &&
    control.kind !== 'fence'
  )
    throw new Error('Core Sandbox release refusal has no admitted producer.');
  if (
    admission.definitionVersion === CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION &&
    !['admit', 'inspect-cleanup'].includes(control.kind) &&
    !(control.kind === 'consume-receipt' && authority === verifiedRetirementInspection)
  )
    throw new Error('Core recovery step has no admitted producer.');
  if (
    admission.definitionVersion === CORE_HARNESS_CONSUME_EXECUTION_DEFINITION &&
    control.kind !== 'consume-receipt'
  )
    throw new Error('Core Harness consumption has no admitted producer.');
  text.parse(admission.workId);
  text.parse(admission.fingerprint);
  text.parse(input.stepId);
  if (
    span.endTimeUnixNano !== null ||
    rootSpan.endTimeUnixNano !== null ||
    control.workId !== admission.workId ||
    control.definitionVersion !== admission.definitionVersion
  )
    throw new Error('Execution intent conflicts with its admission.');
  const ref = { execution: admission.ref, stepId: input.stepId };
  const previous = db.sqlite
    .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id = ? AND step_id = ?')
    .get(admission.ref.executionId, input.stepId);
  const reservation = readNanoHostCreateReservationState(control, input.carriage);
  if (previous) {
    const stored = storedStep(db, ref);
    const sameControl = isDeepStrictEqual(stored.control, control);
    // The original outbox identity stays fixed. Advance only its prepared reservation reference.
    const markReservation =
      !sameControl &&
      reservation === 'requested' &&
      stored.row.state === 'intent' &&
      stored.root.phase === 'open' &&
      isDeepStrictEqual(stored.control, {
        ...control,
        authorityRefs: control.authorityRefs.map((authorityRef) =>
          authorityRef.startsWith(createReservationPrefix)
            ? nanoHostCreateReservationRef(
                input.carriage.requestId!,
                control.inputRefs[3]!,
                'prepared'
              )
            : authorityRef
        ),
      });
    if (
      (!sameControl && !markReservation) ||
      !isDeepStrictEqual(stored.invocation.parent, input.parent) ||
      !isDeepStrictEqual(stored.invocation.carriage, input.carriage) ||
      stored.row.parent_step_id !== input.parentStepId ||
      stored.row.inspected_execution_id !== (input.inspectedStep?.execution.executionId ?? null) ||
      stored.row.inspected_step_id !== (input.inspectedStep?.stepId ?? null) ||
      stored.root.fingerprint !== admission.fingerprint ||
      !isDeepStrictEqual(stored.span, span)
    )
      throw new Error('Execution invocation input conflicts.');
    if (markReservation) {
      db.sqlite
        .prepare(
          `UPDATE control_execution_steps SET control_json = json_set(control_json, '$.authorityRefs[#-1]', ?)
           WHERE execution_id = ? AND step_id = ?`
        )
        .run(control.authorityRefs.at(-1)!, ref.execution.executionId, ref.stepId);
      db.sqlite
        .prepare('UPDATE control_executions SET revision = revision + 1 WHERE id = ?')
        .run(ref.execution.executionId);
    }
    return readExecutionJournalInvocation(db, ref);
  }
  if (reservation === 'requested')
    throw new Error('NanoHost Create reservation request needs its original outbox.');
  const exists = db.sqlite
    .prepare('SELECT 1 FROM control_executions WHERE id = ?')
    .get(admission.ref.executionId);
  if (!exists) {
    db.sqlite
      .prepare(
        `INSERT INTO control_executions (id, schema_version, owner_json, work_id, definition_version, input_fingerprint, phase, revision, terminal_cause, exclusion_refs_json, span_json) VALUES (?, 1, ?, ?, ?, ?, 'open', 1, NULL, ?, ?)`
      )
      .run(
        admission.ref.executionId,
        encodeExecutionJournalValue(ownerSchema.parse(admission.ref.owner)),
        admission.workId,
        admission.definitionVersion,
        admission.fingerprint,
        encodeExecutionJournalValue(z.array(text).parse(admission.exclusionRefs)),
        encodeExecutionJournalValue(rootSpan)
      );
  }
  const root = readRoot(db, admission.ref);
  if (
    root.phase === 'closed' ||
    (root.phase === 'closing' &&
      ![
        'inspect-cleanup',
        'consume-receipt',
        ...(db.scope === 'workspace' ? ['release'] : []),
        ...(admission.definitionVersion === CORE_SCHEDULER_EXECUTION_DEFINITION
          ? ['observe', 'fence', 'release', 'terminal-publication', 'collect']
          : []),
      ].includes(control.kind)) ||
    root.workId !== admission.workId ||
    root.fingerprint !== admission.fingerprint ||
    root.definitionVersion !== admission.definitionVersion ||
    root.span.traceId !== rootSpan.traceId ||
    root.span.spanId !== rootSpan.spanId ||
    root.span.startTimeUnixNano !== rootSpan.startTimeUnixNano
  )
    throw new Error('Execution admission conflicts with retained authority.');
  if (span.traceId !== root.span.traceId) throw new Error('Execution step trace conflicts.');
  if (input.parent !== null) {
    const parent = storedStep(db, input.parent.ref);
    if (
      parent.row.state !== 'intent' ||
      input.parent.deadlineUnixNano !== parent.control.deadlineUnixNano ||
      (input.parent.deadlineUnixNano !== null &&
        (control.deadlineUnixNano === null ||
          control.deadlineUnixNano > input.parent.deadlineUnixNano))
    )
      throw new Error('Execution parent authority cannot be renewed.');
    const sameExecution = input.parent.ref.execution.executionId === admission.ref.executionId;
    if (
      sameExecution
        ? input.parentStepId !== input.parent.ref.stepId || span.parentSpanId !== parent.span.spanId
        : input.parentStepId !== null
    )
      throw new Error('Execution control parent conflicts.');
  } else if (input.parentStepId !== null) throw new Error('Execution parent authority is missing.');
  if (input.inspectedStep !== null) {
    const inspected = storedStep(db, input.inspectedStep);
    if (
      !span.links.some(
        (link) => link.traceId === inspected.span.traceId && link.spanId === inspected.span.spanId
      )
    )
      throw new Error('Inspection must link its original span.');
  }
  const invocation = invocationSchema.parse({
    parent: input.parent,
    carriage: input.carriage,
    clock: {
      processWitness:
        db.scope === 'core' && producerProcessWitness !== undefined
          ? text.parse(producerProcessWitness)
          : processWitness,
      admittedUnixNano: BigInt(Date.now()) * 1_000_000n,
      admittedMonotonicNano: process.hrtime.bigint(),
    },
  });
  const ordinal = db.sqlite
    .prepare(
      'SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal FROM control_execution_steps WHERE execution_id = ?'
    )
    .get(admission.ref.executionId) as { ordinal: number };
  db.sqlite
    .prepare(
      `INSERT INTO control_execution_steps (execution_id, step_id, schema_version, ordinal, parent_step_id, state, invocation_id, control_json, invocation_json, span_json, inspected_execution_id, inspected_step_id) VALUES (?, ?, 1, ?, ?, 'intent', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      admission.ref.executionId,
      input.stepId,
      count.min(1).parse(ordinal.ordinal),
      input.parentStepId,
      control.invocationId,
      encodeExecutionJournalValue(control),
      encodeExecutionJournalValue(invocation),
      encodeExecutionJournalValue(span),
      input.inspectedStep?.execution.executionId ?? null,
      input.inspectedStep?.stepId ?? null
    );
  db.sqlite
    .prepare('UPDATE control_executions SET revision = revision + 1 WHERE id = ? AND revision = ?')
    .run(admission.ref.executionId, root.revision);
  return readExecutionJournalInvocation(db, ref);
}

const verifiedKernelRelease = Symbol('verified-core-scheduler-release');

/** Ends the original inspection after its authenticated Host result has been checked. */
export function settleRetirementInspectionResult(db: CoreDb, input: ExecutionJournalSettlement) {
  if (!input.ref.execution.executionId.startsWith(retirementInspectionPrefix))
    throw new Error('Retirement inspection result has no original intent.');
  return settleExecutionJournalStep(db, input, verifiedRetirementInspection);
}

/**
 * Ends exactly one intent and advances its root inside the existing receipt-owning transaction.
 * @param db Existing owning Core or Workspace connection inside its write transaction.
 * @param input Conditional outcome and explicit next local transition.
 * @returns Immutable ended step; this function emits no samples and releases no physical fence.
 * @throws For stale revision, ended identity, changed span, open children or absent transaction.
 */
export function settleExecutionJournalStep(
  db: CoreDb | WorkspaceDb,
  input: ExecutionJournalSettlement,
  releaseAuthority?:
    | typeof verifiedKernelRelease
    | typeof verifiedKernelStep
    | typeof verifiedRetirementInspection
    | typeof verifiedWorkspaceStop
): EndedExecutionStep {
  requireWriter(db, input.ref.execution);
  if (
    (input.ref.stepId.startsWith(originalWorkspaceStopPrefix) ||
      input.outputRefs?.some((value) => value.startsWith(sealedWorkspaceInspectionPrefix))) &&
    releaseAuthority !== verifiedWorkspaceStop
  )
    throw new Error('The original Workspace Stop requires its native journal owner.');
  if (
    input.ref.execution.executionId.startsWith(retirementInspectionPrefix) &&
    releaseAuthority !== verifiedRetirementInspection
  )
    throw new Error('Retirement inspection requires its authenticated result writer.');
  const stored = storedStep(db, input.ref);
  const span = spanSchema.parse(input.span);
  const outcome = state.exclude(['intent']).parse(input.state);
  phase.parse(input.nextPhase);
  if (
    stored.row.state !== 'intent' ||
    stored.root.revision !== input.expectedExecutionRevision ||
    stored.root.phase === 'closed' ||
    span.endTimeUnixNano === null ||
    span.endTimeUnixNano < span.startTimeUnixNano ||
    (outcome === 'unknown' && span.status.code !== 'ERROR')
  )
    throw new Error('Execution settlement is stale or conflicts.');
  for (const key of [
    'traceId',
    'spanId',
    'parentSpanId',
    'startTimeUnixNano',
    'name',
    'kind',
  ] as const) {
    if (span[key] !== stored.span[key]) throw new Error('Execution span identity is immutable.');
  }
  const outputRefs = z.array(text).parse(input.outputRefs);
  const exclusionRefs = z.array(text).parse(input.exclusionRefs);
  if (
    stored.root.definitionVersion === CORE_SCHEDULER_LIFECYCLE_DEFINITION &&
    releaseAuthority !== verifiedKernelStep
  )
    throw new Error('Attempt lifecycle requires its original native decision.');
  const scheduler = stored.root.definitionVersion === CORE_SCHEDULER_EXECUTION_DEFINITION;
  if (scheduler && stored.root.phase === 'closing' && input.nextPhase === 'open')
    throw new Error('A closing Core scheduler execution cannot reopen.');
  if (
    scheduler &&
    (input.nextPhase === 'closed' ||
      stored.root.exclusionRefs.some((ref) => !exclusionRefs.includes(ref))) &&
    releaseAuthority !== verifiedKernelRelease
  )
    throw new Error('Core scheduler holds require their independently verified release.');
  const hasUnknown =
    outcome === 'unknown' ||
    db.sqlite
      .prepare(
        "SELECT 1 FROM control_execution_steps WHERE execution_id = ? AND state = 'unknown' LIMIT 1"
      )
      .get(input.ref.execution.executionId) !== undefined;
  const inspectedRelease =
    stored.row.inspected_step_id === null
      ? undefined
      : storedStep(db, {
          execution: {
            owner: input.ref.execution.owner,
            executionId: stored.row.inspected_execution_id!,
          },
          stepId: stored.row.inspected_step_id,
        });
  const releaseProof =
    stored.control.kind === 'release' ||
    (stored.control.kind === 'inspect-cleanup' &&
      stored.row.inspected_execution_id === input.ref.execution.executionId &&
      inspectedRelease?.row.state === 'completed' &&
      inspectedRelease.control.kind === 'release' &&
      isDeepStrictEqual(inspectedRelease.control.outputRefs, outputRefs));
  const qualifiedRelease =
    db.scope === 'workspace' &&
    releaseProof &&
    outcome === 'completed' &&
    outputRefs.length === 1 &&
    (
      db.sqlite
        .prepare(
          "SELECT step_id FROM control_execution_steps WHERE execution_id = ? AND state = 'unknown'"
        )
        .all(input.ref.execution.executionId) as { step_id: string }[]
    ).every((unknown) => {
      const original = storedStep(db, { execution: input.ref.execution, stepId: unknown.step_id });
      let originalReleaseRefs = outputRefs;
      if (
        stored.root.definitionVersion === WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION &&
        original.control.attemptId !== stored.control.attemptId
      ) {
        const prior = db.sqlite
          .prepare(`SELECT step_id AS id FROM control_execution_steps
          WHERE execution_id=? AND json_extract(control_json,'$.attemptId')=?
            AND json_extract(invocation_json,'$.carriage.operation')='worker.release'
            AND state='completed'`)
          .all(input.ref.execution.executionId, original.control.attemptId) as { id: string }[];
        if (prior.length !== 1) return false;
        const release = storedStep(db, { execution: input.ref.execution, stepId: prior[0]!.id });
        if (release.control.outputRefs.length !== 1) return false;
        originalReleaseRefs = [...release.control.outputRefs];
      }
      return hasLinkedWorkerCleanupInspection(
        db,
        { execution: input.ref.execution, stepId: unknown.step_id },
        original.control.attemptId,
        originalReleaseRefs
      );
    });
  if (
    hasUnknown &&
    !qualifiedRelease &&
    releaseAuthority !== verifiedKernelRelease &&
    !(
      releaseAuthority === verifiedRetirementInspection && stored.root.exclusionRefs.length === 0
    ) &&
    (input.nextPhase === 'closed' ||
      stored.root.exclusionRefs.some((ref) => !exclusionRefs.includes(ref)))
  ) {
    throw new Error('Unknown children retain exclusion; parent completion cannot release them.');
  }
  if (
    input.nextPhase === 'closed' &&
    (stored.root.openSteps.some((ref) => ref.stepId !== input.ref.stepId) ||
      exclusionRefs.length !== 0 ||
      (outcome === 'unknown' &&
        !(
          releaseAuthority === verifiedRetirementInspection &&
          stored.root.exclusionRefs.length === 0
        )))
  )
    throw new Error('Execution cannot close with unresolved work.');
  // Preserve additive retained fields on the only permitted control update.
  const control = { ...JSON.parse(stored.row.control_json), outputRefs };
  const persistedSpan = {
    ...JSON.parse(stored.row.span_json),
    ...JSON.parse(encodeExecutionJournalValue(input.span)),
  };
  const changed = db.sqlite
    .prepare(
      "UPDATE control_execution_steps SET state = ?, control_json = ?, span_json = ? WHERE execution_id = ? AND step_id = ? AND state = 'intent'"
    )
    .run(
      outcome,
      encodeExecutionJournalValue(control),
      encodeExecutionJournalValue(persistedSpan),
      input.ref.execution.executionId,
      input.ref.stepId
    );
  if (changed.changes !== 1) throw new Error('Execution outcome lost its conditional transition.');
  const retainedRootSpan = JSON.parse(
    rootRowSchema.parse(
      db.sqlite
        .prepare('SELECT * FROM control_executions WHERE id = ?')
        .get(input.ref.execution.executionId)
    ).span_json
  );
  // Preserve the local lifecycle step's observed clock even if wall time moved backward.
  // Only the enclosing diagnostic span needs a nonnegative duration.
  const rootEnd =
    stored.root.definitionVersion === CORE_SCHEDULER_LIFECYCLE_DEFINITION &&
    span.endTimeUnixNano < stored.root.span.startTimeUnixNano
      ? stored.root.span.startTimeUnixNano
      : span.endTimeUnixNano;
  const rootSpan =
    input.nextPhase === 'closed'
      ? { ...retainedRootSpan, endTimeUnixNano: rootEnd, status: span.status }
      : retainedRootSpan;
  const advanced = db.sqlite
    .prepare(
      'UPDATE control_executions SET phase = ?, revision = revision + 1, terminal_cause = ?, exclusion_refs_json = ?, span_json = ? WHERE id = ? AND revision = ?'
    )
    .run(
      input.nextPhase,
      scheduler ? (stored.root.terminalCause ?? input.terminalCause) : input.terminalCause,
      encodeExecutionJournalValue(exclusionRefs),
      encodeExecutionJournalValue(rootSpan),
      input.ref.execution.executionId,
      input.expectedExecutionRevision
    );
  if (advanced.changes !== 1) throw new Error('Execution revision conflicts.');
  return endedStep(db, input.ref);
}

/** Records the original local transition alongside its attempt CAS. */
export function commitSchedulerAttemptLifecycleStepInDb(
  db: CoreDb,
  input: {
    readonly attemptId: string;
    readonly actor: ExecutionStepControl['actor'];
    readonly turnId: string;
    readonly admissionHash: string;
    readonly operationId: string | null;
    readonly timestamp: string;
    readonly kind:
      | 'admit'
      | 'open-session'
      | 'resolve-setup'
      | 'deliver-start'
      | 'observe'
      | 'cancel'
      | 'release';
    readonly preparation?: SchedulerPreparationClaim;
    readonly retirementSelection?: SchedulerRetirementSelection;
    readonly outputRefs?: readonly string[];
    readonly closed?: boolean;
  }
): void {
  const execution = {
    owner: { kind: 'server' as const },
    executionId: `scheduler-lifecycle:${input.attemptId}`,
  };
  requireWriter(db, execution);
  const root = input.kind === 'admit' ? null : readRoot(db, execution);
  const occurrence = input.kind === 'admit' ? 'claim' : String(root!.revision);
  const invocationId = `${execution.executionId}:${occurrence}`;
  const timestamp = BigInt(Date.parse(input.timestamp)) * 1_000_000n;
  const trace = sha256Hex(execution.executionId);
  const span: ExecutionJournalIntent['span'] = {
    traceId: trace.slice(0, 32),
    spanId: sha256Hex(invocationId).slice(0, 16),
    flags: 0,
    name: input.kind,
    kind: 'INTERNAL',
    startTimeUnixNano: timestamp,
    endTimeUnixNano: null,
    status: { code: 'UNSET' },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: {
      name: 'openkit.nanocore.runtime',
      attributes: [],
      droppedAttributesCount: 0,
    },
    resource: { attributes: [], droppedAttributesCount: 0 },
  };
  if (root && (root.fingerprint !== input.admissionHash || root.workId !== input.turnId))
    throw new Error('Attempt lifecycle conflicts with its original claim.');
  const admitted = writeExecutionJournalIntent(
    db,
    {
      execution: {
        ref: execution,
        workId: input.turnId,
        definitionVersion: CORE_SCHEDULER_LIFECYCLE_DEFINITION,
        fingerprint: input.admissionHash,
        exclusionRefs: [],
        span: root
          ? { ...root.span, endTimeUnixNano: null }
          : { ...span, spanId: trace.slice(32, 48) },
      },
      stepId: occurrence,
      parentStepId: null,
      parent: null,
      inspectedStep: null,
      carriage: {
        operation: input.kind,
        requestId: invocationId,
        sequence: null,
        bindingRef: null,
        ...(input.preparation ? { schedulerPreparation: input.preparation } : {}),
        ...(input.retirementSelection ? { retirementSelection: input.retirementSelection } : {}),
      },
      control: {
        definitionVersion: CORE_SCHEDULER_LIFECYCLE_DEFINITION,
        kind: input.kind,
        target: null,
        workId: input.turnId,
        operationId: input.operationId,
        attemptId: input.attemptId,
        invocationId,
        actor: input.actor,
        inputRefs: [],
        outputRefs: [],
        fingerprint: input.admissionHash,
        permittingDecisionRef: null,
        authorityRefs: [],
        retryDeclarationRef: null,
        retryPermitted: false,
        deadlineUnixNano: null,
        physicalFenceRefs: [],
      },
      span,
    },
    undefined,
    verifiedKernelStep
  );
  settleExecutionJournalStep(
    db,
    {
      ref: admitted.ref,
      expectedExecutionRevision: readRoot(db, execution).revision,
      state: 'completed',
      outputRefs: input.outputRefs ?? [],
      span: { ...span, endTimeUnixNano: timestamp, status: { code: 'OK' } },
      nextPhase: input.closed ? 'closed' : 'open',
      terminalCause: null,
      exclusionRefs: [],
    },
    verifiedKernelStep
  );
}

function requireKernelExecutionCarriage(
  definitionVersion: string,
  control: ExecutionStepControl,
  carriage: ExecutionJournalIntent['carriage']
): void {
  if (
    (definitionVersion === CORE_REPAIR_EXECUTION_DEFINITION &&
      !['admit', 'reserve', 'observe', 'terminal-publication'].includes(control.kind)) ||
    (carriage.repairTerminal &&
      (definitionVersion !== CORE_REPAIR_EXECUTION_DEFINITION ||
        control.kind !== 'terminal-publication'))
  )
    throw new Error('Repair outcome is outside its original kernel step.');
  const grant = carriage.kernelGrant?.grant;
  if (
    grant &&
    (definitionVersion !== CORE_SCHEDULER_EXECUTION_DEFINITION ||
      carriage.kernelInput !== undefined ||
      carriage.kernelEvidence !== undefined ||
      control.kind !== 'admit' ||
      control.invocationId !== grant.operationId ||
      control.operationId !== grant.operationId ||
      control.attemptId !== grant.attemptId ||
      control.workId !== grant.turnId)
  )
    throw new Error('Execution grant is outside its original deciding step.');
  const evidence = carriage.kernelEvidence;
  if (!evidence) return;
  const kind =
    evidence.kind === 'handoff'
      ? evidence.handoff.kind === 'terminal-publication'
        ? 'terminal-publication'
        : 'collect'
      : evidence.kind === 'submission'
        ? 'observe'
        : 'fence';
  if (
    definitionVersion !== CORE_SCHEDULER_EXECUTION_DEFINITION ||
    carriage.kernelInput !== undefined ||
    control.kind !== kind
  )
    throw new Error('Execution evidence is outside its deciding step.');
}

/** Verifies the complete original execution evidence before it can contribute to a decision. */
export function inspectKernelExecutionEvidence(
  db: CoreDb,
  intent: ExecutionProofIntent,
  completeHistory: boolean
): StorageReceiptLookup<ExecutionProofReceipt> {
  if (
    !KernelExecutionProofIntentSchema.safeParse(intent).success ||
    intent.requestId !== storageRequestId(intent)
  )
    return { state: 'conflict' };
  const entry = db.sqlite
    .prepare('SELECT execution_id, step_id FROM control_execution_steps WHERE invocation_id=?')
    .get(intent.requestId) as { execution_id: string; step_id: string } | undefined;
  if (!entry) return { state: completeHistory ? 'absent' : 'unknown' };
  const step = { execution: intent.target.execution, stepId: intent.requestId };
  if (entry.execution_id !== step.execution.executionId || entry.step_id !== step.stepId)
    return { state: 'conflict' };
  const observed = storedStep(db, step);
  const saved = observed.invocation.carriage.kernelEvidence;
  if (!saved || !isDeepStrictEqual(saved.intent, intent)) return { state: 'conflict' };
  const digest = sha256CanonicalJson(saved.kind === 'handoff' ? saved.handoff : saved.proof);
  const receipt = storageReceipt(intent, { disposition: 'applied', result: { step } });
  if (
    observed.row.state !== 'completed' ||
    (intent.inputDigest !== digest && intent.inputDigest !== `sha256:${digest}`) ||
    !isDeepStrictEqual(observed.control.outputRefs, [receipt.receiptDigest])
  )
    return { state: 'unknown' };
  return { state: 'settled', receipt };
}

/** Records an exact submission finding, fence or work-owned handoff in its deciding transaction. */
export function commitKernelExecutionEvidenceInDb(
  db: CoreDb,
  proposal: ExecutionJournalIntent,
  evidence: KernelExecutionEvidence,
  completeHistory: boolean,
  verifyEvidence: (original: KernelExecutionEvidence) => boolean,
  applySubmission?: (original: Extract<KernelExecutionEvidence, { kind: 'submission' }>) => boolean
): StorageDecision<ExecutionProofReceipt> {
  const parsed = KernelExecutionEvidenceSchema.safeParse(evidence);
  if (!parsed.success) return { state: 'conflict' };
  const retained = parsed.data;
  const { intent } = retained;
  requireWriter(db, intent.target.execution);
  const digest = sha256CanonicalJson(
    retained.kind === 'handoff' ? retained.handoff : retained.proof
  );
  const root = readRoot(db, intent.target.execution);
  if (
    root.definitionVersion !== CORE_SCHEDULER_EXECUTION_DEFINITION ||
    root.workId !== intent.target.turnId ||
    intent.expectedGeneration !== intent.target.generation ||
    !isDeepStrictEqual(
      readKernelSchedulerGrantInDb(db, root.ref, intent.target.operationId),
      intent.target
    ) ||
    (intent.inputDigest !== digest && intent.inputDigest !== `sha256:${digest}`) ||
    !isDeepStrictEqual(proposal.execution.ref, root.ref) ||
    proposal.control.attemptId !== intent.target.attemptId ||
    proposal.control.operationId !== intent.target.operationId ||
    proposal.control.retryPermitted
  )
    return { state: 'conflict' };
  if (
    retained.kind === 'fence' &&
    (retained.proof.fence.backendId !== intent.target.backendId ||
      intent.sourceOwner !== intent.target.backendId ||
      new Set(retained.proof.coveredScopeRefs).size !== retained.proof.coveredScopeRefs.length)
  )
    return { state: 'conflict' };
  if (
    retained.kind === 'submission' &&
    (intent.sourceOwner !== intent.target.backendId ||
      (retained.proof.evidence !== null &&
        retained.proof.evidence.backendId !== intent.target.backendId))
  )
    return { state: 'conflict' };
  requireKernelExecutionCarriage(root.definitionVersion, proposal.control, {
    ...proposal.carriage,
    kernelEvidence: retained,
  });
  const prior = inspectKernelExecutionEvidence(db, intent, completeHistory);
  if (prior.state !== 'absent') return prior;
  if (root.phase === 'closed' || !verifyEvidence(retained)) return { state: 'unknown' };
  if (retained.kind === 'submission' && !applySubmission?.(retained)) return { state: 'unknown' };
  const step = { execution: root.ref, stepId: intent.requestId };
  const receipt = storageReceipt(intent, { disposition: 'applied', result: { step } });
  commitKernelDecisionStep(
    db,
    {
      ...proposal,
      stepId: step.stepId,
      control: { ...proposal.control, invocationId: step.stepId, fingerprint: `sha256:${digest}` },
      carriage: { ...proposal.carriage, kernelEvidence: retained },
    },
    [receipt.receiptDigest]
  );
  return { state: 'settled', receipt };
}

/** A still-writable scope survives logical attempt closure and blocks new placement. */
export function kernelSchedulerScopeIsHeld(
  db: CoreDb,
  scopes: readonly string[],
  exceptExecutionId: string | null = null
): boolean {
  return (
    db.sqlite
      .prepare(`SELECT 1 FROM control_executions AS execution, json_each(execution.exclusion_refs_json) AS hold
      WHERE execution.definition_version = ?
        AND execution.id IS NOT ?
        AND hold.value IN (SELECT value FROM json_each(?))
      LIMIT 1`)
      .get(CORE_SCHEDULER_EXECUTION_DEFINITION, exceptExecutionId, JSON.stringify(scopes)) !==
    undefined
  );
}

/** Separately verified operations can cover the same original placement and generation. */
function sameKernelAttemptPlacement(left: ExecutionGrant, right: ExecutionGrant): boolean {
  return (
    left.attemptId === right.attemptId &&
    left.turnId === right.turnId &&
    left.backendId === right.backendId &&
    left.generation === right.generation &&
    left.inputRef === right.inputRef &&
    left.bindingRef === right.bindingRef &&
    isDeepStrictEqual(left.execution, right.execution)
  );
}

/** Inspects the original scoped release on a Core reader without replaying the writer. */
export function inspectKernelExecutionReleaseInDb(
  db: CoreDb,
  proposal: ExecutionJournalIntent,
  grant: ExecutionGrant,
  expectedRevision: number
): StorageReceiptLookup<ExecutionStepRef> {
  const ref = { execution: grant.execution, stepId: proposal.stepId };
  if (
    !db.sqlite
      .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id = ? AND step_id = ?')
      .get(ref.execution.executionId, ref.stepId)
  )
    return { state: 'absent' };
  const original = storedStep(db, ref);
  return original.row.state === 'completed' &&
    original.control.kind === 'release' &&
    original.control.fingerprint === kernelDecisionFingerprint([proposal, grant, expectedRevision])
    ? { state: 'settled', receipt: ref }
    : { state: 'conflict' };
}

/** Uses committed evidence from both owners to remove only the original proved holds. */
export function releaseKernelExecutionScopesInDb(
  db: CoreDb,
  proposal: ExecutionJournalIntent,
  grant: ExecutionGrant,
  expectedRevision: number,
  verifyDrainAndRevocation: (original: ExecutionGrant) => boolean,
  release?: {
    readonly firstCause?: string;
    readonly coveredScopeRefs: readonly string[];
    /** Existing Core Audit committed by the recovery writer in this same savepoint. */
    readonly abandonment?: {
      readonly auditId: string;
      readonly auditDigest: string;
      readonly missing: readonly {
        readonly kind: ExecutionHandoff['kind'];
        readonly scopeRef: string;
      }[];
    };
  }
): StorageDecision<ExecutionStepRef> {
  requireWriter(db, grant.execution);
  const root = readRoot(db, grant.execution);
  if (
    root.definitionVersion !== CORE_SCHEDULER_EXECUTION_DEFINITION ||
    root.workId !== grant.turnId ||
    !isDeepStrictEqual(readKernelSchedulerGrantInDb(db, root.ref, grant.operationId), grant) ||
    !isDeepStrictEqual(proposal.execution.ref, grant.execution) ||
    proposal.control.kind !== 'release' ||
    proposal.control.attemptId !== grant.attemptId ||
    proposal.control.operationId !== grant.operationId ||
    proposal.control.retryPermitted ||
    proposal.carriage.kernelGrant !== undefined ||
    proposal.carriage.kernelInput !== undefined ||
    proposal.carriage.kernelEvidence !== undefined
  )
    return { state: 'conflict' };
  const prior = inspectKernelExecutionReleaseInDb(db, proposal, grant, expectedRevision);
  if (prior.state !== 'absent') return prior;
  const fingerprint = kernelDecisionFingerprint([proposal, grant, expectedRevision]);
  if (
    (root.phase !== 'closing' && !(root.phase === 'open' && release?.firstCause !== undefined)) ||
    root.revision !== expectedRevision
  )
    return { state: 'conflict' };
  // Cancellation or acceptance cannot discharge the original input consumption obligation.
  const admitted = db.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
    WHERE execution_id=? AND json_extract(invocation_json, '$.carriage.kernelInput.kind')='input-obligation'`)
    .all(root.ref.executionId) as { stepId: string }[];
  if (
    admitted.some(({ stepId }) => {
      const disposition = inspectKernelInputDisposition(db, { execution: root.ref, stepId });
      return disposition !== 'consumed' && disposition !== 'non-submission';
    })
  )
    return { state: 'unknown' };
  const recorded = db.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
    WHERE execution_id=? AND state='completed'
      AND json_extract(invocation_json, '$.carriage.kernelEvidence.kind') IS NOT NULL
    ORDER BY ordinal`)
    .all(root.ref.executionId) as { stepId: string }[];
  const scopes = new Set<string>();
  const fencesByOperation = new Map<string, Set<string>>();
  const handoffs = new Set<string>();
  const usedReceipts: string[] = [];
  for (const { stepId } of recorded) {
    const step = storedStep(db, { execution: root.ref, stepId });
    const evidence = step.invocation.carriage.kernelEvidence;
    if (!evidence || !sameKernelAttemptPlacement(evidence.intent.target, grant)) continue;
    const receipt = inspectKernelExecutionEvidence(db, evidence.intent, false);
    if (receipt.state !== 'settled') return { state: 'unknown' };
    usedReceipts.push(receipt.receipt.receiptDigest);
    if (evidence.kind === 'fence') {
      const operation = evidence.intent.target.operationId;
      const covered = fencesByOperation.get(operation) ?? new Set<string>();
      for (const scope of evidence.proof.coveredScopeRefs) {
        if (release && !release.coveredScopeRefs.includes(scope)) continue;
        scopes.add(scope);
        covered.add(scope);
      }
      fencesByOperation.set(operation, covered);
    } else if (evidence.kind === 'handoff') handoffs.add(evidence.handoff.kind);
  }
  const surviving = root.exclusionRefs.filter((scope) => !scopes.has(scope));
  const abandonment = release?.abandonment;
  const requiredHandoffs = [
    'terminal-publication',
    'output',
    'evidence',
    'outside-workspace-collection',
  ] as const;
  const missingHandoffs = requiredHandoffs.filter((kind) => !handoffs.has(kind));
  const handoffsProved = abandonment
    ? proposal.control.permittingDecisionRef === abandonment.auditId &&
      db.sqlite
        .prepare('SELECT 1 FROM audit_events WHERE audit_event_id=?')
        .get(abandonment.auditId) &&
      missingHandoffs.length > 0 &&
      abandonment.missing.length === scopes.size * missingHandoffs.length &&
      [...scopes].every((scopeRef) =>
        missingHandoffs.every(
          (kind) =>
            abandonment.missing.filter((gap) => gap.scopeRef === scopeRef && gap.kind === kind)
              .length === 1
        )
      )
    : missingHandoffs.length === 0;
  // An intent can still publish after this decision. Apply the same scope check before it settles.
  const unresolved = db.sqlite
    .prepare(
      "SELECT step_id AS stepId FROM control_execution_steps WHERE execution_id=? AND state IN ('intent', 'unknown')"
    )
    .all(root.ref.executionId) as { stepId: string }[];
  if (
    !handoffsProved ||
    (release && release.coveredScopeRefs.some((ref) => !scopes.has(ref))) ||
    surviving.length === root.exclusionRefs.length ||
    (surviving.length === 0 && root.openSteps.length !== 0) ||
    unresolved.some(({ stepId }) => {
      const { control } = storedStep(db, { execution: root.ref, stepId });
      const scope = control.target?.allocationRef ?? control.target?.targetId;
      const fence =
        control.operationId === null ? undefined : fencesByOperation.get(control.operationId);
      if (scope === undefined)
        return root.exclusionRefs.some((ref) => scopes.has(ref) && !fence?.has(ref));
      return !surviving.includes(scope) && !fence?.has(scope);
    }) ||
    !verifyDrainAndRevocation(grant)
  )
    return { state: 'unknown' };
  const step = writeExecutionJournalIntent(
    db,
    { ...proposal, control: { ...proposal.control, fingerprint } },
    undefined,
    verifiedKernelStep
  );
  const afterIntent = readRoot(db, grant.execution);
  const end = step.clock.admittedUnixNano;
  const start = proposal.span.startTimeUnixNano;
  settleExecutionJournalStep(
    db,
    {
      ref: step.ref,
      expectedExecutionRevision: afterIntent.revision,
      state: 'completed',
      outputRefs: abandonment
        ? [...usedReceipts, abandonment.auditId, abandonment.auditDigest]
        : usedReceipts,
      nextPhase: surviving.length === 0 ? 'closed' : 'closing',
      exclusionRefs: surviving,
      terminalCause: root.terminalCause ?? release?.firstCause ?? null,
      span: {
        ...proposal.span,
        endTimeUnixNano: end < start ? start : end,
        status: { code: 'OK' },
      },
    },
    verifiedKernelRelease
  );
  return { state: 'settled', receipt: step.ref };
}

type KernelInputProof = z.infer<typeof KernelInputProofSchema>;

function kernelInputObligationId(selected: {
  input: Pick<SelectedExecutionInput['input'], 'owner' | 'inputId'>;
  grant: ExecutionGrant;
}): string {
  return `input:${sha256CanonicalJson([
    selected.input.owner,
    selected.input.inputId,
    selected.grant.attemptId,
    selected.grant.generation,
  ])}`;
}

function kernelDecisionFingerprint(value: unknown): string {
  return `sha256:${sha256CanonicalJson(JSON.parse(encodeExecutionJournalValue(value)))}`;
}

/** Commits the local decision step. Physical effect authorization stays with the original operation CAS. */
function commitKernelDecisionStep(
  db: CoreDb,
  proposal: ExecutionJournalIntent,
  outputRefs: readonly string[],
  additionalScopes: readonly string[] = []
): ExecutionStepRef {
  const admitted = writeExecutionJournalIntent(db, proposal, undefined, verifiedKernelStep);
  const root = readRoot(db, admitted.ref.execution);
  const end = admitted.clock.admittedUnixNano;
  settleExecutionJournalStep(db, {
    ref: admitted.ref,
    expectedExecutionRevision: root.revision,
    state: 'completed',
    outputRefs,
    span: {
      ...proposal.span,
      endTimeUnixNano:
        end > proposal.span.startTimeUnixNano ? end : proposal.span.startTimeUnixNano,
      status: { code: 'OK' },
    },
    nextPhase: root.phase,
    terminalCause: root.terminalCause,
    exclusionRefs: [...new Set([...root.exclusionRefs, ...additionalScopes])],
  });
  return admitted.ref;
}

function readRetainedKernelSchedulerGrant(
  db: CoreDb,
  execution: ExecutionJournalRef,
  operationId: string
): {
  readonly grant: ExecutionGrant;
  readonly stepId: string;
  readonly requestDigest: string;
  readonly submission: boolean;
} | null {
  const row = db.sqlite
    .prepare(
      'SELECT step_id AS stepId FROM control_execution_steps WHERE execution_id=? AND invocation_id=?'
    )
    .get(execution.executionId, operationId) as { stepId: string } | undefined;
  if (!row) return null;
  const ref = { execution, stepId: row.stepId };
  const step = storedStep(db, ref);
  const retained = step.invocation.carriage.kernelGrant;
  if (
    !retained ||
    !isDeepStrictEqual(retained.grant.execution, execution) ||
    step.row.state !== 'completed' ||
    step.control.fingerprint !== kernelDecisionFingerprint(retained) ||
    (retained.grant.deadline === null && !isDeepStrictEqual(retained.grant.preparationStep, ref))
  )
    return null;
  return { ...retained, stepId: row.stepId };
}

/** Reads only the grant retained by the original native operation. It supplies no new authority. */
export function readKernelSchedulerGrantInDb(
  db: CoreDb,
  execution: ExecutionJournalRef,
  operationId: string
): ExecutionGrant | null {
  return readRetainedKernelSchedulerGrant(db, execution, operationId)?.grant ?? null;
}

function executionClockAllowsOperation(
  clock: ExecutionInvocation['clock'],
  now: bigint,
  expiry: bigint
): boolean {
  if (now < clock.admittedUnixNano || now >= expiry) return false;
  if (clock.processWitness !== processWitness) return true;
  const elapsed = process.hrtime.bigint() - clock.admittedMonotonicNano;
  return elapsed >= 0n && clock.admittedUnixNano + elapsed < expiry;
}

interface SchedulerPreparationClock {
  readonly operationId: string | null;
  readonly actor: ExecutionStepControl['actor'];
  readonly turnId: string;
  readonly admissionHash: string;
  readonly started: bigint;
  readonly startupDeadline: bigint;
}

/** Uses the original claim and, once issued, the exact acknowledged lifecycle operation. */
export function schedulerPreparationClockAllowsOperation(
  db: CoreDb,
  attemptId: string,
  preparation: SchedulerPreparationClock,
  now: bigint
): boolean {
  const execution: ExecutionJournalRef = {
    owner: { kind: 'server' },
    executionId: `scheduler-lifecycle:${attemptId}`,
  };
  const claim = storedStep(db, { execution, stepId: 'claim' });
  if (
    claim.root.definitionVersion !== CORE_SCHEDULER_LIFECYCLE_DEFINITION ||
    claim.root.phase !== 'open' ||
    claim.root.workId !== preparation.turnId ||
    claim.root.fingerprint !== preparation.admissionHash ||
    claim.control.kind !== 'admit' ||
    claim.control.operationId !== null ||
    !claim.invocation.carriage.schedulerPreparation ||
    claim.span.startTimeUnixNano !== preparation.started
  )
    return false;

  const latest = db.sqlite.prepare(`
    SELECT step_id AS stepId FROM control_execution_steps
    WHERE execution_id = ? AND json_extract(control_json, '$.kind') = ?
    ORDER BY ordinal DESC LIMIT 1
  `);
  const intentRef = latest.get(execution.executionId, 'deliver-start') as
    | { stepId: string }
    | undefined;
  const observationRef = latest.get(execution.executionId, 'observe') as
    | { stepId: string }
    | undefined;
  const hasOriginalClock = ({ row, control, invocation }: typeof claim) =>
    row.state === 'completed' &&
    control.attemptId === attemptId &&
    control.fingerprint === preparation.admissionHash &&
    isDeepStrictEqual(control.actor, preparation.actor) &&
    executionClockAllowsOperation(invocation.clock, now, preparation.startupDeadline);
  if (preparation.operationId === null)
    return !intentRef && !observationRef && hasOriginalClock(claim);
  if (!intentRef || !observationRef) return false;
  const intent = storedStep(db, { execution, stepId: intentRef.stepId });
  const observation = storedStep(db, { execution, stepId: observationRef.stepId });
  if (
    intent.control.operationId !== preparation.operationId ||
    observation.control.operationId !== preparation.operationId ||
    !(claim.row.ordinal < intent.row.ordinal && intent.row.ordinal < observation.row.ordinal) ||
    !(
      preparation.started <= intent.span.startTimeUnixNano &&
      intent.span.startTimeUnixNano <= observation.span.startTimeUnixNano &&
      observation.span.startTimeUnixNano <= now
    )
  )
    return false;

  return [claim, intent, observation].every(hasOriginalClock);
}

/** Check the retained anchor for another effect without renewing its original deadline. */
export function kernelSchedulerGrantClockAllowsOperation(
  db: CoreDb,
  execution: ExecutionJournalRef,
  submitted: boolean,
  now: bigint,
  deadline: bigint,
  preparation?: SchedulerPreparationClock & { readonly operationId: string }
): boolean {
  const first = db.sqlite
    .prepare(`
    SELECT invocation_id AS operationId FROM control_execution_steps
    WHERE execution_id = ? AND json_extract(invocation_json, '$.carriage.kernelGrant.submission') = ?
    ORDER BY ordinal LIMIT 1
  `)
    .get(execution.executionId, submitted ? 1 : 0) as { operationId: string } | undefined;
  // NanoHost preparation effects can already be acknowledged in the generic lifecycle.
  if (!first)
    return (
      !submitted &&
      preparation !== undefined &&
      schedulerPreparationClockAllowsOperation(db, execution.executionId, preparation, now)
    );
  const original = readRetainedKernelSchedulerGrant(db, execution, first.operationId);
  if (!original) return false;
  const { control, invocation } = storedStep(db, { execution, stepId: original.stepId });
  const expiry =
    original.grant.deadline === null &&
    control.deadlineUnixNano !== null &&
    control.deadlineUnixNano < deadline
      ? control.deadlineUnixNano
      : deadline;
  return executionClockAllowsOperation(invocation.clock, now, expiry);
}

/** Retains one grant in the native transaction that decides access to the original operation. */
export function admitKernelSchedulerGrantInDb(
  db: CoreDb,
  proposal: ExecutionJournalIntent,
  grant: ExecutionGrant,
  verifyCurrentOperation: (original: ExecutionGrant) => boolean,
  submission = false
): StorageDecision<ExecutionGrant> {
  const requestDigest = kernelDecisionFingerprint(proposal);
  const retained = KernelGrantStepSchema.safeParse({
    version: 1,
    grant,
    requestDigest,
    submission,
  });
  if (!retained.success) return { state: 'conflict' };
  const ref = { execution: grant.execution, stepId: proposal.stepId };
  const { control, execution } = proposal;
  requireWriter(db, ref.execution);
  if (
    !isDeepStrictEqual(execution.ref, ref.execution) ||
    execution.definitionVersion !== CORE_SCHEDULER_EXECUTION_DEFINITION ||
    execution.workId !== grant.turnId ||
    control.kind !== 'admit' ||
    control.attemptId !== grant.attemptId ||
    control.operationId !== grant.operationId ||
    control.invocationId !== grant.operationId ||
    control.retryPermitted ||
    (grant.deadline === null && !isDeepStrictEqual(grant.preparationStep, ref))
  )
    return { state: 'conflict' };
  const original = readRetainedKernelSchedulerGrant(db, ref.execution, grant.operationId);
  if (original)
    return original.stepId === ref.stepId &&
      original.requestDigest === requestDigest &&
      original.submission === submission &&
      isDeepStrictEqual(original.grant, retained.data.grant)
      ? { state: 'settled', receipt: original.grant }
      : { state: 'conflict' };
  if (
    kernelSchedulerScopeIsHeld(db, execution.exclusionRefs, ref.execution.executionId) ||
    !verifyCurrentOperation(retained.data.grant)
  )
    return { state: 'unknown' };
  commitKernelDecisionStep(
    db,
    {
      ...proposal,
      control: { ...control, fingerprint: kernelDecisionFingerprint(retained.data) },
      carriage: { ...proposal.carriage, kernelGrant: retained.data },
    },
    [],
    execution.exclusionRefs
  );
  return { state: 'settled', receipt: retained.data.grant };
}

/** Records one obligation for the exact input before contact. An identical admission inspects. */
export function admitKernelInputInDb(
  db: CoreDb,
  proposal: ExecutionJournalIntent,
  selected: SelectedExecutionInput,
  verifyCurrentSelection: (original: SelectedExecutionInput) => boolean
): StorageDecision<ExecutionStepRef> {
  const parsed = SelectedKernelInputSchema.safeParse(selected);
  if (!parsed.success) return { state: 'conflict' };
  const grant = selected.grant;
  const fingerprint = `sha256:${sha256CanonicalJson(parsed.data)}`;
  requireWriter(db, grant.execution);
  const root = readRoot(db, grant.execution);
  const ref = { execution: grant.execution, stepId: kernelInputObligationId(selected) };
  const previous = db.sqlite
    .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id=? AND step_id=?')
    .get(ref.execution.executionId, ref.stepId);
  if (previous) {
    const original = storedStep(db, ref);
    const fact = original.invocation.carriage.kernelInput;
    if (fact?.kind !== 'input-obligation' || !isDeepStrictEqual(fact.selected, parsed.data))
      return { state: 'conflict' };
    return original.row.state === 'completed' && original.control.fingerprint === fingerprint
      ? { state: 'settled', receipt: ref }
      : { state: 'unknown' };
  }
  if (
    root.definitionVersion !== CORE_SCHEDULER_EXECUTION_DEFINITION ||
    root.workId !== grant.turnId ||
    root.phase !== 'open' ||
    !isDeepStrictEqual(proposal.execution.ref, grant.execution) ||
    proposal.control.kind !== 'admit' ||
    proposal.control.attemptId !== grant.attemptId ||
    proposal.control.operationId !== grant.operationId ||
    proposal.control.retryPermitted ||
    !isDeepStrictEqual(
      readKernelSchedulerGrantInDb(db, grant.execution, grant.operationId),
      grant
    ) ||
    !verifyCurrentSelection(parsed.data)
  )
    return { state: 'unknown' };
  return {
    state: 'settled',
    receipt: commitKernelDecisionStep(
      db,
      {
        ...proposal,
        stepId: ref.stepId,
        control: {
          ...proposal.control,
          invocationId: ref.stepId,
          fingerprint,
        },
        carriage: {
          ...proposal.carriage,
          kernelInput: { version: 1, kind: 'input-obligation', selected: parsed.data },
        },
      },
      []
    ),
  };
}

/** Looks up the exact deciding observation without reopening the original input. */
export function inspectKernelInputProofInDb(
  db: CoreDb,
  intent: ExecutionProofIntent,
  completeHistory: boolean
): StorageReceiptLookup<ExecutionProofReceipt> {
  const parsed = KernelExecutionProofIntentSchema.safeParse(intent);
  if (!parsed.success || intent.requestId !== storageRequestId(intent))
    return { state: 'conflict' };
  const step = { execution: intent.target.execution, stepId: intent.requestId };
  const previous = db.sqlite
    .prepare('SELECT execution_id FROM control_execution_steps WHERE invocation_id = ?')
    .get(intent.requestId) as { execution_id: string } | undefined;
  if (!previous) return { state: completeHistory ? 'absent' : 'unknown' };
  if (previous.execution_id !== step.execution.executionId) return { state: 'conflict' };
  const stored = storedStep(db, step);
  const receipt = storageReceipt(intent, { disposition: 'applied', result: { step } });
  const saved = stored.invocation.carriage.kernelInput;
  if (saved?.kind !== 'input-proof' || !isDeepStrictEqual(saved.intent, parsed.data))
    return { state: 'conflict' };
  const proofDigest = sha256CanonicalJson(saved.proof);
  if (
    (saved.intent.inputDigest !== proofDigest &&
      saved.intent.inputDigest !== `sha256:${proofDigest}`) ||
    stored.control.fingerprint !== `sha256:${proofDigest}` ||
    stored.row.state !== 'completed' ||
    stored.row.inspected_execution_id !== saved.proof.obligation.execution.executionId ||
    stored.row.inspected_step_id !== saved.proof.obligation.stepId ||
    !isDeepStrictEqual(stored.control.outputRefs, [receipt.receiptDigest])
  )
    return { state: 'unknown' };
  return { state: 'settled', receipt };
}

/** The wire intent alone does not select a proof kind. Inspect the original deciding step. */
export function inspectKernelProofReceipt(
  db: CoreDb,
  intent: ExecutionProofIntent,
  completeHistory: boolean
): StorageReceiptLookup<ExecutionProofReceipt> {
  if (
    !KernelExecutionProofIntentSchema.safeParse(intent).success ||
    intent.requestId !== storageRequestId(intent)
  )
    return { state: 'conflict' };
  const original = db.sqlite
    .prepare(`SELECT execution_id AS executionId, step_id AS stepId
    FROM control_execution_steps WHERE invocation_id=?`)
    .get(intent.requestId) as { executionId: string; stepId: string } | undefined;
  if (!original) return { state: completeHistory ? 'absent' : 'unknown' };
  if (
    original.executionId !== intent.target.execution.executionId ||
    original.stepId !== intent.requestId
  )
    return { state: 'conflict' };
  try {
    const step = storedStep(db, { execution: intent.target.execution, stepId: original.stepId });
    if (step.invocation.carriage.kernelInput?.kind === 'input-proof')
      return inspectKernelInputProofInDb(db, intent, false);
    if (step.invocation.carriage.kernelEvidence)
      return inspectKernelExecutionEvidence(db, intent, false);
    return { state: 'conflict' };
  } catch {
    return { state: 'unknown' };
  }
}

/** Persists bounded proof linked to the original input. The native caller verifies the evidence owner. */
export function commitKernelInputProofInDb(
  db: CoreDb,
  proposal: ExecutionJournalIntent,
  intent: ExecutionProofIntent,
  proof: KernelInputProof,
  completeHistory: boolean,
  verifyEvidence: (original: KernelInputProof, received: ExecutionGrant) => boolean
): StorageDecision<ExecutionProofReceipt> {
  requireWriter(db, intent.target.execution);
  const parsed = KernelInputProofSchema.safeParse(proof);
  const digest = parsed.success ? sha256CanonicalJson(parsed.data) : null;
  if (
    digest === null ||
    (intent.inputDigest !== digest && intent.inputDigest !== `sha256:${digest}`) ||
    intent.expectedGeneration !== proof.selected.grant.generation ||
    !isDeepStrictEqual(proof.selected.grant, intent.target)
  )
    return { state: 'conflict' };
  const prior = inspectKernelInputProofInDb(db, intent, completeHistory);
  if (prior.state !== 'absent') return prior;
  const original = storedStep(db, proof.obligation);
  const fact = original.invocation.carriage.kernelInput;
  if (
    fact?.kind !== 'input-obligation' ||
    original.row.state !== 'completed' ||
    !isDeepStrictEqual(fact.selected, proof.selected) ||
    !isDeepStrictEqual(intent.target.execution, proof.obligation.execution) ||
    !isDeepStrictEqual(proposal.execution.ref, proof.obligation.execution) ||
    !isDeepStrictEqual(proposal.inspectedStep, proof.obligation) ||
    (proposal.control.kind !== 'observe' &&
      !(
        proposal.control.kind === 'consume-receipt' &&
        proof.kind === 'intake' &&
        proof.finding === 'consumed'
      )) ||
    proposal.control.attemptId !== intent.target.attemptId ||
    proposal.control.operationId !== intent.target.operationId ||
    proposal.control.retryPermitted ||
    (proof.evidence !== null &&
      ('backendId' in proof.evidence
        ? proof.evidence.backendId !== intent.target.backendId ||
          intent.sourceOwner !== intent.target.backendId
        : !isDeepStrictEqual(proof.evidence.owner, fact.selected.input.owner)))
  )
    return { state: 'conflict' };
  // The verifier checks the committed submit deadline and the original preparation capability.
  if (!verifyEvidence(proof, intent.target)) return { state: 'unknown' };
  const step = { execution: proposal.execution.ref, stepId: intent.requestId };
  const receipt = storageReceipt(intent, { disposition: 'applied', result: { step } });
  commitKernelDecisionStep(
    db,
    {
      ...proposal,
      stepId: step.stepId,
      control: {
        ...proposal.control,
        invocationId: intent.requestId,
        fingerprint: `sha256:${digest}`,
      },
      carriage: {
        ...proposal.carriage,
        kernelInput: { version: 1, kind: 'input-proof', intent, proof },
      },
    },
    [receipt.receiptDigest]
  );
  return { state: 'settled', receipt };
}

/** One proof occurrence per original Worker submission, including a pre-contact refusal. */
function workerInputProofOccurrence(db: CoreDb, grant: ExecutionGrant) {
  const occurrence = {
    deploymentId: readDataRootLayoutMarker(db.dataRoot).deploymentId,
    sourceOwner: grant.backendId,
    verb: 'apply-execution-proof',
    occurrenceKey: `worker-input:${grant.operationId}`,
  } as const;
  return { ...occurrence, requestId: storageRequestId(occurrence) };
}

/** Only callers holding verified receiver or original no-contact evidence can settle the selection. */
export function commitWorkerInputFinding(
  db: CoreDb,
  lease: NanoHostRecoveryLease,
  finding:
    | { kind: 'consumed'; deploymentId: string; inputDigest: string; digest: string }
    | { kind: 'non-submission'; digest: string }
): boolean {
  const { attempt, grant } = lease;
  const obligation = readKernelInputObligation(db, grant, {
    owner: { kind: 'workspace', workspaceId: attempt.workspaceId },
    inputId: attempt.turnId,
  });
  if (!obligation) return finding.kind === 'non-submission';
  const { ref, original, selected } = obligation;
  const occurrence = workerInputProofOccurrence(db, grant);
  if (finding.kind === 'consumed' && occurrence.deploymentId !== finding.deploymentId) return false;
  const proof = {
    ...(finding.kind === 'consumed'
      ? ({ kind: 'intake', finding: 'consumed', boundary: 'receiver-read-back' } as const)
      : ({
          kind: 'non-submission',
          reason: 'refused-before-contact',
          boundary: 'original-preparation',
        } as const)),
    selected,
    obligation: ref,
    evidence: { backendId: grant.backendId, ref: occurrence.occurrenceKey, digest: finding.digest },
  };
  const { span } = original;
  const decision = commitKernelInputProofInDb(
    db,
    {
      ...original,
      carriage: {
        operation: 'submit',
        requestId: grant.operationId,
        sequence: null,
        bindingRef: grant.bindingRef,
      },
      inspectedStep: ref,
      control: { ...original.control, kind: 'observe' },
      span: {
        ...span,
        spanId: sha256Hex(occurrence.occurrenceKey).slice(0, 16),
        name: 'Worker input evidence',
        links: [
          {
            traceId: span.traceId,
            spanId: span.spanId,
            flags: 0,
            attributes: [],
            droppedAttributesCount: 0,
          },
        ],
      },
    },
    {
      ...occurrence,
      target: grant,
      expectedGeneration: grant.generation,
      inputDigest: sha256CanonicalJson(proof),
    },
    proof,
    true,
    (received, target) =>
      isDeepStrictEqual(target, grant) &&
      received.evidence?.digest === finding.digest &&
      selected.order === 0 &&
      selected.originalInvocationId === grant.turnId &&
      (finding.kind === 'non-submission' ||
        isDeepStrictEqual(original.control.inputRefs, [
          grant.inputRef,
          `sha256:${finding.inputDigest}`,
        ]))
  );
  return decision.state === 'settled';
}

export function readKernelInputObligation(
  db: CoreDb,
  grant: ExecutionGrant,
  input: Pick<SelectedExecutionInput['input'], 'owner' | 'inputId'>
) {
  const ref = { execution: grant.execution, stepId: kernelInputObligationId({ grant, input }) };
  if (
    !db.db.get(
      sql`SELECT 1 FROM control_execution_steps WHERE execution_id=${ref.execution.executionId} AND step_id=${ref.stepId}`
    )
  )
    return null;
  const original = readRetainedExecutionJournalIntent(db, ref);
  const fact = original.carriage.kernelInput;
  if (fact?.kind !== 'input-obligation' || !isDeepStrictEqual(fact.selected.grant, grant))
    throw new Error('Conflicting kernel input obligation.');
  return { ref, original, selected: fact.selected };
}

/** Derives the strongest retained finding for one input. A later unknown never weakens it. */
export function inspectKernelInputDisposition(
  db: CoreDb,
  obligation: ExecutionStepRef
): 'accepted' | 'consumed' | 'non-submission' | 'unknown' {
  const original = storedStep(db, obligation);
  const fact = original.invocation.carriage.kernelInput;
  if (fact?.kind !== 'input-obligation' || original.row.state !== 'completed') return 'unknown';
  const refs = db.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
      WHERE execution_id = ? AND inspected_execution_id = ? AND inspected_step_id = ?
        AND state = 'completed' ORDER BY ordinal`)
    .all(obligation.execution.executionId, obligation.execution.executionId, obligation.stepId) as {
    stepId: string;
  }[];
  let accepted = false;
  let consumed = false;
  let refusedBeforeContact = false;
  let removedBeforeProcessing = false;
  for (const { stepId } of refs) {
    const observed = storedStep(db, { execution: obligation.execution, stepId });
    const retained = observed.invocation.carriage.kernelInput;
    if (retained?.kind !== 'input-proof') continue;
    if (
      !isDeepStrictEqual(retained.proof.selected, fact.selected) ||
      inspectKernelInputProofInDb(db, retained.intent, false).state !== 'settled'
    )
      return 'unknown';
    if (retained.proof.kind === 'non-submission') {
      if (retained.proof.reason === 'refused-before-contact') refusedBeforeContact = true;
      else removedBeforeProcessing = true;
    } else if (retained.proof.finding === 'consumed') consumed = true;
    else if (retained.proof.finding === 'accepted') accepted = true;
  }
  const nonSubmission = refusedBeforeContact || removedBeforeProcessing;
  if ((consumed && nonSubmission) || (accepted && refusedBeforeContact)) return 'unknown';
  if (consumed) return 'consumed';
  if (nonSubmission) return 'non-submission';
  if (accepted) return 'accepted';
  return 'unknown';
}

type RepairPolicyAllocation = Extract<
  z.infer<typeof PolicyGrantV1Schema>,
  { kind: 'repair.model-call' }
>;

const repairEntryInput = z.strictObject({
  callId: z.string().min(1).max(128),
  routeRef: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9_.:-]+$/),
  allocationRef: z.string().min(1).max(512),
  policyRevision: PolicyDigestV1Schema,
  inputDigest: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/),
});

/** The trusted planner supplies the original actor, classified role and pinned redacted route. */
export function admitRepairCallEntryInDb(
  db: CoreDb,
  proposal: ExecutionJournalIntent,
  input: z.input<typeof repairEntryInput>,
  verifyCurrentEntry: (original: RepairCallIntent) => boolean
): StorageDecision<RepairCallIntent> {
  const { execution, control } = proposal;
  requireWriter(db, execution.ref);
  const parsed = repairEntryInput.safeParse(input);
  if (
    !parsed.success ||
    execution.definitionVersion !== CORE_REPAIR_EXECUTION_DEFINITION ||
    control.kind !== 'admit' ||
    !control.attemptId ||
    !PermissionDecisionIdSchema.safeParse(control.permittingDecisionRef).success ||
    !control.authorityRefs.includes('role:repair') ||
    control.retryPermitted
  )
    return { state: 'conflict' };
  const { callId, routeRef, allocationRef, policyRevision, inputDigest } = parsed.data;
  const occurrence = {
    deploymentId: readDataRootLayoutMarker(db.dataRoot).deploymentId,
    sourceOwner: 'control-kernel',
    verb: 'repair.model-call',
    occurrenceKey: callId,
  } as const;
  const ref = { execution: execution.ref, stepId: proposal.stepId };
  const intent: RepairCallIntent = {
    ...occurrence,
    requestId: storageRequestId(occurrence),
    target: {
      entryStep: ref,
      attemptId: control.attemptId,
      invocationId: control.invocationId,
      callId,
      routeRef,
      allocationRef,
    },
    expectedGeneration: policyRevision,
    inputDigest,
  };
  const fingerprint = repairReservationFingerprint(intent);
  const previous = db.sqlite
    .prepare(`SELECT execution_id AS executionId, step_id AS stepId FROM control_execution_steps
      WHERE (execution_id = ? AND step_id = ?)
        OR (json_extract(control_json, '$.definitionVersion') = ?
          AND json_extract(control_json, '$.kind') = 'admit'
          AND json_extract(invocation_json, '$.carriage.requestId') = ?)
      LIMIT 2`)
    .all(
      ref.execution.executionId,
      ref.stepId,
      CORE_REPAIR_EXECUTION_DEFINITION,
      intent.requestId
    ) as { executionId: string; stepId: string }[];
  if (previous.length > 1) return { state: 'conflict' };
  const [binding] = previous;
  if (binding) {
    if (binding.executionId !== ref.execution.executionId || binding.stepId !== ref.stepId)
      return { state: 'conflict' };
    const original = storedStep(db, ref);
    return original.row.state === 'completed' &&
      original.control.definitionVersion === CORE_REPAIR_EXECUTION_DEFINITION &&
      original.control.kind === 'admit' &&
      original.root.workId === execution.workId &&
      original.root.fingerprint === execution.fingerprint &&
      original.control.fingerprint === inputDigest &&
      isDeepStrictEqual(original.control.actor, control.actor) &&
      original.control.permittingDecisionRef === control.permittingDecisionRef &&
      original.invocation.carriage.operation === intent.verb &&
      original.invocation.carriage.requestId === intent.requestId &&
      isDeepStrictEqual(original.control.outputRefs, [fingerprint])
      ? { state: 'settled', receipt: intent }
      : { state: 'conflict' };
  }
  if (!verifyCurrentEntry(intent)) return { state: 'unknown' };
  commitKernelDecisionStep(
    db,
    {
      ...proposal,
      control: {
        ...control,
        fingerprint: inputDigest,
        inputRefs: [...new Set([...control.inputRefs, `repair-call:${callId}`])],
        authorityRefs: [...new Set([...control.authorityRefs, routeRef, allocationRef])],
      },
      carriage: { ...proposal.carriage, operation: intent.verb, requestId: intent.requestId },
    },
    [fingerprint]
  );
  return { state: 'settled', receipt: intent };
}

function repairReservationFingerprint(intent: RepairCallIntent): string {
  return `sha256:${sha256Hex(canonicalIdentifierName(intent))}`;
}

/** Inspects only the original committed deduction. Replaying it grants no provider contact. */
function inspectRepairDeduction(
  db: CoreDb,
  intent: RepairCallIntent,
  completeHistory: boolean
): RepairCallInspection {
  if (
    intent.verb !== 'repair.model-call' ||
    intent.occurrenceKey !== intent.target.callId ||
    intent.sourceOwner !== 'control-kernel' ||
    intent.requestId !== storageRequestId(intent)
  )
    return { state: 'conflict' };
  const previous = db.sqlite
    .prepare(
      'SELECT execution_id AS executionId, step_id AS stepId FROM control_execution_steps WHERE invocation_id = ?'
    )
    .get(intent.requestId) as { executionId: string; stepId: string } | undefined;
  if (!previous) return { state: completeHistory ? 'absent' : 'unknown' };
  const step = { execution: intent.target.entryStep.execution, stepId: previous.stepId };
  if (previous.executionId !== step.execution.executionId) return { state: 'conflict' };
  const retained = storedStep(db, step);
  if (
    retained.control.kind !== 'reserve' ||
    retained.control.definitionVersion !== CORE_REPAIR_EXECUTION_DEFINITION ||
    retained.control.fingerprint !== repairReservationFingerprint(intent)
  )
    return { state: 'conflict' };
  if (retained.row.state === 'failed') {
    const refusal = storageReceipt(intent, { disposition: 'refused', reason: 'budget' });
    return isDeepStrictEqual(retained.control.outputRefs, [refusal.receiptDigest])
      ? { state: 'refused', reason: 'budget' }
      : { state: 'unknown' };
  }
  const reservation = storageReceipt(intent, { disposition: 'applied', result: { step } });
  if (
    retained.row.state !== 'completed' ||
    !isDeepStrictEqual(retained.control.outputRefs, [reservation.receiptDigest])
  )
    return { state: 'unknown' };
  return { state: 'reserved', reservation };
}

function repairTerminalStepId(requestId: string): string {
  return `repair-terminal:${requestId}`;
}

function readRepairTerminalAudit(db: CoreDb, reservation: RepairCallReservation) {
  const { intent } = reservation;
  const ref = {
    execution: intent.target.entryStep.execution,
    stepId: repairTerminalStepId(intent.requestId),
  };
  const exists = db.sqlite
    .prepare('SELECT 1 FROM control_execution_steps WHERE execution_id=? AND step_id=?')
    .get(ref.execution.executionId, ref.stepId);
  if (!exists) return null;
  const step = storedStep(db, ref);
  const auditEventId = deriveEntityId('aud', [intent.requestId, 'repair.model-call/v1']);
  const row = db.sqlite
    .prepare('SELECT * FROM audit_events WHERE audit_event_id=?')
    .get(auditEventId);
  if (!row) throw new Error('Original repair terminal Audit is unavailable.');
  const audit = auditEventFromRow(row);
  if (
    step.row.state !== 'completed' ||
    step.control.kind !== 'terminal-publication' ||
    step.row.inspected_execution_id !== reservation.result.step.execution.executionId ||
    step.row.inspected_step_id !== reservation.result.step.stepId ||
    !isDeepStrictEqual(step.control.outputRefs, [
      auditEventId,
      `sha256:${sha256CanonicalJson(audit)}`,
      reservation.receiptDigest,
    ]) ||
    audit.action !== 'repair.model-call' ||
    audit.requestId !== intent.requestId ||
    audit.resource !== `repair-call:${intent.target.callId}` ||
    !step.invocation.carriage.repairTerminal ||
    audit.outcome !== step.invocation.carriage.repairTerminal.outcome.disposition
  )
    throw new Error('Original repair terminal Audit conflicts.');
  return { audit, evidence: step.invocation.carriage.repairTerminal.outcome };
}

/** Reads the original admission deduction, or its covering terminal Audit after a lost ACK. */
export function inspectRepairReservationStep(
  db: CoreDb,
  intent: RepairCallIntent,
  completeHistory: boolean
): RepairCallInspection {
  const deduction = inspectRepairDeduction(db, intent, completeHistory);
  if (deduction.state !== 'reserved') return deduction;
  try {
    const terminal = readRepairTerminalAudit(db, deduction.reservation);
    return terminal ? { state: 'terminal', auditEventId: terminal.audit.id } : deduction;
  } catch {
    return { state: 'unknown' };
  }
}

/** Joins the redacted original repair outcome and the covering Core terminal step. */
export function commitRepairTerminalAuditInDb(
  db: CoreDb,
  reservation: RepairCallReservation,
  proposal: ExecutionJournalIntent,
  outcome: RepairCallOutcome
): StorageDecision<string> {
  const parsed = repairOutcomeSchema.safeParse(outcome);
  if (!parsed.success) return { state: 'conflict' };
  const { intent } = reservation;
  const target = intent.target;
  requireWriter(db, target.entryStep.execution);
  const deduction = inspectRepairDeduction(db, intent, false);
  if (deduction.state !== 'reserved')
    return { state: deduction.state === 'conflict' ? 'conflict' : 'unknown' };
  if (!isDeepStrictEqual(reservation, deduction.reservation)) return { state: 'conflict' };
  const entry = storedStep(db, target.entryStep);
  const decision = PermissionDecisionIdSchema.safeParse(entry.control.permittingDecisionRef);
  if (
    !decision.success ||
    !entry.control.authorityRefs.includes('role:repair') ||
    !isDeepStrictEqual(proposal.execution.ref, target.entryStep.execution) ||
    proposal.execution.definitionVersion !== entry.root.definitionVersion ||
    proposal.execution.workId !== entry.root.workId ||
    proposal.execution.fingerprint !== entry.root.fingerprint ||
    !isDeepStrictEqual(proposal.inspectedStep, reservation.result.step) ||
    !isDeepStrictEqual(proposal.control.actor, entry.control.actor) ||
    proposal.control.kind !== 'terminal-publication' ||
    proposal.control.definitionVersion !== entry.control.definitionVersion ||
    proposal.control.attemptId !== target.attemptId ||
    proposal.control.permittingDecisionRef !== decision.data ||
    proposal.control.retryPermitted
  )
    return { state: 'conflict' };
  const terminal = readRepairTerminalAudit(db, reservation);
  if (terminal)
    return terminal.audit.outcome === parsed.data.disposition &&
      terminal.evidence.inputTokens === parsed.data.inputTokens &&
      terminal.evidence.outputTokens === parsed.data.outputTokens
      ? { state: 'settled', receipt: terminal.audit.id }
      : { state: 'conflict' };
  const now = new Date();
  const audit = prepareAuditEvent({
    action: 'repair.model-call',
    auditEventId: deriveEntityId('aud', [intent.requestId, 'repair.model-call/v1']),
    actor: entry.control.actor,
    category: 'capability',
    workspaceId: null,
    turnId: null,
    requestId: intent.requestId,
    permissionDecisionId: decision.data,
    resource: `repair-call:${target.callId}`,
    now,
    outcome: parsed.data.disposition,
    severity: parsed.data.disposition === 'succeeded' ? 'info' : 'warning',
    summary: 'Kernel repair model Call settled.',
  });
  appendAuditEvent(
    {
      run: (sqlText, ...params) => {
        const res = db.sqlite.prepare(sqlText).run(...params);
        return { changes: res.changes, lastInsertRowid: res.lastInsertRowid };
      },
    },
    audit
  );
  const stepId = repairTerminalStepId(intent.requestId);
  commitKernelDecisionStep(
    db,
    {
      ...proposal,
      stepId,
      control: { ...proposal.control, invocationId: stepId },
      carriage: {
        ...proposal.carriage,
        operation: intent.verb,
        requestId: intent.requestId,
        repairTerminal: { version: 1, outcome: parsed.data },
      },
    },
    [audit.id, `sha256:${sha256CanonicalJson(audit)}`, reservation.receiptDigest]
  );
  return { state: 'settled', receipt: audit.id };
}

/**
 * Deducts one Server Call with the original repair entry and current verified Policy/Vault authority.
 * The native owner verifies its current Policy publication and Vault authority inside this decision.
 */
export function commitRepairReservationStep(
  db: CoreDb,
  intent: RepairCallIntent,
  proposal: ExecutionJournalIntent,
  verifyCurrentAuthority: (original: RepairCallIntent) => {
    readonly allocationRef: string;
    readonly policyRevision: string;
    readonly allocation: RepairPolicyAllocation;
  } | null,
  completeHistory: boolean
):
  | { readonly state: 'reserved-now'; readonly reservation: RepairCallReservation }
  | RepairCallInspection {
  const target = intent.target;
  requireWriter(db, target.entryStep.execution);
  const prior = inspectRepairReservationStep(db, intent, completeHistory);
  if (prior.state !== 'absent') return prior;
  const entry = storedStep(db, target.entryStep);
  const control = proposal.control;
  if (
    entry.control.kind !== 'admit' ||
    entry.control.definitionVersion !== CORE_REPAIR_EXECUTION_DEFINITION ||
    entry.control.attemptId !== target.attemptId ||
    entry.control.invocationId !== target.invocationId ||
    entry.control.fingerprint !== intent.inputDigest ||
    !isDeepStrictEqual(entry.control.outputRefs, [repairReservationFingerprint(intent)]) ||
    !entry.control.inputRefs.includes(`repair-call:${target.callId}`) ||
    entry.invocation.carriage.operation !== intent.verb ||
    entry.root.phase !== 'open' ||
    !entry.control.permittingDecisionRef ||
    !entry.control.authorityRefs.includes('role:repair') ||
    !entry.control.authorityRefs.includes(target.allocationRef) ||
    !entry.control.authorityRefs.includes(target.routeRef) ||
    control.kind !== 'reserve' ||
    control.definitionVersion !== CORE_REPAIR_EXECUTION_DEFINITION ||
    control.invocationId !== intent.requestId ||
    control.attemptId !== target.attemptId ||
    control.permittingDecisionRef !== entry.control.permittingDecisionRef ||
    !isDeepStrictEqual(control.actor, entry.control.actor) ||
    !isDeepStrictEqual(proposal.execution.ref, target.entryStep.execution) ||
    !isDeepStrictEqual(proposal.inspectedStep, target.entryStep)
  )
    return { state: 'conflict' };

  const authority = verifyCurrentAuthority(intent);
  if (
    !authority ||
    authority.allocationRef !== target.allocationRef ||
    authority.policyRevision !== intent.expectedGeneration
  )
    return { state: 'unknown' };
  const { allocation } = authority;
  if (
    allocation.kind !== 'repair.model-call' ||
    allocation.scope !== 'server' ||
    allocation.unit !== 'model-call' ||
    allocation.window !== 'utc-day' ||
    !Number.isSafeInteger(allocation.limit) ||
    allocation.limit <= 0
  )
    return { state: 'unknown' };
  const windowStart = new Date();
  windowStart.setUTCHours(0, 0, 0, 0);
  const start = BigInt(windowStart.getTime()) * 1_000_000n;
  const end = start + 86_400_000_000_000n;
  const clocks = db.sqlite
    .prepare(`SELECT json_extract(invocation_json, '$.clock.admittedUnixNano')
      FROM control_execution_steps
      WHERE state = 'completed'
        AND json_extract(control_json, '$.definitionVersion') = ?
        AND json_extract(control_json, '$.kind') = 'reserve'`)
    .pluck()
    .iterate(CORE_REPAIR_EXECUTION_DEFINITION);
  let reserved = 0;
  for (const clock of clocks) {
    if (typeof clock !== 'string' || clock.length > 20) return { state: 'unknown' };
    const admittedAt = nano.safeParse(clock);
    if (!admittedAt.success) return { state: 'unknown' };
    if (admittedAt.data >= start && admittedAt.data < end) reserved += 1;
  }
  const allowed = reserved < allocation.limit;

  const admitted = writeExecutionJournalIntent(
    db,
    {
      ...proposal,
      control: { ...control, fingerprint: repairReservationFingerprint(intent) },
    },
    undefined,
    verifiedKernelStep
  );
  if (admitted.clock.admittedUnixNano < start || admitted.clock.admittedUnixNano >= end)
    throw new Error('Repair Call crossed the UTC Budget decision window.');
  const reservation = storageReceipt(intent, {
    disposition: 'applied',
    result: { step: admitted.ref },
  });
  const receiptDigest = allowed
    ? reservation.receiptDigest
    : storageReceipt(intent, { disposition: 'refused', reason: 'budget' }).receiptDigest;
  const root = readRoot(db, target.entryStep.execution);
  let endedAt = admitted.clock.admittedUnixNano;
  if (endedAt < proposal.span.startTimeUnixNano) endedAt = proposal.span.startTimeUnixNano;
  settleExecutionJournalStep(db, {
    ref: admitted.ref,
    expectedExecutionRevision: root.revision,
    state: allowed ? 'completed' : 'failed',
    outputRefs: [receiptDigest],
    span: {
      ...proposal.span,
      endTimeUnixNano: endedAt,
      status: { code: allowed ? 'OK' : 'ERROR' },
    },
    nextPhase: root.phase,
    terminalCause: root.terminalCause,
    exclusionRefs: root.exclusionRefs,
  });
  return allowed ? { state: 'reserved-now', reservation } : { state: 'refused', reason: 'budget' };
}

/** Reconstructs the original writable tuple for an exact retained occurrence after Boot. */
export function readRetainedExecutionJournalIntent(
  db: CoreDb | WorkspaceDb,
  ref: ExecutionStepRef
): ExecutionJournalIntent {
  const { root, row, control, invocation, span } = storedStep(db, ref);
  return {
    execution: {
      ref: root.ref,
      definitionVersion: root.definitionVersion,
      workId: root.workId,
      fingerprint: root.fingerprint,
      exclusionRefs: root.exclusionRefs,
      span: { ...root.span, endTimeUnixNano: null },
    },
    stepId: ref.stepId,
    parentStepId: row.parent_step_id,
    control,
    carriage: invocation.carriage,
    parent: invocation.parent,
    inspectedStep:
      row.inspected_step_id && row.inspected_execution_id
        ? {
            execution: { owner: ref.execution.owner, executionId: row.inspected_execution_id },
            stepId: row.inspected_step_id,
          }
        : null,
    span: { ...span, endTimeUnixNano: null },
  };
}

export function workerCollectionLossStepId(
  retirementRef: ExecutionStepRef,
  operation: WorkerCollectionOperation
): string {
  return `${workerCollectionLossKind}:${commandInputHash({ retirementRef, operation }).slice(7)}`;
}
