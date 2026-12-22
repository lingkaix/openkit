import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, isEntityId, SandboxPhysicalStopResultSchema } from '@openkit/protocol';
import type { HostDesiredObject } from '@openkit/worker-protocol';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import {
  isIdleDeleteReceiptFor,
  localCoreJournalIntent,
  readCoreIdleDeleteReceipt,
} from '../runtime/core-journal-records.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  readRetainedExecutionJournalIntent,
  retirementInspectionRef,
  settleExecutionJournalStep,
} from '../runtime/execution-journal.js';
import {
  type CoreIdleDeleteReceipt,
  CoreIdleDeleteReceiptSchema,
  type ExecutionJournalIntent,
  type ExecutionJournalSettlement,
  type ExecutionStepRef,
} from '../runtime/execution-step-journal.js';
import {
  NANOHOST_SANDBOX_OBJECT_OPERATIONS,
  workerEnvironmentEffectRequestId,
} from '../runtime/nanohost-effect-identity.js';
import { WorkerImageSettlementIdentitySchema } from '../runtime/worker-image-settlements-records.js';
import { commandInputHash } from './control-store-input.js';
import {
  type ControlCoreImageResult,
  CoreJournalRefusal,
  matchesIdleDeleteScopeRefs,
  RetirementInspectionIntentSchema,
  RetirementInspectionReceiptSchema,
} from './core-journal-codecs.js';
import type { DesiredAllocationTransition, DesiredStepTransition } from './core-write-ports.js';
import type {
  DesiredAuthoritativeReadyContext,
  DesiredBoundObligation,
} from './desired-object-decide.js';
import {
  type CallerSettlementMeta,
  doesRetainedExactStopCoverSandboxRequest,
  NanoHostDesiredObjectsRefusal,
  type ParsedOutboxImagePreparedProjection,
  type StoredNanoHostDesiredObject,
  type StoredSettlementMeta,
} from './nanohost-desired-objects-codecs.js';
import {
  applyNanoHostDesiredObjectsMutation,
  type HostDesiredSyncObligationHooks,
  type HostDesiredSyncObserver,
  readNanoHostDesiredObject,
} from './nanohost-desired-objects-native.js';
import { controlExecutionSteps, controlExecutions } from './schema/execution-journal.js';
import { schedulerExecutionAttempts } from './schema/index.js';
import type { CoreDb } from './vault-homes.js';

function maxBigInt(a: bigint, b: bigint): bigint {
  return a < b ? b : a;
}

function hasControlExecution(db: CoreDb, executionId: string): boolean {
  return (
    drizzle(db.sqlite)
      .select({ id: controlExecutions.id })
      .from(controlExecutions)
      .where(eq(controlExecutions.id, executionId))
      .get() !== undefined
  );
}

function readCoreIdleDeleteOccurrenceForSync(db: CoreDb, requestId: string) {
  const execution = {
    owner: { kind: 'server' as const },
    executionId: `idle-cleanup:${requestId}`,
  };
  if (!hasControlExecution(db, execution.executionId)) return null;
  const root = readExecutionJournalRoot(db, execution);
  const original = readExecutionJournalInvocation(db, { execution, stepId: `effect:${requestId}` });
  if (
    root.definitionVersion !== CORE_IDLE_CLEANUP_EXECUTION_DEFINITION ||
    root.workId !== requestId ||
    original.control.kind !== 'release' ||
    original.carriage.operation !== NANOHOST_SANDBOX_OBJECT_OPERATIONS[3] ||
    original.carriage.requestId !== requestId ||
    !original.control.attemptId
  )
    throw new CoreJournalRefusal('The Core idle Delete occurrence conflicts.');
  const attempt = requireSchedulerExecutionAttempt(db, original.control.attemptId);
  return { original, workspaceId: attempt.workspaceId };
}

function readRetirementInspectionIntentForSync(core: CoreDb, requestId: string) {
  const ref = retirementInspectionRef(requestId);
  if (!hasControlExecution(core, ref.execution.executionId)) return null;
  const root = readExecutionJournalRoot(core, ref.execution);
  const step = readExecutionJournalInvocation(core, ref);
  const rawInputRef = step.control.inputRefs[0];
  if (typeof rawInputRef !== 'string') {
    throw new CoreJournalRefusal('Original NanoHost retirement inspection conflicts.');
  }
  const reader = RetirementInspectionIntentSchema.safeParse(JSON.parse(rawInputRef));
  if (
    root.definitionVersion !== CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION ||
    root.workId !== requestId ||
    step.carriage.operation !== 'storage.inspect' ||
    step.carriage.requestId !== requestId ||
    step.control.inputRefs.length !== 1 ||
    !reader.success ||
    !isEntityId('sbxi', reader.data.incarnationId) ||
    workerEnvironmentEffectRequestId(reader.data.incarnationId, 'storage.inspect') !== requestId ||
    reader.data.requestId !== requestId ||
    reader.data.storageRef !== step.carriage.bindingRef ||
    step.control.fingerprint !== commandInputHash(reader.data)
  )
    throw new CoreJournalRefusal('Original NanoHost retirement inspection conflicts.');
  return { root, step, intent: reader.data };
}

function readRetirementInspectionReceiptForSync(
  core: CoreDb,
  original: NonNullable<ReturnType<typeof readRetirementInspectionIntentForSync>>
) {
  const { root, step, intent } = original;
  if (root.phase !== 'closed' || !['completed', 'failed'].includes(step.state)) return null;
  const linked = readExecutionJournalLinkedInspections(core, step.ref).find(
    ({ inspection }) =>
      isDeepStrictEqual(inspection.ref.execution, step.ref.execution) &&
      inspection.ref.stepId === `${step.ref.stepId}:consume` &&
      inspection.control.kind === 'consume-receipt' &&
      inspection.state === 'completed'
  );
  if (!linked)
    throw new CoreJournalRefusal('NanoHost retirement inspection consumption is missing.');
  const consumption = linked.inspection;
  const rawOutputRef = consumption.control.outputRefs[0];
  if (typeof rawOutputRef !== 'string') {
    throw new CoreJournalRefusal('NanoHost retirement inspection consumption conflicts.');
  }
  const receipt = RetirementInspectionReceiptSchema.parse(JSON.parse(rawOutputRef));
  const resultDigest = commandInputHash(receipt.result);
  if (
    receipt.requestId !== intent.requestId ||
    step.state !== ('failureCode' in receipt.result ? 'failed' : 'completed') ||
    consumption.control.outputRefs.length !== 1 ||
    !isDeepStrictEqual(consumption.control.inputRefs, [resultDigest]) ||
    !isDeepStrictEqual(step.control.outputRefs, [resultDigest]) ||
    consumption.control.fingerprint !== commandInputHash(receipt)
  )
    throw new CoreJournalRefusal('NanoHost retirement inspection consumption conflicts.');
  return receipt;
}

function assertCompatibleJournalReplay(
  original: { result: object; observer: { readonly connectionGeneration: number } },
  received: { result: object; observer: { readonly connectionGeneration: number } }
): void {
  const { connectionGeneration, ...target } = original.observer;
  const { connectionGeneration: current, ...observed } = received.observer;
  if (
    !isDeepStrictEqual(target, observed) ||
    !isDeepStrictEqual(original.result, received.result) ||
    current < connectionGeneration ||
    ('failureCode' in original.result && current === connectionGeneration)
  ) {
    throw new CoreJournalRefusal('NanoHost effect receipt replay conflicts.');
  }
}

/** Protected Core journal writers injected exclusively by `core-journal-native.ts`. */
export interface CoreHostJournalWriters {
  readonly settleIdleDelete: (
    db: CoreDb,
    intent: ExecutionJournalIntent,
    state: 'completed' | 'failed',
    resultFingerprint: string,
    processWitness: string,
    receipt: CoreIdleDeleteReceipt
  ) => void;
  readonly settleImageResult?: (db: CoreDb, input: ControlCoreImageResult) => string;
  readonly writeInspectionStep: (
    db: CoreDb,
    intent: ExecutionJournalIntent
  ) => { readonly ref: ExecutionStepRef };
  readonly settleInspectionResult: (db: CoreDb, input: ExecutionJournalSettlement) => unknown;
  readonly writeAllocationStep: (
    db: CoreDb,
    intent: ExecutionJournalIntent,
    processWitness: string
  ) => { readonly ref: ExecutionStepRef };
  readonly readWorkspaceLifecycle: (
    sqlite: CoreDb['sqlite'],
    workspaceId: string
  ) => { readonly state: string } | null | undefined;
  readonly readAuthoritativeReadyFacts: HostDesiredSyncObligationHooks['readAuthoritativeReadyFacts'];
  readonly verifyNativeHandoffReceipt?: HostDesiredSyncObligationHooks['verifyNativeHandoffReceipt'];
  readonly verifyPhysicalEpochReplacementFence?: HostDesiredSyncObligationHooks['verifyPhysicalEpochReplacementFence'];
  readonly verifyOperatorFenceAttestation?: HostDesiredSyncObligationHooks['verifyOperatorFenceAttestation'];
}

type CoreHostJournalReaders = Omit<
  CoreHostJournalWriters,
  | 'settleIdleDelete'
  | 'writeInspectionStep'
  | 'settleInspectionResult'
  | 'writeAllocationStep'
  | 'settleImageResult'
>;

/** Settles one open retirement-inspection step and its linked consumption inside the Core tx. */
export function commitRetirementInspectionSettlementInDb(
  core: CoreDb,
  original: NonNullable<ReturnType<typeof readRetirementInspectionIntentForSync>>,
  receipt: z.output<typeof RetirementInspectionReceiptSchema>,
  writers: Pick<CoreHostJournalWriters, 'writeInspectionStep' | 'settleInspectionResult'>,
  _decision?: DesiredStepTransition
): void {
  const { root, step } = original;
  const { span } = readRetainedExecutionJournalIntent(core, step.ref);
  const end = BigInt(Date.now()) * 1_000_000n;
  const resultDigest = commandInputHash(receipt.result);
  const failed = 'failureCode' in receipt.result;
  const timestamp = new Date().toISOString();
  const consumption = localCoreJournalIntent({
    definitionVersion: CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
    executionId: step.ref.execution.executionId,
    stepId: `${step.ref.stepId}:consume`,
    workId: receipt.requestId,
    fingerprint: commandInputHash(receipt),
    kind: 'consume-receipt',
    actorId: 'system:nanohost-storage-inspect',
    inputRefs: [resultDigest],
    authorityRefs: step.control.authorityRefs,
    carriage: step.carriage,
    timestamp,
    root,
    inspected: { ref: step.ref, span },
  });
  writers.settleInspectionResult(core, {
    ref: step.ref,
    expectedExecutionRevision: root.revision,
    state: failed ? 'failed' : 'completed',
    outputRefs: [resultDigest],
    span: {
      ...span,
      endTimeUnixNano: maxBigInt(end, span.startTimeUnixNano),
      status: { code: failed ? 'ERROR' : 'OK' },
    },
    nextPhase: 'open',
    terminalCause: null,
    exclusionRefs: [],
  });
  const consumed = writers.writeInspectionStep(core, consumption);
  writers.settleInspectionResult(core, {
    ref: consumed.ref,
    expectedExecutionRevision: readExecutionJournalRoot(core, step.ref.execution).revision,
    state: 'completed',
    outputRefs: [canonicalJsonText(receipt)],
    span: {
      ...consumption.span,
      endTimeUnixNano: consumption.span.startTimeUnixNano,
      status: { code: 'OK' },
    },
    nextPhase: 'closed',
    terminalCause: null,
    exclusionRefs: [],
  });
}

/** Returns whether an image desired object was already emitted or observed by a Host Sync (S1/S2). */
export function isImageDesiredObjectAlreadyObservable(db: CoreDb, ref: ExecutionStepRef): boolean {
  const invocation = readExecutionJournalInvocation(db, ref);
  const targetId = invocation.control.target?.targetId;
  const requestId = invocation.carriage.requestId;
  if (!targetId || !requestId) return false;
  const desired = readNanoHostDesiredObject(db.sqlite, targetId, requestId);
  if (!desired) return false;
  return (
    desired.everContacted ||
    (desired.contactLevel !== undefined && desired.contactLevel >= 1) ||
    desired.lastObservedSeq !== null ||
    desired.lastStatus !== null
  );
}

/** Withdraws an image desired object atomically when its Core intent is cancelled or abandoned. */
export function withdrawCancelledImageDesiredObject(
  db: CoreDb,
  ref: ExecutionStepRef,
  obligationHooks: HostDesiredSyncObligationHooks
): void {
  const invocation = readExecutionJournalInvocation(db, ref);
  const targetId = invocation.control.target?.targetId;
  const requestId = invocation.carriage.requestId;
  if (!targetId || !requestId) return;
  applyNanoHostDesiredObjectsMutation(
    db.sqlite,
    {
      kind: 'advance-want',
      targetId,
      objectId: requestId,
      want: 'absent',
      advanceRequestId: `withdraw-image:${ref.execution.executionId}:${ref.stepId}`,
    },
    obligationHooks,
    null,
    new Date().toISOString()
  );
}

function idleDeleteOccurrenceMatchesScope(
  occurrence: NonNullable<ReturnType<typeof readCoreIdleDeleteOccurrenceForSync>>,
  scope: {
    readonly targetId: string;
    readonly incarnationId: string;
    readonly sandboxBindingRef: string | null;
    readonly attemptId: string | null;
  }
): boolean {
  if (
    occurrence.original.control.target?.targetId &&
    occurrence.original.control.target.targetId !== scope.targetId
  ) {
    return false;
  }
  if (
    scope.sandboxBindingRef !== null &&
    occurrence.original.carriage.bindingRef !== scope.sandboxBindingRef
  ) {
    return false;
  }
  if (
    occurrence.original.control.attemptId &&
    !matchesIdleDeleteScopeRefs(
      occurrence.original.control.inputRefs,
      occurrence.original.control.attemptId,
      scope.incarnationId
    )
  ) {
    return false;
  }
  return true;
}

function retirementInspectionMatchesScope(
  original: NonNullable<ReturnType<typeof readRetirementInspectionIntentForSync>>,
  scope: {
    readonly targetId: string;
    readonly storageRef: string | null;
    readonly attachmentGeneration: number | null;
  }
): boolean {
  if (original.intent.target.targetId !== scope.targetId) {
    return false;
  }
  if (
    scope.storageRef === null ||
    scope.storageRef.length === 0 ||
    original.intent.storageRef !== scope.storageRef
  ) {
    return false;
  }
  if (
    scope.attachmentGeneration === null ||
    original.intent.attachmentGeneration !== scope.attachmentGeneration
  ) {
    return false;
  }
  return true;
}

const ImageOperationSchema = z.enum(['image.acquire', 'image.build']);

/** A fully prepared Core journal write (B-R2): built from loaded facts before decide, executed after apply. */
export type DesiredJournalWrite =
  | {
      readonly kind: 'settle-step';
      readonly writer: 'journal' | 'inspection';
      readonly settlement: ExecutionJournalSettlement;
    }
  | { readonly kind: 'write-allocation-intent'; readonly intent: ExecutionJournalIntent }
  | { readonly kind: 'settle-image-result'; readonly input: ControlCoreImageResult }
  | {
      readonly kind: 'settle-retirement-inspection';
      readonly original: NonNullable<ReturnType<typeof readRetirementInspectionIntentForSync>>;
      readonly receipt: z.output<typeof RetirementInspectionReceiptSchema>;
    }
  | {
      readonly kind: 'settle-idle-delete';
      readonly intent: ExecutionJournalIntent;
      readonly state: 'completed' | 'failed';
      readonly fingerprint: string;
      readonly receipt: CoreIdleDeleteReceipt;
    };

/** Prepared settlements of one open obligation for the outcomes that do not depend on a report. */
export interface DesiredObligationJournal {
  readonly cancelled: DesiredJournalWrite | null;
  readonly unknown: DesiredJournalWrite | null;
}

/** Prepared settlements of one open Sandbox allocation, by its closing state. */
export type DesiredAllocationJournal = Readonly<
  Record<DesiredAllocationTransition['nextState'], DesiredJournalWrite>
>;

/** The one fact-resolver query (B-R5): admission, withdrawal and reload all ask it. */
export interface DesiredFactQuery {
  readonly mode: 'admit' | 'reload';
  readonly imageHandoff: ParsedOutboxImagePreparedProjection | null;
  readonly targetId: string;
  readonly object: HostDesiredObject;
  readonly meta: CallerSettlementMeta;
  readonly desiredRowExists: boolean;
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly observedAt: string;
}

/** Facts resolved from the Core fact tables for one desired object. */
export interface DesiredObjectFacts {
  readonly obligations: readonly DesiredBoundObligation[];
  readonly obligationJournal: ReadonlyMap<string, DesiredObligationJournal>;
  readonly allocationOpen: boolean;
  readonly allocationJournal: DesiredAllocationJournal | null;
  /** Sandbox Run admission: the resolved allocation step, and its intent write when it is new. */
  readonly admission: {
    readonly executionId: string;
    readonly stepId: string;
    readonly intentWrite: DesiredJournalWrite | null;
  } | null;
  /** Image acquire: the resolved bound step (open or settled), for report settlement. */
  readonly acquireStep: { readonly executionId: string; readonly stepId: string } | null;
}

/** Report-specific prepared settlements of one reported object (apply-sync). */
export interface DesiredReportJournal {
  readonly acquisitionDecisionDigest: string | null;
  readonly imageResult: DesiredJournalWrite | null;
  readonly retirementResult: DesiredJournalWrite | null;
  readonly retirementRefusedReason: string | null;
}

function nanosAt(observedAt: string): bigint {
  return BigInt(Date.parse(observedAt)) * 1_000_000n;
}

function settleWrite(
  db: CoreDb,
  ref: ExecutionStepRef,
  expectedExecutionRevision: number,
  state: 'cancelled' | 'unknown' | 'failed' | 'completed',
  terminalCause: 'cancelled' | 'unknown' | 'aborted' | null,
  writer: 'journal' | 'inspection',
  observedAt: string
): DesiredJournalWrite {
  const retained = readRetainedExecutionJournalIntent(db, ref);
  return {
    kind: 'settle-step',
    writer,
    settlement: {
      ref,
      expectedExecutionRevision,
      state,
      outputRefs: [],
      span: {
        ...retained.span,
        endTimeUnixNano: maxBigInt(nanosAt(observedAt), retained.span.startTimeUnixNano),
        status: { code: state === 'completed' ? 'OK' : state === 'cancelled' ? 'UNSET' : 'ERROR' },
      },
      nextPhase: 'closed',
      terminalCause,
      exclusionRefs: [],
    },
  };
}

function factRefusal(reason: string, options?: ErrorOptions): NanoHostDesiredObjectsRefusal {
  return new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', reason, 409, options);
}

function readJournalOrRefuse<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof NanoHostDesiredObjectsRefusal) throw error;
    throw factRefusal(
      error instanceof Error ? error.message : 'Core journal fact failed integrity verification.',
      { cause: error }
    );
  }
}

/** Every `image.acquire` step for one request ID, read from the step table alone (no join). */
function findImageAcquireSteps(
  db: CoreDb,
  requestId: string
): ReadonlyArray<{ readonly executionId: string; readonly stepId: string }> {
  const orphanOpenRoot = drizzle(db.sqlite).get<{ id: string }>(sql`
    SELECT r.id
    FROM control_executions r
    WHERE r.definition_version = ${CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION}
      AND r.phase <> 'closed'
      AND NOT EXISTS (
        SELECT 1 FROM control_execution_steps s WHERE s.execution_id = r.id
      )
    LIMIT 1
  `);
  if (orphanOpenRoot !== undefined) {
    throw factRefusal(
      `Open Core image acquisition root (${orphanOpenRoot.id}) is missing its execution step.`
    );
  }
  const rows = drizzle(db.sqlite)
    .select({
      executionId: controlExecutionSteps.executionId,
      stepId: controlExecutionSteps.stepId,
      invocationJson: controlExecutionSteps.invocationJson,
    })
    .from(controlExecutionSteps)
    .all();
  const matches: Array<{ readonly executionId: string; readonly stepId: string }> = [];
  for (const row of rows) {
    let invocation: {
      readonly carriage?: { readonly operation?: unknown; readonly requestId?: unknown };
    };
    try {
      invocation = JSON.parse(row.invocationJson) as typeof invocation;
    } catch (cause) {
      throw factRefusal(
        `Core execution step (${row.executionId}/${row.stepId}) has corrupt invocation_json.`,
        { cause }
      );
    }
    if (
      invocation.carriage?.operation === 'image.acquire' &&
      invocation.carriage?.requestId === requestId
    ) {
      if (!hasControlExecution(db, row.executionId)) {
        throw factRefusal(
          `Core image.acquire step (${row.executionId}/${row.stepId}) for ${requestId} has no execution root.`
        );
      }
      matches.push({ executionId: row.executionId, stepId: row.stepId });
    }
  }
  return matches;
}

function preparedIdentityOf(meta: CallerSettlementMeta, objectId: string) {
  if (meta.metaKind !== 'image-prepared') {
    throw factRefusal(`Image ${objectId} bound to a Core step carries no prepared-image identity.`);
  }
  const op = ImageOperationSchema.safeParse(meta.operation);
  const parsed = WorkerImageSettlementIdentitySchema.safeParse({
    authoredArtifactId: meta.authoredArtifactId,
    authoredArtifactVersion: meta.authoredArtifactVersion,
    authoredContentDigest: meta.authoredContentDigest,
    inputDigest: meta.inputDigest,
  });
  if (!op.success || !parsed.success) {
    throw factRefusal(
      `Prepared image ${objectId} metadata failed WorkerImageSettlementIdentitySchema validation.`
    );
  }
  return { operation: op.data, ...parsed.data };
}

function targetAuthorityOf(ready: DesiredAuthoritativeReadyContext): string {
  return `image-acquire-target/v1:${commandInputHash({
    targetId: ready.targetId,
    identityId: ready.identityId,
    deploymentId: ready.deploymentId,
    physicalEpoch: ready.physicalEpoch,
  })}`;
}

/**
 * The binding keeps the original connection generation. A transport reattach on the same live
 * Epoch keeps the accepted effect, so any original generation up to the current one qualifies.
 */
function bindingOnReadyEpoch(binding: string, ready: DesiredAuthoritativeReadyContext): boolean {
  const prefix = `nanohost-target/v1:${ready.deploymentId}:${ready.targetId}:`;
  const suffix = `:${ready.physicalEpoch}`;
  if (!binding.startsWith(prefix) || !binding.endsWith(suffix)) return false;
  const generation = binding.slice(prefix.length, binding.length - suffix.length);
  return /^[1-9]\d*$/.test(generation) && Number(generation) <= ready.connectionGeneration;
}

function resolveImageFacts(db: CoreDb, query: DesiredFactQuery): DesiredObjectFacts {
  const { object, meta, targetId } = query;
  if (object.kind !== 'image') throw new Error('resolveImageFacts requires an image object.');
  const steps = findImageAcquireSteps(db, object.id);
  const metaRef = meta.metaKind === 'image-prepared' ? meta.originalExecutionRef : null;
  const none: DesiredObjectFacts = {
    obligations: [],
    obligationJournal: new Map(),
    allocationOpen: false,
    allocationJournal: null,
    admission: null,
    acquireStep: null,
  };
  if (meta.metaKind === 'image-prepared') preparedIdentityOf(meta, object.id);
  if (object.spec.operation !== 'acquire') {
    if (steps.length > 0) {
      throw factRefusal(
        `Core image.acquire execution step exists for requestId ${object.id}; image ${object.spec.operation} cannot bind it.`
      );
    }
    return none;
  }
  if (steps.length > 1) {
    throw factRefusal(
      `Multiple Core image.acquire execution steps exist for requestId ${object.id}.`
    );
  }
  if (steps.length === 0) {
    if (metaRef !== null) {
      throw factRefusal(
        `Image acquire ${object.id} originalExecutionRef (${metaRef.executionId}/${metaRef.stepId}) does not resolve to a Core step.`
      );
    }
    return none;
  }
  const found = steps[0]!;
  if (metaRef === null) {
    throw factRefusal(
      `Core image.acquire execution step exists for requestId ${object.id}; the desired object cannot omit originalExecutionRef.`
    );
  }
  if (metaRef.executionId !== found.executionId || metaRef.stepId !== found.stepId) {
    throw factRefusal(
      `Image acquire ${object.id} originalExecutionRef disagrees with its Core step (${found.executionId}/${found.stepId}).`
    );
  }
  const identity = preparedIdentityOf(meta, object.id);
  if (identity.operation !== 'image.acquire') {
    throw factRefusal(`Image acquire ${object.id} prepared identity names ${identity.operation}.`);
  }
  const execution = { owner: { kind: 'server' as const }, executionId: found.executionId };
  const ref: ExecutionStepRef = { execution, stepId: found.stepId };
  const root = readJournalOrRefuse(() => readExecutionJournalRoot(db, execution));
  const step = readJournalOrRefuse(() => readExecutionJournalInvocation(db, ref));
  const stepTarget = step.control.target?.targetId;
  const expectedInputRefs = [
    `artifact/v1:${identity.authoredArtifactId}:${identity.authoredArtifactVersion}:${identity.authoredContentDigest}`,
    `image-input/v1:${identity.inputDigest}`,
  ];
  if (
    root.definitionVersion !== CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION ||
    step.carriage.operation !== 'image.acquire' ||
    step.carriage.requestId !== object.id ||
    stepTarget !== targetId ||
    step.carriage.imageReference !== object.spec.imageReference ||
    step.control.inputRefs.length !== 2 ||
    step.control.inputRefs[0] !== expectedInputRefs[0] ||
    step.control.inputRefs[1] !== expectedInputRefs[1]
  ) {
    throw factRefusal(
      `Core image.acquire step (${found.executionId}/${found.stepId}) disagrees with desired image ${object.id} (definition, operation, request, target, imageReference or inputRefs).`
    );
  }
  const handoff = query.imageHandoff;
  if (handoff !== null && handoff.originalExecutionRef !== null) {
    const failure = handoff.resultDigest === 'failure:effect_failed';
    const settlement = imageAcquisitionSettlement(
      object.id,
      identity,
      failure
        ? { kind: 'failure', failureCode: 'effect_failed' }
        : { kind: 'success', imageDigest: handoff.resultDigest }
    );
    const digest = commandInputHash(settlement);
    if (
      (root.phase !== 'closed' && !(failure && root.phase === 'closing')) ||
      step.state !== (failure ? 'failed' : 'completed') ||
      handoff.acquisitionDecisionDigest !== digest ||
      !isDeepStrictEqual(step.control.outputRefs, [digest])
    ) {
      throw factRefusal(
        `Image handoff for ${object.id} disagrees with its terminal Core acquisition decision.`
      );
    }
  }
  const open = root.phase !== 'closed' && step.state === 'intent';
  if (open) {
    const ready = query.authoritativeReady;
    if (ready === null) {
      throw factRefusal(
        `Open Core image.acquire step for ${object.id} needs the authoritative Ready target authority.`
      );
    }
    const binding = step.carriage.bindingRef;
    if (
      !step.control.authorityRefs.includes(targetAuthorityOf(ready)) ||
      binding === null ||
      !step.control.authorityRefs.includes(binding) ||
      !bindingOnReadyEpoch(binding, ready)
    ) {
      throw factRefusal(
        `Core execution step (${found.executionId}/${found.stepId}) authorityRefs disagree with current authoritative Ready target/epoch/generation (${ready.deploymentId}:${ready.targetId}:${ready.connectionGeneration}:${ready.physicalEpoch}).`
      );
    }
  } else if (query.mode === 'admit' && object.want === 'run') {
    throw factRefusal(
      `Core execution step (${found.executionId}/${found.stepId}) is already settled (${root.phase}/${step.state}).`
    );
  }
  const obligationJournal = new Map<string, DesiredObligationJournal>();
  const obligations: DesiredBoundObligation[] = [];
  if (open) {
    obligations.push({
      kind: 'image-acquire',
      obligationId: object.id,
      occurrenceId: object.id,
      open: true,
      receiptRequired: false,
    });
    obligationJournal.set(object.id, {
      cancelled: settleWrite(
        db,
        ref,
        root.revision,
        'cancelled',
        'cancelled',
        'journal',
        query.observedAt
      ),
      unknown: settleWrite(
        db,
        ref,
        root.revision,
        'unknown',
        'unknown',
        'journal',
        query.observedAt
      ),
    });
  }
  return {
    obligations,
    obligationJournal,
    allocationOpen: false,
    allocationJournal: null,
    admission: null,
    acquireStep: { executionId: found.executionId, stepId: found.stepId },
  };
}

/** Use the original Create binding because later operations can replace the attempt's operationId. */
export function withdrawClosingAttemptAllocation(
  db: CoreDb,
  attemptId: string,
  bindingRef: string,
  observedAt: string,
  obligationHooks: HostDesiredSyncObligationHooks
): void {
  const allocations = drizzle(db.sqlite).all<{ createRequestId: string; targetId: string }>(sql`
    SELECT r.work_id AS createRequestId, json_extract(s.control_json, '$.inputRefs[6]') AS targetId
    FROM control_execution_steps s JOIN control_executions r ON r.id = s.execution_id
    WHERE json_extract(s.invocation_json, '$.carriage.bindingRef') = ${bindingRef}
      AND json_extract(s.control_json, '$.definitionVersion') = ${CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION}
      AND json_extract(s.invocation_json, '$.carriage.operation') = ${NANOHOST_SANDBOX_OBJECT_OPERATIONS[0]}
      AND json_extract(s.control_json, '$.inputRefs[0]') = ${attemptId}
      AND r.phase <> 'closed'
  `);
  for (const { createRequestId, targetId } of allocations) {
    applyNanoHostDesiredObjectsMutation(
      db.sqlite,
      { kind: 'withdraw-core-sandbox-allocation', targetId, createRequestId },
      obligationHooks,
      null,
      observedAt,
      attemptId
    );
  }
}

/** A withdrawal locates the original before reload checks its full binding against the Sandbox. */
function resolveSandboxAllocation(
  db: CoreDb,
  createRequestId: string,
  expected: {
    readonly inputRefs: readonly string[];
    readonly fingerprint: string;
  } | null
) {
  const executionId = `sandbox-allocation:${createRequestId}`;
  const rows = drizzle(db.sqlite)
    .select({ stepId: controlExecutionSteps.stepId })
    .from(controlExecutionSteps)
    .where(eq(controlExecutionSteps.executionId, executionId))
    .all();
  if (!hasControlExecution(db, executionId)) {
    if (rows.length === 0) return null;
    throw factRefusal(`Core Sandbox allocation step for ${executionId} has no execution root.`);
  }
  if (rows.length !== 1) {
    throw factRefusal(
      `Open Core Sandbox allocation root ${executionId} is missing its execution step.`
    );
  }
  const execution = { owner: { kind: 'server' as const }, executionId };
  const ref: ExecutionStepRef = { execution, stepId: rows[0]!.stepId };
  const root = readJournalOrRefuse(() => readExecutionJournalRoot(db, execution));
  const step = readJournalOrRefuse(() => readExecutionJournalInvocation(db, ref));
  const [attemptId, incarnationId, bindingRef, epoch, , , targetId] = step.control.inputRefs;
  if (
    !incarnationId ||
    !targetId ||
    step.control.inputRefs.length !== 7 ||
    ref.stepId !== `admit:${incarnationId}` ||
    root.definitionVersion !== CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION ||
    root.workId !== createRequestId ||
    root.fingerprint !== step.control.fingerprint ||
    step.control.workId !== createRequestId ||
    step.carriage.operation !== NANOHOST_SANDBOX_OBJECT_OPERATIONS[0] ||
    step.carriage.requestId !== createRequestId ||
    step.carriage.bindingRef !== bindingRef ||
    !isDeepStrictEqual(step.control.authorityRefs, [attemptId, bindingRef, epoch]) ||
    (expected !== null &&
      (step.control.fingerprint !== expected.fingerprint ||
        !isDeepStrictEqual(step.control.inputRefs, expected.inputRefs)))
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Sandbox allocation decision ${executionId} conflicts with its original intent.`
    );
  }
  return { root, step, ref, incarnationId, targetId };
}

function resolveSandboxFacts(
  db: CoreDb,
  query: DesiredFactQuery,
  writers: CoreHostJournalReaders
): DesiredObjectFacts {
  const { object, meta, targetId } = query;
  if (object.kind !== 'sandbox' || meta.metaKind !== 'sandbox') {
    throw new Error('resolveSandboxFacts requires a Sandbox object and Sandbox metadata.');
  }
  const spec = object.spec;
  const executionId = `sandbox-allocation:${spec.createRequestId}`;
  const stepId = `admit:${spec.incarnationId}`;
  const inputRefs = [
    spec.attemptId,
    spec.incarnationId,
    spec.sandboxBindingRef,
    spec.originPhysicalEpoch,
    spec.storage.storageRef,
    String(spec.storage.attachmentGeneration),
    targetId,
  ];
  const authorityRefs = [spec.attemptId, spec.sandboxBindingRef, spec.originPhysicalEpoch];
  const obligations: DesiredBoundObligation[] = [];
  const obligationJournal = new Map<string, DesiredObligationJournal>();
  let allocationOpen = false;
  let allocationJournal: DesiredAllocationJournal | null = null;
  let admission: DesiredObjectFacts['admission'] = null;
  const fingerprint = commandInputHash({
    definition: CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
    targetId,
    spec,
  });
  const allocation = resolveSandboxAllocation(db, spec.createRequestId, {
    inputRefs,
    fingerprint,
  });
  const attemptRow = drizzle(db.sqlite)
    .select({ attemptId: schedulerExecutionAttempts.attemptId })
    .from(schedulerExecutionAttempts)
    .where(eq(schedulerExecutionAttempts.attemptId, spec.attemptId))
    .get();
  const attempt =
    attemptRow === undefined
      ? null
      : readJournalOrRefuse(() => requireSchedulerExecutionAttempt(db, spec.attemptId));
  const requireOpenAttempt = (detail: string) => {
    if (attempt === null) {
      throw factRefusal(
        `Core Sandbox allocation ${spec.createRequestId} requires an existing scheduler execution attempt (${spec.attemptId}).`
      );
    }
    if (
      attempt.phase !== 'open' ||
      attempt.backendId !== 'nanohost' ||
      attempt.terminalCause !== null ||
      attempt.bindingRef !== spec.sandboxBindingRef ||
      attempt.inputRef !== spec.packageSnapshotId
    ) {
      throw factRefusal(
        `Sandbox allocation authority for attempt ${spec.attemptId} is no longer open (${detail}).`
      );
    }
  };
  if (allocation !== null) {
    const { root, step, ref } = allocation;
    if (!query.desiredRowExists && query.mode === 'admit') {
      throw factRefusal(
        `Core Sandbox allocation root ${executionId} exists without its desired Sandbox ${object.id}.`
      );
    }
    if (
      meta.originalExecutionRef !== null &&
      (meta.originalExecutionRef.executionId !== executionId ||
        meta.originalExecutionRef.stepId !== stepId)
    ) {
      throw factRefusal(
        `Sandbox ${object.id} originalExecutionRef disagrees with its Core allocation ${executionId}/${stepId}.`
      );
    }
    if (
      query.mode === 'reload' &&
      (meta.originalExecutionRef === null ||
        meta.attemptId === null ||
        meta.createRequestId === null)
    ) {
      throw factRefusal(
        `Sandbox ${object.id} has a Core allocation ${executionId} but incomplete stored allocation metadata.`
      );
    }
    allocationOpen = root.phase !== 'closed' && step.state === 'intent';
    if (allocationOpen) {
      requireOpenAttempt('open allocation');
      const failed = settleWrite(
        db,
        ref,
        root.revision,
        'failed',
        'aborted',
        'journal',
        query.observedAt
      );
      allocationJournal = {
        'closed-cancelled': settleWrite(
          db,
          ref,
          root.revision,
          'cancelled',
          'cancelled',
          'journal',
          query.observedAt
        ),
        'settled-ready': settleWrite(
          db,
          ref,
          root.revision,
          'completed',
          null,
          'journal',
          query.observedAt
        ),
        'closed-failed': failed,
        released: failed,
      };
    } else if (query.mode === 'admit' && object.want === 'run') {
      throw factRefusal(
        `Sandbox allocation decision ${executionId} is already settled (${root.phase}/${step.state}) and cannot be re-admitted.`
      );
    } else if (attempt === null) {
      throw factRefusal(
        `Core Sandbox allocation ${executionId} references missing scheduler execution attempt ${spec.attemptId}.`
      );
    }
    if (query.mode === 'admit') {
      admission = { executionId, stepId, intentWrite: null };
    }
  } else {
    if (meta.originalExecutionRef !== null) {
      throw factRefusal(
        `Sandbox ${object.id} originalExecutionRef (${meta.originalExecutionRef.executionId}) does not resolve to a Core allocation.`
      );
    }
    if (query.mode === 'admit' && object.want === 'run' && !query.desiredRowExists) {
      // A Run admission opens a Core allocation exactly when its scheduler attempt exists;
      // an existing attempt must still be open (the fact decides, not a caller flag).
      if (attempt !== null) requireOpenAttempt('admission');
      const workspace =
        attempt !== null ? writers.readWorkspaceLifecycle(db.sqlite, attempt.workspaceId) : null;
      if (attempt !== null && (workspace?.state !== 'active' || attempt.deadline !== null)) {
        throw factRefusal(
          `Sandbox allocation authority for attempt ${spec.attemptId} is no longer open.`
        );
      }
      admission =
        attempt === null
          ? null
          : {
              executionId,
              stepId,
              intentWrite: {
                kind: 'write-allocation-intent',
                intent: localCoreJournalIntent({
                  definitionVersion: CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
                  executionId,
                  stepId,
                  workId: spec.createRequestId,
                  fingerprint,
                  kind: 'materialize',
                  actorId: 'system:nanohost-sandbox-allocation',
                  inputRefs,
                  authorityRefs,
                  carriage: {
                    operation: NANOHOST_SANDBOX_OBJECT_OPERATIONS[0],
                    requestId: spec.createRequestId,
                    sequence: null,
                    bindingRef: spec.sandboxBindingRef,
                  },
                  timestamp: query.observedAt,
                }),
              },
            };
    }
  }
  // Idle Delete occurrence of this incarnation.
  const occurrence = readJournalOrCoreRefusal(() =>
    readCoreIdleDeleteOccurrenceForSync(db, spec.deleteRequestId)
  );
  const scope = {
    targetId,
    incarnationId: object.id,
    sandboxBindingRef: spec.sandboxBindingRef,
    attemptId: spec.attemptId,
  };
  const matches = occurrence !== null && idleDeleteOccurrenceMatchesScope(occurrence, scope);
  const obligationId = `idle-cleanup:${spec.deleteRequestId}`;
  if (matches) {
    const root = readJournalOrRefuse(() =>
      readExecutionJournalRoot(db, occurrence.original.ref.execution)
    );
    const open = root.phase !== 'closed' && occurrence.original.state === 'intent';
    if (open) {
      obligations.push({
        kind: 'idle-delete',
        obligationId,
        occurrenceId: spec.deleteRequestId,
        open: true,
        receiptRequired: true,
      });
      obligationJournal.set(obligationId, {
        cancelled: settleWrite(
          db,
          occurrence.original.ref,
          root.revision,
          'cancelled',
          'cancelled',
          'journal',
          query.observedAt
        ),
        unknown: null,
      });
    } else if (meta.idleDeleteReceiptRequired) {
      obligations.push({
        kind: 'idle-delete',
        obligationId,
        occurrenceId: spec.deleteRequestId,
        open: false,
        receiptRequired: true,
      });
    }
  } else if (meta.idleDeleteReceiptRequired) {
    throw factRefusal(
      `Sandbox ${object.id} requires an idle-delete receipt without a matching Core idle-delete occurrence.`
    );
  }
  return {
    obligations,
    obligationJournal,
    allocationOpen,
    allocationJournal,
    admission,
    acquireStep: null,
  };
}

function resolveStorageFacts(db: CoreDb, query: DesiredFactQuery): DesiredObjectFacts {
  const { object, targetId } = query;
  if (object.kind !== 'storage') throw new Error('resolveStorageFacts requires a storage object.');
  const obligations: DesiredBoundObligation[] = [];
  const obligationJournal = new Map<string, DesiredObligationJournal>();
  const original = readJournalOrCoreRefusal(() =>
    readRetirementInspectionIntentForSync(db, object.id)
  );
  if (
    original !== null &&
    (object.spec.operation !== 'inspect' ||
      !retirementInspectionMatchesScope(original, {
        targetId,
        storageRef: object.spec.storageRef,
        attachmentGeneration: object.spec.attachmentGeneration,
      }))
  ) {
    throw factRefusal(`Storage ${object.id} conflicts with its original retirement inspection.`);
  }
  if (original !== null && original.root.phase !== 'closed' && original.step.state === 'intent') {
    obligations.push({
      kind: 'retirement-inspection',
      obligationId: object.id,
      occurrenceId: object.id,
      open: true,
      receiptRequired: true,
    });
    obligationJournal.set(object.id, {
      cancelled: settleWrite(
        db,
        original.step.ref,
        original.root.revision,
        'cancelled',
        'cancelled',
        'inspection',
        query.observedAt
      ),
      unknown: settleWrite(
        db,
        original.step.ref,
        original.root.revision,
        'unknown',
        'unknown',
        'inspection',
        query.observedAt
      ),
    });
  }
  return {
    obligations,
    obligationJournal,
    allocationOpen: false,
    allocationJournal: null,
    admission: null,
    acquireStep: null,
  };
}

function readJournalOrCoreRefusal<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof CoreJournalRefusal) throw factRefusal(error.message);
    throw error;
  }
}

/**
 * B-R5: The one fact resolver for admission, withdrawal and reload. It always runs, reads every
 * reference from the Core fact tables (steps, roots, scheduler attempts, idle-delete and retirement
 * occurrences), checks the exact target authority including the connection generation, and refuses
 * instead of inventing a missing reference.
 */
export function resolveDesiredObjectFactsInDb(
  db: CoreDb,
  writers: CoreHostJournalReaders,
  query: DesiredFactQuery
): DesiredObjectFacts {
  if (query.object.kind === 'image') return resolveImageFacts(db, query);
  if (query.object.kind === 'sandbox') return resolveSandboxFacts(db, query, writers);
  if (query.object.kind === 'storage') return resolveStorageFacts(db, query);
  return {
    obligations: [],
    obligationJournal: new Map(),
    allocationOpen: false,
    allocationJournal: null,
    admission: null,
    acquireStep: null,
  };
}

function imageAcquisitionSettlement(
  requestId: string,
  identity: ReturnType<typeof preparedIdentityOf>,
  outcome: ControlCoreImageResult['settlement']['outcome']
): ControlCoreImageResult['settlement'] {
  return {
    authoredArtifactId: identity.authoredArtifactId,
    authoredArtifactVersion: 1,
    authoredContentDigest: identity.authoredContentDigest,
    inputDigest: identity.inputDigest,
    requestId,
    operation: 'image.acquire',
    outcome,
  };
}

function prepareImageResult(
  objectId: string,
  meta: StoredSettlementMeta,
  acquireStep: { readonly executionId: string; readonly stepId: string },
  outcome:
    | { readonly kind: 'success'; readonly imageDigest: string }
    | { readonly kind: 'failure'; readonly failureCode: 'effect_failed' },
  observer: HostDesiredSyncObserver
): { readonly write: DesiredJournalWrite; readonly digest: string } {
  const identity = preparedIdentityOf(meta, objectId);
  if (identity.operation !== 'image.acquire') {
    throw factRefusal(`Image ${objectId} bound to an acquire step names ${identity.operation}.`);
  }
  const input: ControlCoreImageResult = {
    kind: 'image-result',
    ref: {
      execution: { owner: { kind: 'server' }, executionId: acquireStep.executionId },
      stepId: acquireStep.stepId,
    },
    settlement: imageAcquisitionSettlement(objectId, identity, outcome),
    target: {
      targetId: observer.targetId,
      identityId: observer.identityId,
      deploymentId: observer.deploymentId,
      connectionGeneration: observer.connectionGeneration,
      physicalEpoch: observer.physicalEpoch,
    },
  };
  return {
    write: { kind: 'settle-image-result', input },
    digest: commandInputHash(input.settlement),
  };
}

function prepareRetirementResult(
  db: CoreDb,
  requestId: string,
  result: Record<string, unknown>,
  observer: HostDesiredSyncObserver | null
): { readonly write: DesiredJournalWrite | null; readonly refusedReason: string | null } {
  const original = readJournalOrCoreRefusal(() =>
    readRetirementInspectionIntentForSync(db, requestId)
  );
  if (original === null) return { write: null, refusedReason: null };
  if (observer === null) {
    return {
      write: null,
      refusedReason: 'NanoHost retirement inspection requires an authenticated observer.',
    };
  }
  const parsedReceipt = RetirementInspectionReceiptSchema.safeParse({
    requestId,
    observer,
    result,
  });
  if (!parsedReceipt.success) {
    return {
      write: null,
      refusedReason: 'NanoHost retirement inspection receipt failed schema validation.',
    };
  }
  const receipt = parsedReceipt.data;
  const { intent, root, step } = original;
  if (
    observer.targetId !== intent.target.targetId ||
    observer.identityId !== intent.target.identityId ||
    observer.deploymentId !== intent.target.deploymentId ||
    observer.physicalEpoch !== intent.target.physicalEpoch ||
    observer.receiptStoreId !== intent.target.receiptStoreId ||
    observer.connectionGeneration < intent.target.connectionGeneration ||
    ('storageRef' in receipt.result && receipt.result.storageRef !== intent.storageRef)
  ) {
    return {
      write: null,
      refusedReason: 'NanoHost retirement inspection has no current original observer.',
    };
  }
  try {
    const prior = readRetirementInspectionReceiptForSync(db, original);
    if (prior) {
      assertCompatibleJournalReplay(prior, receipt);
      return { write: null, refusedReason: null };
    }
  } catch (error) {
    if (error instanceof CoreJournalRefusal) return { write: null, refusedReason: error.message };
    throw error;
  }
  if (step.state !== 'intent' || root.phase === 'closed') {
    return { write: null, refusedReason: 'NanoHost retirement inspection is no longer open.' };
  }
  return {
    write: { kind: 'settle-retirement-inspection', original, receipt },
    refusedReason: null,
  };
}

/** Creates the Core fact resolver, report preparation and write-only journal port for half B. */
export function createCoreHostObligationHooks(
  db: CoreDb,
  writers: CoreHostJournalReaders | CoreHostJournalWriters
): HostDesiredSyncObligationHooks {
  return {
    readAuthoritativeReadyFacts(targetId: string) {
      return writers.readAuthoritativeReadyFacts(targetId);
    },
    verifyPhysicalEpochReplacementFence(input) {
      return writers.verifyPhysicalEpochReplacementFence?.(input) === true;
    },
    verifyOperatorFenceAttestation(input) {
      return writers.verifyOperatorFenceAttestation?.(input) === true;
    },
    verifyNativeHandoffReceipt(input) {
      return writers.verifyNativeHandoffReceipt?.(input) === true;
    },
    resolveDesiredObjectFacts(query) {
      return resolveDesiredObjectFactsInDb(db, writers, query);
    },
    locateSandboxAllocation(createRequestId) {
      const allocation = resolveSandboxAllocation(db, createRequestId, null);
      if (allocation === null) return null;
      const { targetId, incarnationId } = allocation;
      return { targetId, incarnationId };
    },
    prepareReportJournal({ objectId, meta, facts, status, observer, storageRequestBound }) {
      let acquisitionDecisionDigest: string | null = null;
      let imageResult: DesiredJournalWrite | null = null;
      if (
        facts.acquireStep !== null &&
        meta.metaKind === 'image-prepared' &&
        observer !== null &&
        'settleImageResult' in writers &&
        writers.settleImageResult !== undefined &&
        (status.phase === 'succeeded' || status.phase === 'failed')
      ) {
        const digest =
          status.phase === 'succeeded' && typeof status.result.digest === 'string'
            ? status.result.digest
            : null;
        const prepared = prepareImageResult(
          objectId,
          meta,
          facts.acquireStep,
          digest !== null && /^sha256:[0-9a-f]{64}$/.test(digest)
            ? { kind: 'success', imageDigest: digest }
            : { kind: 'failure', failureCode: 'effect_failed' },
          observer
        );
        acquisitionDecisionDigest = prepared.digest;
        imageResult = prepared.write;
      }
      let retirementResult: DesiredJournalWrite | null = null;
      let retirementRefusedReason: string | null = null;
      if (
        storageRequestBound !== null &&
        facts.obligations.some((o) => o.kind === 'retirement-inspection' && o.open)
      ) {
        const prepared = prepareRetirementResult(db, objectId, storageRequestBound, observer);
        retirementResult = prepared.write;
        retirementRefusedReason = prepared.refusedReason;
      }
      return { acquisitionDecisionDigest, imageResult, retirementResult, retirementRefusedReason };
    },
    prepareIdleDeleteReceipt({ deleteRequestId, receiptResult, observer }) {
      const occurrence = readJournalOrCoreRefusal(() =>
        readCoreIdleDeleteOccurrenceForSync(db, deleteRequestId)
      );
      if (!occurrence) return { kind: 'none' };
      if (!observer) {
        return {
          kind: 'refused',
          reason: 'Core idle Delete receipt requires an authenticated observer.',
        };
      }
      const parsedReceipt = CoreIdleDeleteReceiptSchema.safeParse({
        result: receiptResult,
        observer: {
          targetId: observer.targetId,
          identityId: observer.identityId,
          deploymentId: observer.deploymentId,
          physicalEpoch: observer.physicalEpoch,
          connectionGeneration: observer.connectionGeneration,
        },
      });
      if (!parsedReceipt.success) {
        return { kind: 'refused', reason: 'Core idle Delete receipt failed schema validation.' };
      }
      const receipt = parsedReceipt.data;
      if (!isIdleDeleteReceiptFor(occurrence.original, receipt)) {
        return {
          kind: 'refused',
          reason: 'Core idle Delete result does not match its admitted occurrence.',
        };
      }
      const previous = readCoreIdleDeleteReceipt(db, occurrence.original);
      if (previous) {
        try {
          assertCompatibleJournalReplay(previous, receipt);
        } catch (error) {
          if (error instanceof CoreJournalRefusal)
            return { kind: 'refused', reason: error.message };
          throw error;
        }
        return { kind: 'replayed' };
      }
      const { requestId: _requestId, ...outcome } = receipt.result;
      const intent = readRetainedExecutionJournalIntent(db, occurrence.original.ref);
      return {
        kind: 'write',
        write: {
          kind: 'settle-idle-delete',
          intent: { ...intent, control: { ...intent.control, outputRefs: [] } },
          state: 'failureCode' in outcome ? 'failed' : 'completed',
          fingerprint: commandInputHash(outcome),
          receipt,
        },
      };
    },
    writeJournal(write) {
      if (write.kind === 'settle-step' && write.writer === 'journal') {
        settleExecutionJournalStep(db, write.settlement);
        return;
      }
      if (!('writeAllocationStep' in writers)) {
        throw factRefusal('Attempt failure close only permits Core journal settlement.');
      }
      switch (write.kind) {
        case 'settle-step':
          writers.settleInspectionResult(db, write.settlement);
          return;
        case 'write-allocation-intent':
          writers.writeAllocationStep(db, write.intent, executionJournalProcessWitness());
          return;
        case 'settle-image-result':
          if (writers.settleImageResult === undefined) {
            throw factRefusal('No Core image result writer is bound for this transaction.');
          }
          writers.settleImageResult(db, write.input);
          return;
        case 'settle-retirement-inspection':
          commitRetirementInspectionSettlementInDb(db, write.original, write.receipt, writers);
          return;
        case 'settle-idle-delete':
          writers.settleIdleDelete(
            db,
            write.intent,
            write.state,
            write.fingerprint,
            executionJournalProcessWitness(),
            write.receipt
          );
          return;
      }
    },
  };
}

const RetainedIdleDeleteExactStopResultSchema = SandboxPhysicalStopResultSchema.options[1].extend({
  proofKind: z.literal('exact'),
});

/**
 * S6 / R2: Evaluates retained `exact_stop` evidence on a `host_desired_objects` row against a late
 * `sandbox.delete` (or `bridge.close`) obligation inside its admission transaction.
 * Returns a validated `CoreIdleDeleteReceipt` when covered (allowing immediate in-tx settlement with
 * zero Host contact and zero `want` regression), or `null` when not covered.
 */
export function evaluateRetainedExactStopForIdleDelete(
  existing: StoredNanoHostDesiredObject,
  input: {
    readonly deleteRequestId: string;
    readonly sandboxId: string;
    readonly originPhysicalEpoch: string;
    readonly observer: Omit<HostDesiredSyncObserver, 'receiptStoreId'>;
  }
): CoreIdleDeleteReceipt | null {
  if (
    !doesRetainedExactStopCoverSandboxRequest(existing, {
      incarnationId: input.sandboxId,
      sandboxId: input.sandboxId,
      originPhysicalEpoch: input.originPhysicalEpoch,
      observingPhysicalEpoch: input.observer.physicalEpoch,
    })
  ) {
    return null;
  }
  const status = existing.lastStatus;
  const proofFromStatus =
    status &&
    status.kind === 'sandbox' &&
    status.phase === 'absent' &&
    status.proof.kind === 'exact_stop'
      ? status.proof
      : null;
  const rawRetained = existing.settlementMeta?.retainedExactStopProof;
  const proofFromMeta =
    !proofFromStatus &&
    rawRetained !== null &&
    typeof rawRetained === 'object' &&
    !Array.isArray(rawRetained) &&
    (rawRetained as { readonly kind?: unknown }).kind === 'exact_stop'
      ? (rawRetained as {
          readonly kind: 'exact_stop';
          readonly sandboxId: string;
          readonly incarnationId: string;
          readonly originPhysicalEpoch: string;
          readonly observingPhysicalEpoch: string;
          readonly writerObservation?: Record<string, unknown>;
        })
      : null;
  const proof = proofFromStatus !== null ? proofFromStatus : proofFromMeta;
  if (!proof) return null;
  const writerObservation = proof.writerObservation;
  const hasWriterObservation =
    writerObservation !== undefined && Object.keys(writerObservation).length > 0;
  const parsedResult = RetainedIdleDeleteExactStopResultSchema.safeParse({
    requestId: input.deleteRequestId,
    state: 'deleted',
    proofKind: 'exact',
    sandboxId: proof.sandboxId,
    incarnationId: proof.incarnationId,
    originPhysicalEpoch: proof.originPhysicalEpoch,
    observingPhysicalEpoch: proof.observingPhysicalEpoch,
    ...(hasWriterObservation ? { writerObservation } : {}),
  });
  if (!parsedResult.success) return null;
  const parsedReceipt = CoreIdleDeleteReceiptSchema.safeParse({
    result: parsedResult.data,
    observer: {
      targetId: input.observer.targetId,
      identityId: input.observer.identityId,
      deploymentId: input.observer.deploymentId,
      physicalEpoch: input.observer.physicalEpoch,
      connectionGeneration: input.observer.connectionGeneration,
    },
  });
  return parsedReceipt.success ? parsedReceipt.data : null;
}
