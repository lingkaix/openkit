import { ActorRefSchema, WorkOwnerSchema } from '@openkit/protocol';
import { z } from 'zod';
import {
  CoreIdleDeleteReceiptSchema,
  type ExecutionJournalAnyValue,
  type ExecutionJournalSpan,
  KernelExecutionEvidenceSchema,
  KernelGrantStepSchema,
  KernelInputStepSchema,
  type RepairCallOutcome,
  SchedulerPreparationClaimSchema,
  SchedulerRetirementSelectionSchema,
} from './execution-step-journal.js';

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

/** Release-authored interpretation for the existing Workspace Worker-Turn producers. */
export const WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION = 'workspace-worker-turn/v1';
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
