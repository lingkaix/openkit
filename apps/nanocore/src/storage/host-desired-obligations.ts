import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, isEntityId, SandboxPhysicalStopResultSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { HostSandboxObjectSpecSchema } from '@openkit/worker-protocol';
import { and, eq, sql } from 'drizzle-orm';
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
import type {
  CoreWriteOriginalKey,
  CoreWriteReadbackEvidence,
  DesiredStepTransition,
} from './core-write-ports.js';
import {
  doesRetainedExactStopCoverSandboxRequest,
  NanoHostDesiredObjectsRefusal,
  type StoredNanoHostDesiredObject,
} from './nanohost-desired-objects-codecs.js';
import {
  applyNanoHostDesiredObjectsMutation,
  type HostDesiredSyncObligationHooks,
  type HostDesiredSyncObserver,
  readNanoHostDesiredObject,
} from './nanohost-desired-objects-native.js';
import { controlExecutionSteps, controlExecutions } from './schema/execution-journal.js';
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

function hasControlExecutionStep(db: CoreDb, executionId: string, stepId: string): boolean {
  return (
    drizzle(db.sqlite)
      .select({ stepId: controlExecutionSteps.stepId })
      .from(controlExecutionSteps)
      .where(
        and(
          eq(controlExecutionSteps.executionId, executionId),
          eq(controlExecutionSteps.stepId, stepId)
        )
      )
      .get() !== undefined
  );
}

/** B-4: Explicit result of resolving `settlementMeta.originalExecutionRef` from Core fact tables. */
type ResolvedCoreExecutionStepBinding =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'bound';
      readonly executionId: string;
      readonly stepId: string;
      readonly owner: { readonly kind: 'server' };
      readonly definitionVersion: string;
      readonly operation: string;
      readonly requestId: string;
      readonly targetId: string;
      readonly rootPhase: string;
      readonly stepState: string;
      readonly rootRevision: number;
      readonly outputRefs: readonly string[];
    }
  | { readonly kind: 'invalid'; readonly reason: string };

const ImageOperationSchema = z.enum(['image.acquire', 'image.build']);

function validatePreparedImageIdentityFromMeta(meta: Record<string, unknown> | null):
  | {
      readonly ok: true;
      readonly identity: {
        readonly operation: 'image.acquire' | 'image.build';
        readonly authoredArtifactId: string;
        readonly authoredArtifactVersion: 1;
        readonly authoredContentDigest: string;
        readonly inputDigest: string;
      };
    }
  | { readonly ok: false; readonly reason: string } {
  if (!meta) {
    return { ok: false, reason: 'Prepared image metadata is missing.' };
  }
  const op = ImageOperationSchema.safeParse(meta.operation);
  if (!op.success) {
    return {
      ok: false,
      reason: 'Prepared image metadata operation must be image.acquire or image.build.',
    };
  }
  const parsed = WorkerImageSettlementIdentitySchema.safeParse({
    authoredArtifactId: meta.authoredArtifactId,
    authoredArtifactVersion: meta.authoredArtifactVersion,
    authoredContentDigest: meta.authoredContentDigest,
    inputDigest: meta.inputDigest,
  });
  if (!parsed.success) {
    return {
      ok: false,
      reason: `Prepared image metadata failed WorkerImageSettlementIdentitySchema validation: ${parsed.error.issues[0]?.message ?? 'invalid identity'}`,
    };
  }
  return {
    ok: true,
    identity: {
      operation: op.data,
      ...parsed.data,
    },
  };
}

/**
 * B-F7 / B-F9: Locates the durable Core `image.acquire` execution step for `requestId` directly
 * from `control_executions` + `control_execution_steps` (independent of any mirror in
 * `host_desired_objects.settlement_meta_json`).
 */
function findDurableImageAcquireStepRef(
  db: CoreDb,
  requestId: string
):
  | { readonly kind: 'none' }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'corrupt'; readonly reason: string }
  | { readonly kind: 'found'; readonly executionId: string; readonly stepId: string } {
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
    return {
      kind: 'corrupt',
      reason: `Open Core image acquisition root (${orphanOpenRoot.id}) is missing its execution step.`,
    };
  }
  const rows = drizzle(db.sqlite)
    .select({
      executionId: controlExecutionSteps.executionId,
      stepId: controlExecutionSteps.stepId,
      invocationJson: controlExecutionSteps.invocationJson,
    })
    .from(controlExecutionSteps)
    .innerJoin(controlExecutions, eq(controlExecutions.id, controlExecutionSteps.executionId))
    .where(eq(controlExecutions.definitionVersion, CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION))
    .all();
  const matches: Array<{ readonly executionId: string; readonly stepId: string }> = [];
  for (const row of rows) {
    let invocation: {
      readonly carriage?: { readonly operation?: unknown; readonly requestId?: unknown };
    };
    try {
      invocation = JSON.parse(row.invocationJson) as {
        readonly carriage?: { readonly operation?: unknown; readonly requestId?: unknown };
      };
    } catch {
      return {
        kind: 'corrupt',
        reason: `Core image acquisition step (${row.executionId}/${row.stepId}) has corrupt invocation_json.`,
      };
    }
    if (
      invocation.carriage?.operation === 'image.acquire' &&
      invocation.carriage?.requestId === requestId
    ) {
      matches.push({ executionId: row.executionId, stepId: row.stepId });
    }
  }
  if (matches.length === 0) return { kind: 'none' };
  if (matches.length > 1) return { kind: 'ambiguous' };
  const match = matches[0]!;
  return { kind: 'found', executionId: match.executionId, stepId: match.stepId };
}

function resolveDurableImageAcquireBinding(
  db: CoreDb,
  input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly meta: Record<string, unknown> | null;
  }
): ReturnType<typeof resolveCoreExecutionStepBinding> {
  const rawRef = input.meta?.originalExecutionRef;
  if (rawRef !== undefined && rawRef !== null) {
    return resolveCoreExecutionStepBinding(db, {
      kind: 'image.acquire',
      targetId: input.targetId,
      objectId: input.objectId,
      meta: input.meta,
      requireOpen: false,
      expectedImageReference: null,
      expectedAuthoritativeReady: null,
    });
  }
  const durable = findDurableImageAcquireStepRef(db, input.objectId);
  if (durable.kind === 'none') return { kind: 'none' };
  if (durable.kind === 'corrupt') {
    return { kind: 'invalid', reason: durable.reason };
  }
  if (durable.kind === 'ambiguous') {
    return {
      kind: 'invalid',
      reason: `Multiple Core image.acquire execution steps exist for requestId ${input.objectId}.`,
    };
  }
  return resolveCoreExecutionStepBinding(db, {
    kind: 'image.acquire',
    targetId: input.targetId,
    objectId: input.objectId,
    meta: {
      ...(input.meta !== null ? input.meta : {}),
      originalExecutionRef: {
        executionId: durable.executionId,
        stepId: durable.stepId,
      },
    },
    requireOpen: false,
    expectedImageReference: null,
    expectedAuthoritativeReady: null,
  });
}

/**
 * B-R5 / B-4 / B-5: Unconditional fact resolver against `control_executions`, `control_execution_steps`,
 * and `scheduler_execution_attempts` for admit, withdraw, and reload — never gated on caller reference or kind.
 */
function resolveCoreExecutionStepBinding(
  db: CoreDb,
  input: Parameters<HostDesiredSyncObligationHooks['resolveExecutionStepBinding']>[0]
): ResolvedCoreExecutionStepBinding {
  const rawRef = input.meta?.originalExecutionRef;
  let executionId: string;
  let stepId: string;
  if (rawRef === undefined || rawRef === null) {
    if (input.kind === 'sandbox.allocate') {
      const allocExecId = `sandbox-allocation:${input.expectedCreateRequestId}`;
      if (!hasControlExecution(db, allocExecId)) {
        return { kind: 'none' };
      }
      const stepRow = drizzle(db.sqlite).get<{ step_id: string }>(
        sql`SELECT step_id FROM control_execution_steps WHERE execution_id = ${allocExecId} LIMIT 1`
      );
      if (!stepRow) {
        return {
          kind: 'invalid',
          reason: `Open Core sandbox allocation root (${allocExecId}) is missing its execution step.`,
        };
      }
      executionId = allocExecId;
      stepId = stepRow.step_id;
    } else {
      const durable = findDurableImageAcquireStepRef(db, input.objectId);
      if (durable.kind === 'corrupt') {
        return { kind: 'invalid', reason: durable.reason };
      }
      if (durable.kind !== 'none') {
        return {
          kind: 'invalid',
          reason: `Core image.acquire execution step exists for requestId ${input.objectId}; admission cannot omit originalExecutionRef or re-admit as ${input.kind}.`,
        };
      }
      return { kind: 'none' };
    }
  } else {
    if (input.kind === 'image.build') {
      return {
        kind: 'invalid',
        reason:
          'Image build has no Core execution step definition and cannot bind originalExecutionRef.',
      };
    }
    if (typeof rawRef !== 'object' || Array.isArray(rawRef)) {
      return { kind: 'invalid', reason: 'originalExecutionRef must be a plain object.' };
    }
    const refRecord = rawRef as Record<string, unknown>;
    const refKeys = Object.keys(refRecord).filter((k) => refRecord[k] !== undefined);
    if (
      refKeys.length !== 2 ||
      typeof refRecord.executionId !== 'string' ||
      refRecord.executionId.length === 0 ||
      typeof refRecord.stepId !== 'string' ||
      refRecord.stepId.length === 0
    ) {
      return {
        kind: 'invalid',
        reason: 'originalExecutionRef must contain exact non-empty executionId and stepId strings.',
      };
    }
    executionId = refRecord.executionId;
    stepId = refRecord.stepId;
  }
  if (!hasControlExecution(db, executionId)) {
    return {
      kind: 'invalid',
      reason: `Referenced Core execution root (${executionId}) does not exist.`,
    };
  }
  if (!hasControlExecutionStep(db, executionId, stepId)) {
    return {
      kind: 'invalid',
      reason: `Referenced Core execution step (${executionId}/${stepId}) does not exist.`,
    };
  }
  const execution = { owner: { kind: 'server' as const }, executionId };
  let root: ReturnType<typeof readExecutionJournalRoot>;
  let step: ReturnType<typeof readExecutionJournalInvocation>;
  try {
    root = readExecutionJournalRoot(db, execution);
    step = readExecutionJournalInvocation(db, { execution, stepId });
  } catch (error) {
    return {
      kind: 'invalid',
      reason:
        error instanceof Error
          ? error.message
          : `Core execution step (${executionId}/${stepId}) failed integrity verification.`,
    };
  }
  if (input.kind === 'image.acquire') {
    if (root.definitionVersion !== CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION) {
      return {
        kind: 'invalid',
        reason: `Core execution root (${executionId}) definition ${root.definitionVersion} is not ${CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION}.`,
      };
    }
    if (step.carriage.operation !== 'image.acquire') {
      return {
        kind: 'invalid',
        reason: `Core execution step (${executionId}/${stepId}) operation ${step.carriage.operation} is not image.acquire.`,
      };
    }
    if (step.carriage.requestId !== input.objectId) {
      return {
        kind: 'invalid',
        reason: `Core execution step requestId (${step.carriage.requestId}) does not match object ${input.objectId}.`,
      };
    }
    const stepTargetId = step.control.target?.targetId;
    if (!stepTargetId || stepTargetId !== input.targetId) {
      return {
        kind: 'invalid',
        reason: `Core execution step target (${stepTargetId ?? 'missing'}) does not match target ${input.targetId}.`,
      };
    }
    if (input.expectedImageReference !== null) {
      if (step.carriage.imageReference !== input.expectedImageReference) {
        return {
          kind: 'invalid',
          reason: `Core execution step imageReference (${step.carriage.imageReference ?? 'missing'}) does not match spec imageReference ${input.expectedImageReference}.`,
        };
      }
      const identityCheck = validatePreparedImageIdentityFromMeta(input.meta);
      if (!identityCheck.ok) {
        return { kind: 'invalid', reason: identityCheck.reason };
      }
      const expectedInputRefs = [
        `artifact/v1:${identityCheck.identity.authoredArtifactId}:${identityCheck.identity.authoredArtifactVersion}:${identityCheck.identity.authoredContentDigest}`,
        `image-input/v1:${identityCheck.identity.inputDigest}`,
      ];
      if (
        step.control.inputRefs.length !== expectedInputRefs.length ||
        step.control.inputRefs[0] !== expectedInputRefs[0] ||
        step.control.inputRefs[1] !== expectedInputRefs[1]
      ) {
        return {
          kind: 'invalid',
          reason: `Core execution step (${executionId}/${stepId}) inputRefs do not match prepared image metadata.`,
        };
      }
    }
    if (input.expectedAuthoritativeReady !== null) {
      const ready = input.expectedAuthoritativeReady;
      const expectedTargetAuthority = `image-acquire-target/v1:${commandInputHash({
        targetId: ready.targetId,
        identityId: ready.identityId,
        deploymentId: ready.deploymentId,
        physicalEpoch: ready.physicalEpoch,
      })}`;
      const expectedTargetBinding = `nanohost-target/v1:${ready.deploymentId}:${ready.targetId}:${ready.connectionGeneration}:${ready.physicalEpoch}`;
      if (
        !step.control.authorityRefs.includes(expectedTargetAuthority) ||
        !step.control.authorityRefs.includes(expectedTargetBinding) ||
        step.carriage.bindingRef !== expectedTargetBinding
      ) {
        return {
          kind: 'invalid',
          reason: `Core execution step (${executionId}/${stepId}) authorityRefs disagree with current authoritative Ready target/epoch/generation (${expectedTargetBinding}).`,
        };
      }
    }
    if (input.requireOpen && (root.phase === 'closed' || step.state !== 'intent')) {
      return {
        kind: 'invalid',
        reason: `Core execution step (${executionId}/${stepId}) is already settled (${root.phase}/${step.state}).`,
      };
    }
    return {
      kind: 'bound',
      executionId,
      stepId,
      owner: { kind: 'server' },
      definitionVersion: root.definitionVersion,
      operation: step.carriage.operation,
      requestId: step.carriage.requestId,
      targetId: stepTargetId,
      rootPhase: root.phase,
      stepState: step.state,
      rootRevision: root.revision,
      outputRefs: step.control.outputRefs,
    };
  }
  // sandbox.allocate
  if (root.definitionVersion !== CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION) {
    return {
      kind: 'invalid',
      reason: `Core execution root (${executionId}) definition ${root.definitionVersion} is not ${CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION}.`,
    };
  }
  if (step.carriage.operation !== NANOHOST_SANDBOX_OBJECT_OPERATIONS[0]) {
    return {
      kind: 'invalid',
      reason: `Core execution step (${executionId}/${stepId}) operation ${step.carriage.operation} is not sandbox allocation.`,
    };
  }
  const stepTargetId = step.control.inputRefs[6];
  const stepIncarnationId = step.control.inputRefs[1];
  if (!stepTargetId || stepTargetId !== input.targetId || stepIncarnationId !== input.objectId) {
    return {
      kind: 'invalid',
      reason: `Core sandbox allocation step (${executionId}/${stepId}) target/incarnation does not match ${input.targetId}/${input.objectId}.`,
    };
  }
  if (
    step.carriage.requestId !== input.expectedCreateRequestId ||
    root.workId !== input.expectedCreateRequestId
  ) {
    return {
      kind: 'invalid',
      reason: `Core sandbox allocation step (${executionId}/${stepId}) createRequestId (${step.carriage.requestId}) does not match ${input.expectedCreateRequestId}.`,
    };
  }
  const stepAttemptId = step.control.inputRefs[0];
  const stepBindingRef = step.control.inputRefs[2];
  if (
    typeof stepAttemptId !== 'string' ||
    stepAttemptId.length === 0 ||
    step.control.authorityRefs[0] !== stepAttemptId
  ) {
    return {
      kind: 'invalid',
      reason: `Core sandbox allocation step (${executionId}/${stepId}) is missing attemptId.`,
    };
  }
  if (
    typeof stepBindingRef !== 'string' ||
    stepBindingRef.length === 0 ||
    step.carriage.bindingRef !== stepBindingRef
  ) {
    return {
      kind: 'invalid',
      reason: `Core sandbox allocation step (${executionId}/${stepId}) bindingRef does not match its recorded inputRef.`,
    };
  }
  let attempt: ReturnType<typeof requireSchedulerExecutionAttempt>;
  try {
    attempt = requireSchedulerExecutionAttempt(db, stepAttemptId);
  } catch {
    return {
      kind: 'invalid',
      reason: `Core sandbox allocation step (${executionId}/${stepId}) references missing scheduler execution attempt ${stepAttemptId}.`,
    };
  }
  if (input.requireOpen && attempt.phase !== 'open') {
    return {
      kind: 'invalid',
      reason: `Core sandbox allocation step (${executionId}/${stepId}) references non-open scheduler execution attempt ${stepAttemptId} (${attempt.phase}).`,
    };
  }
  if (input.requireOpen && (root.phase === 'closed' || step.state !== 'intent')) {
    return {
      kind: 'invalid',
      reason: `Core sandbox allocation step (${executionId}/${stepId}) is already settled (${root.phase}/${step.state}).`,
    };
  }
  return {
    kind: 'bound',
    executionId,
    stepId,
    owner: { kind: 'server' },
    definitionVersion: root.definitionVersion,
    operation: step.carriage.operation,
    requestId: step.carriage.requestId,
    targetId: stepTargetId,
    rootPhase: root.phase,
    stepState: step.state,
    rootRevision: root.revision,
    outputRefs: step.control.outputRefs,
  };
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

/** Creates synchronous in-transaction Core obligation re-read and receipt settlement hooks for `apply-sync`. */
export function createCoreHostObligationHooks(
  db: CoreDb,
  writers: CoreHostJournalWriters
): HostDesiredSyncObligationHooks {
  const hooks: HostDesiredSyncObligationHooks = {
    hasOpenIdleDeleteObligation(deleteRequestId, scope) {
      try {
        const occurrence = readCoreIdleDeleteOccurrenceForSync(db, deleteRequestId);
        if (!occurrence) return false;
        if (!idleDeleteOccurrenceMatchesScope(occurrence, scope)) return false;
        const root = readExecutionJournalRoot(db, occurrence.original.ref.execution);
        return root.phase !== 'closed' && occurrence.original.state === 'intent';
      } catch (error) {
        if (error instanceof CoreJournalRefusal) {
          throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', error.message);
        }
        throw error;
      }
    },
    prepareIdleDeleteSettlement({ deleteRequestId, receiptResult, observer }) {
      let occurrence: ReturnType<typeof readCoreIdleDeleteOccurrenceForSync>;
      try {
        occurrence = readCoreIdleDeleteOccurrenceForSync(db, deleteRequestId);
      } catch (error) {
        if (error instanceof CoreJournalRefusal) {
          throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', error.message);
        }
        throw error;
      }
      if (!occurrence) return null;
      if (!observer) {
        return {
          refused: true,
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
        return {
          refused: true,
          reason: 'Core idle Delete receipt failed schema validation.',
        };
      }
      const receipt = parsedReceipt.data;
      if (!isIdleDeleteReceiptFor(occurrence.original, receipt)) {
        return {
          refused: true,
          reason: 'Core idle Delete result does not match its admitted occurrence.',
        };
      }
      const previous = readCoreIdleDeleteReceipt(db, occurrence.original);
      if (previous) {
        try {
          assertCompatibleJournalReplay(previous, receipt);
        } catch (error) {
          if (error instanceof CoreJournalRefusal) {
            return {
              refused: true,
              reason: error.message,
            };
          }
          throw error;
        }
        return () => true;
      }
      return () => {
        const { requestId: _requestId, ...outcome } = receipt.result;
        const intent = readRetainedExecutionJournalIntent(db, occurrence.original.ref);
        writers.settleIdleDelete(
          db,
          { ...intent, control: { ...intent.control, outputRefs: [] } },
          'failureCode' in outcome ? 'failed' : 'completed',
          commandInputHash(outcome),
          executionJournalProcessWitness(),
          receipt
        );
        return true;
      };
    },
    hasOpenRetirementInspectionObligation(requestId, scope) {
      try {
        const original = readRetirementInspectionIntentForSync(db, requestId);
        if (!original) return false;
        return retirementInspectionMatchesScope(original, scope);
      } catch (error) {
        if (error instanceof CoreJournalRefusal) {
          throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', error.message);
        }
        throw error;
      }
    },
    prepareRetirementInspectionSettlement({ requestId, result, observer }) {
      let original: ReturnType<typeof readRetirementInspectionIntentForSync>;
      try {
        original = readRetirementInspectionIntentForSync(db, requestId);
      } catch (error) {
        if (error instanceof CoreJournalRefusal) {
          throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', error.message);
        }
        throw error;
      }
      if (!original) return null;
      if (!observer) {
        return {
          refused: true,
          reason: 'NanoHost retirement inspection requires an authenticated observer.',
        };
      }
      const parsedReceipt = RetirementInspectionReceiptSchema.safeParse({
        requestId,
        observer,
        result,
      });
      if (!parsedReceipt.success) {
        return {
          refused: true,
          reason: 'NanoHost retirement inspection receipt failed schema validation.',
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
          refused: true,
          reason: 'NanoHost retirement inspection has no current original observer.',
        };
      }
      let prior: ReturnType<typeof readRetirementInspectionReceiptForSync>;
      try {
        prior = readRetirementInspectionReceiptForSync(db, original);
        if (prior) {
          assertCompatibleJournalReplay(prior, receipt);
          return () => true;
        }
      } catch (error) {
        if (error instanceof CoreJournalRefusal) {
          return {
            refused: true,
            reason: error.message,
          };
        }
        throw error;
      }
      if (step.state !== 'intent' || root.phase === 'closed') {
        return {
          refused: true,
          reason: 'NanoHost retirement inspection is no longer open.',
        };
      }
      return () => {
        commitRetirementInspectionSettlementInDb(db, original, receipt, writers);
        return true;
      };
    },
    prepareRetirementInspectionUnknownSettlement({ requestId }) {
      let original: ReturnType<typeof readRetirementInspectionIntentForSync>;
      try {
        original = readRetirementInspectionIntentForSync(db, requestId);
      } catch (error) {
        if (error instanceof CoreJournalRefusal) {
          throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', error.message);
        }
        throw error;
      }
      if (!original) return null;
      const { root, step } = original;
      if (root.phase === 'closed' && step.state === 'unknown') {
        return () => true;
      }
      if (step.state !== 'intent' || root.phase === 'closed') {
        return null;
      }
      return (_decision?: DesiredStepTransition) => {
        const { span } = readRetainedExecutionJournalIntent(db, step.ref);
        const nowNs = BigInt(Date.now()) * 1_000_000n;
        const endNs = maxBigInt(nowNs, span.startTimeUnixNano);
        // S7: A read-only inspection holds zero physical exclusion; close its root atomically via its journal owner.
        writers.settleInspectionResult(db, {
          ref: step.ref,
          expectedExecutionRevision: root.revision,
          state: 'unknown',
          outputRefs: [],
          span: {
            ...span,
            endTimeUnixNano: endNs,
            status: { code: 'ERROR' },
          },
          nextPhase: 'closed',
          terminalCause: 'unknown',
          exclusionRefs: [],
        });
        return true;
      };
    },
    prepareImageResultSettlement({ objectId, meta, outcome, observer }) {
      if (!writers.settleImageResult || !observer) return null;
      const validated = validatePreparedImageIdentityFromMeta(meta);
      if (!validated.ok || validated.identity.operation !== 'image.acquire') return null;
      const binding = resolveDurableImageAcquireBinding(db, {
        targetId: observer.targetId,
        objectId,
        meta,
      });
      if (binding.kind !== 'bound') return null;
      const imageResultInput: ControlCoreImageResult = {
        kind: 'image-result',
        ref: {
          execution: { owner: { kind: 'server' }, executionId: binding.executionId },
          stepId: binding.stepId,
        },
        settlement: {
          authoredArtifactId: validated.identity.authoredArtifactId,
          authoredArtifactVersion: 1,
          authoredContentDigest: validated.identity.authoredContentDigest,
          inputDigest: validated.identity.inputDigest,
          requestId: objectId,
          operation: validated.identity.operation,
          outcome,
        },
        target: {
          targetId: observer.targetId,
          identityId: observer.identityId,
          deploymentId: observer.deploymentId,
          connectionGeneration: observer.connectionGeneration,
          physicalEpoch: observer.physicalEpoch,
        },
      };
      const acquisitionDecisionDigest = commandInputHash(imageResultInput.settlement);
      return {
        acquisitionDecisionDigest,
        commit: () => {
          writers.settleImageResult!(db, imageResultInput);
          return true;
        },
      };
    },
    hasSchedulerExecutionAttempt(attemptId) {
      try {
        requireSchedulerExecutionAttempt(db, attemptId);
        return true;
      } catch {
        return false;
      }
    },
    admitSandboxAllocation({ targetId, spec, observedAt }) {
      let attempt: ReturnType<typeof requireSchedulerExecutionAttempt>;
      try {
        attempt = requireSchedulerExecutionAttempt(db, spec.attemptId);
      } catch {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Sandbox allocation attempt ${spec.attemptId} is unavailable.`
        );
      }
      const workspace = writers.readWorkspaceLifecycle(db.sqlite, attempt.workspaceId);
      if (
        attempt.phase !== 'open' ||
        attempt.backendId !== 'nanohost' ||
        attempt.terminalCause !== null ||
        attempt.deadline !== null ||
        attempt.bindingRef !== spec.sandboxBindingRef ||
        attempt.inputRef !== spec.packageSnapshotId ||
        workspace?.state !== 'active'
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Sandbox allocation authority for attempt ${spec.attemptId} is no longer open.`
        );
      }
      const executionId = `sandbox-allocation:${spec.createRequestId}`;
      const stepId = `admit:${spec.incarnationId}`;
      const fingerprint = commandInputHash({
        definition: CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
        targetId,
        spec,
      });
      if (hasControlExecution(db, executionId)) {
        if (!hasControlExecutionStep(db, executionId, stepId)) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Core Sandbox allocation root ${executionId} is missing its execution step (${stepId}).`
          );
        }
        const root = readExecutionJournalRoot(db, {
          owner: { kind: 'server' },
          executionId,
        });
        const retained = readExecutionJournalInvocation(db, {
          execution: { owner: { kind: 'server' }, executionId },
          stepId,
        });
        if (
          root.definitionVersion !== CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION ||
          retained.control.definitionVersion !== CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION ||
          retained.control.fingerprint !== fingerprint ||
          retained.carriage.operation !== NANOHOST_SANDBOX_OBJECT_OPERATIONS[0] ||
          retained.carriage.requestId !== spec.createRequestId ||
          retained.carriage.bindingRef !== spec.sandboxBindingRef
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_spec_conflict',
            `Sandbox allocation decision ${executionId} conflicts with its original intent.`
          );
        }
        if (root.phase === 'closed' || retained.state !== 'intent') {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Sandbox allocation decision ${executionId} is already settled (${root.phase}/${retained.state}) and cannot be re-admitted.`
          );
        }
        return { executionId, stepId };
      }
      const intent = localCoreJournalIntent({
        definitionVersion: CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
        executionId,
        stepId,
        workId: spec.createRequestId,
        fingerprint,
        kind: 'materialize',
        actorId: 'system:nanohost-sandbox-allocation',
        inputRefs: [
          spec.attemptId,
          spec.incarnationId,
          spec.sandboxBindingRef,
          spec.originPhysicalEpoch,
          spec.storage.storageRef,
          String(spec.storage.attachmentGeneration),
          targetId,
        ],
        authorityRefs: [spec.attemptId, spec.sandboxBindingRef, spec.originPhysicalEpoch],
        carriage: {
          operation: NANOHOST_SANDBOX_OBJECT_OPERATIONS[0],
          requestId: spec.createRequestId,
          sequence: null,
          bindingRef: spec.sandboxBindingRef,
        },
        timestamp: observedAt,
      });
      writers.writeAllocationStep(db, intent, executionJournalProcessWitness());
      return { executionId, stepId };
    },
    withdrawCoreSandboxAllocation({ targetId, createRequestId, observedAt }) {
      return withdrawCoreOnlySandboxAllocationInDb(
        db,
        { targetId, createRequestId, observedAt },
        hooks
      );
    },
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
    validatePreparedImageIdentity(meta) {
      return validatePreparedImageIdentityFromMeta(meta);
    },
    resolveExecutionStepBinding(input) {
      return resolveCoreExecutionStepBinding(db, input);
    },
    isBoundCoreExecutionStepTerminal(input) {
      const desiredRef =
        input.desiredMeta !== null &&
        input.desiredMeta.originalExecutionRef !== undefined &&
        input.desiredMeta.originalExecutionRef !== null
          ? input.desiredMeta.originalExecutionRef
          : null;
      const projRef =
        input.meta !== null &&
        input.meta.originalExecutionRef !== undefined &&
        input.meta.originalExecutionRef !== null
          ? input.meta.originalExecutionRef
          : null;
      if (
        input.desiredMeta !== null &&
        ((desiredRef !== null) !== (projRef !== null) ||
          (desiredRef !== null && canonicalJsonText(desiredRef) !== canonicalJsonText(projRef)))
      ) {
        return false;
      }
      const projDigest =
        input.meta !== null && typeof input.meta.acquisitionDecisionDigest === 'string'
          ? input.meta.acquisitionDecisionDigest
          : null;
      if (
        input.pendingAcquisitionDecisionDigest !== null &&
        input.pendingAcquisitionDecisionDigest !== projDigest
      ) {
        return false;
      }
      const binding =
        input.kind === 'image.build'
          ? resolveCoreExecutionStepBinding(db, {
              kind: 'image.build',
              targetId: input.targetId,
              objectId: input.objectId,
              meta: input.meta,
              requireOpen: false,
            })
          : resolveCoreExecutionStepBinding(db, {
              kind: 'image.acquire',
              targetId: input.targetId,
              objectId: input.objectId,
              meta: input.meta,
              requireOpen: false,
              expectedImageReference: null,
              expectedAuthoritativeReady: null,
            });
      if (binding.kind === 'none') {
        if (
          projDigest !== null ||
          input.pendingAcquisitionDecisionDigest !== null ||
          desiredRef !== null
        ) {
          return false;
        }
        if (input.kind === 'image.acquire') {
          const committedStep = drizzle(db.sqlite).get(sql`
            SELECT 1
            FROM control_execution_steps
            WHERE json_extract(invocation_json, '$.carriage.operation') = 'image.acquire'
              AND json_extract(invocation_json, '$.carriage.requestId') = ${input.objectId}
            LIMIT 1
          `);
          if (committedStep !== undefined) {
            return false;
          }
        }
        return true;
      }
      if (binding.kind === 'invalid') return false;
      const expectedStepState = input.expectedOutcome === 'success' ? 'completed' : 'failed';
      const expectedPhaseOk =
        input.expectedOutcome === 'failure'
          ? binding.rootPhase === 'closed' || binding.rootPhase === 'closing'
          : binding.rootPhase === 'closed';
      const decisionDigest = input.meta?.acquisitionDecisionDigest;
      return (
        expectedPhaseOk &&
        binding.stepState === expectedStepState &&
        typeof decisionDigest === 'string' &&
        decisionDigest.length > 0 &&
        binding.outputRefs.length === 1 &&
        binding.outputRefs[0] === decisionDigest
      );
    },
    applyStepTransition(input) {
      const { transition, objectId, targetId, spec, meta, observer } = input;
      const terminalState = transition.outcome.state;
      const noSettle = (refusedReason: string | null = null) => ({
        settled: false,
        acquisitionDecisionDigest: null,
        refusedReason,
      });
      const okSettle = (acquisitionDecisionDigest: string | null = null) => ({
        settled: true,
        acquisitionDecisionDigest,
        refusedReason: null,
      });
      if (transition.obligationKind === 'idle-delete') {
        const deleteRequestId =
          typeof spec.deleteRequestId === 'string' ? spec.deleteRequestId : null;
        if (!deleteRequestId) return noSettle();
        const scope = {
          targetId,
          incarnationId: objectId,
          sandboxBindingRef:
            typeof spec.sandboxBindingRef === 'string' ? spec.sandboxBindingRef : null,
          attemptId: typeof spec.attemptId === 'string' ? spec.attemptId : null,
        };
        if (terminalState === 'cancelled' || terminalState === 'unknown') {
          const occurrence = readCoreIdleDeleteOccurrenceForSync(db, deleteRequestId);
          if (!occurrence || !idleDeleteOccurrenceMatchesScope(occurrence, scope)) {
            return noSettle();
          }
          const root = readExecutionJournalRoot(db, occurrence.original.ref.execution);
          if (root.phase === 'closed' || occurrence.original.state !== 'intent') {
            return occurrence.original.state === terminalState ? okSettle() : noSettle();
          }
          const retained = readRetainedExecutionJournalIntent(db, occurrence.original.ref);
          const nowNs = BigInt(Date.now()) * 1_000_000n;
          const endedAt = maxBigInt(nowNs, retained.span.startTimeUnixNano);
          settleExecutionJournalStep(db, {
            ref: occurrence.original.ref,
            expectedExecutionRevision: root.revision,
            state: terminalState,
            outputRefs: [],
            span: {
              ...retained.span,
              endTimeUnixNano: endedAt,
              status: { code: terminalState === 'cancelled' ? 'UNSET' : 'ERROR' },
            },
            nextPhase: 'closed',
            terminalCause: terminalState === 'cancelled' ? 'cancelled' : 'unknown',
            exclusionRefs: [],
          });
          return okSettle();
        }
        return noSettle();
      }
      if (transition.obligationKind === 'retirement-inspection') {
        const scope = {
          targetId,
          storageRef: typeof spec.storageRef === 'string' ? spec.storageRef : null,
          attachmentGeneration:
            typeof spec.attachmentGeneration === 'number' ? spec.attachmentGeneration : null,
        };
        if (terminalState === 'cancelled') {
          const original = readRetirementInspectionIntentForSync(db, objectId);
          if (!original || !retirementInspectionMatchesScope(original, scope)) {
            return noSettle();
          }
          if (original.root.phase === 'closed' || original.step.state !== 'intent') {
            return original.step.state === 'cancelled' ? okSettle() : noSettle();
          }
          const retained = readRetainedExecutionJournalIntent(db, original.step.ref);
          const nowNs = BigInt(Date.now()) * 1_000_000n;
          const endedAt = maxBigInt(nowNs, retained.span.startTimeUnixNano);
          writers.settleInspectionResult(db, {
            ref: original.step.ref,
            expectedExecutionRevision: original.root.revision,
            state: 'cancelled',
            outputRefs: [],
            span: {
              ...retained.span,
              endTimeUnixNano: endedAt,
              status: { code: 'UNSET' },
            },
            nextPhase: 'closed',
            terminalCause: 'cancelled',
            exclusionRefs: [],
          });
          return okSettle();
        }
        if (terminalState === 'unknown') {
          const commit = hooks.prepareRetirementInspectionUnknownSettlement({
            requestId: objectId,
          });
          return commit && commit() ? okSettle() : noSettle();
        }
        if (terminalState === 'succeeded' && input.sanitizedStorageResult !== null) {
          const prepared = hooks.prepareRetirementInspectionSettlement({
            requestId: objectId,
            result: input.sanitizedStorageResult,
            observer,
          });
          if (prepared && typeof prepared === 'object' && 'refused' in prepared) {
            return noSettle(prepared.reason);
          }
          return prepared && prepared() ? okSettle() : noSettle();
        }
        if (terminalState === 'failed') {
          const prepared = hooks.prepareRetirementInspectionSettlement({
            requestId: objectId,
            result: { failureCode: 'effect_failed' },
            observer,
          });
          if (prepared && typeof prepared === 'object' && 'refused' in prepared) {
            return noSettle(prepared.reason);
          }
          return prepared && prepared() ? okSettle() : noSettle();
        }
        return noSettle();
      }
      if (transition.obligationKind === 'image-acquire') {
        const binding = resolveDurableImageAcquireBinding(db, {
          targetId,
          objectId,
          meta,
        });
        if (binding.kind !== 'bound') return noSettle();
        if (terminalState === 'cancelled' || terminalState === 'unknown') {
          if (binding.rootPhase === 'closed' || binding.stepState !== 'intent') {
            return binding.stepState === terminalState ? okSettle() : noSettle();
          }
          const stepRef: ExecutionStepRef = {
            execution: { owner: { kind: 'server' }, executionId: binding.executionId },
            stepId: binding.stepId,
          };
          const retained = readRetainedExecutionJournalIntent(db, stepRef);
          const nowNs = BigInt(Date.now()) * 1_000_000n;
          const endedAt = maxBigInt(nowNs, retained.span.startTimeUnixNano);
          settleExecutionJournalStep(db, {
            ref: stepRef,
            expectedExecutionRevision: binding.rootRevision,
            state: terminalState,
            outputRefs: [],
            span: {
              ...retained.span,
              endTimeUnixNano: endedAt,
              status: { code: terminalState === 'cancelled' ? 'UNSET' : 'ERROR' },
            },
            nextPhase: 'closed',
            terminalCause: terminalState === 'cancelled' ? 'cancelled' : 'unknown',
            exclusionRefs: [],
          });
          return okSettle();
        }
        if (terminalState === 'succeeded' || terminalState === 'failed') {
          if (!meta || !writers.settleImageResult || !observer) return noSettle();
          const outcome =
            terminalState === 'succeeded' &&
            'imageDigest' in transition.outcome &&
            transition.outcome.imageDigest !== null
              ? ({ kind: 'success', imageDigest: transition.outcome.imageDigest } as const)
              : ({ kind: 'failure', failureCode: 'effect_failed' } as const);
          const prepared = hooks.prepareImageResultSettlement({
            objectId,
            meta,
            outcome,
            observer,
          });
          if (!prepared) return noSettle();
          const committed = prepared.commit();
          return committed ? okSettle(prepared.acquisitionDecisionDigest) : noSettle();
        }
        return noSettle();
      }
      return noSettle();
    },
    applyAllocationTransition({ targetId, incarnationId, transition }) {
      if (transition.nextState === 'settled-ready') {
        return false;
      }
      const record = readCoreSandboxAllocationByCreateKey(db, transition.createRequestId, targetId);
      if (!record || record.rootPhase === 'closed' || record.stepState !== 'intent') {
        return false;
      }
      if (record.incarnationId !== incarnationId || record.targetId !== targetId) {
        return false;
      }
      const stepState: 'cancelled' | 'failed' =
        transition.nextState === 'closed-cancelled' ? 'cancelled' : 'failed';
      const root = readExecutionJournalRoot(db, {
        owner: { kind: 'server' },
        executionId: record.executionId,
      });
      const stepRef: ExecutionStepRef = {
        execution: { owner: { kind: 'server' }, executionId: record.executionId },
        stepId: record.stepId,
      };
      const retained = readRetainedExecutionJournalIntent(db, stepRef);
      const nowNs = BigInt(Date.now()) * 1_000_000n;
      const endedAt = maxBigInt(nowNs, retained.span.startTimeUnixNano);
      settleExecutionJournalStep(db, {
        ref: stepRef,
        expectedExecutionRevision: root.revision,
        state: stepState,
        outputRefs: [],
        span: {
          ...retained.span,
          endTimeUnixNano: endedAt,
          status: { code: stepState === 'cancelled' ? 'UNSET' : 'ERROR' },
        },
        nextPhase: 'closed',
        terminalCause: stepState === 'cancelled' ? 'cancelled' : 'aborted',
        exclusionRefs: [],
      });
      return true;
    },
    hasOpenImageAcquireObligation(meta, expectedObjectId, expectedTargetId) {
      const binding = resolveDurableImageAcquireBinding(db, {
        targetId: expectedTargetId,
        objectId: expectedObjectId,
        meta,
      });
      if (binding.kind === 'invalid') {
        throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', binding.reason);
      }
      return (
        binding.kind === 'bound' && binding.rootPhase !== 'closed' && binding.stepState === 'intent'
      );
    },
    isCancelledImageAcquireStep(meta, expectedObjectId, expectedTargetId) {
      const binding = resolveDurableImageAcquireBinding(db, {
        targetId: expectedTargetId,
        objectId: expectedObjectId,
        meta,
      });
      return binding.kind === 'bound' && binding.stepState === 'cancelled';
    },
    hasOpenCoreSandboxAllocation(createRequestId, occurrence) {
      const record = readCoreSandboxAllocationByCreateKey(
        db,
        createRequestId,
        occurrence?.targetId
      );
      if (!record || record.rootPhase === 'closed' || record.stepState !== 'intent') {
        return false;
      }
      if (occurrence && record.incarnationId !== occurrence.incarnationId) {
        return false;
      }
      return true;
    },
  };
  return hooks;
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

/** Durable Core-side record of an admitted Sandbox allocation keyed by `createRequestId` (S10 / R1). */
export interface CoreSandboxAllocationRecord {
  readonly executionId: string;
  readonly stepId: string;
  readonly createRequestId: string;
  readonly targetId: string;
  readonly incarnationId: string;
  readonly attemptId: string;
  readonly sandboxBindingRef: string;
  readonly originPhysicalEpoch: string;
  readonly spec: z.output<typeof HostSandboxObjectSpecSchema>;
  readonly specDigest: string;
  readonly desired: StoredNanoHostDesiredObject | null;
  readonly stepState: string;
  readonly rootPhase: string;
}

/**
 * S10 / R1: Reads durable Core authority for a Sandbox allocation by `createRequestId` so callers
 * recover lost allocation ACKs from durable Core state rather than a caller-local boolean flag.
 */
export function readCoreSandboxAllocationByCreateKey(
  db: CoreDb,
  createRequestId: string,
  expectedTargetId?: string
): CoreSandboxAllocationRecord | null {
  const executionId = `sandbox-allocation:${createRequestId}`;
  if (!hasControlExecution(db, executionId)) return null;
  const root = readExecutionJournalRoot(db, { owner: { kind: 'server' }, executionId });
  if (root.definitionVersion !== CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION) return null;
  const stepRow = drizzle(db.sqlite).get<{ step_id: string }>(
    sql`SELECT step_id FROM control_execution_steps WHERE execution_id = ${executionId} LIMIT 1`
  );
  if (!stepRow) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Open Core Sandbox allocation root ${executionId} is missing its execution step.`
    );
  }
  const step = readExecutionJournalInvocation(db, {
    execution: { owner: { kind: 'server' }, executionId },
    stepId: stepRow.step_id,
  });
  const attemptId = step.control.inputRefs[0];
  const incarnationId = step.control.inputRefs[1];
  const sandboxBindingRef = step.control.inputRefs[2];
  const originPhysicalEpoch = step.control.inputRefs[3];
  const storedTargetId = step.control.inputRefs[6];
  if (
    !incarnationId ||
    !attemptId ||
    !sandboxBindingRef ||
    !originPhysicalEpoch ||
    typeof storedTargetId !== 'string' ||
    storedTargetId.length === 0
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Core Sandbox allocation step ${executionId}/${stepRow.step_id} has incomplete or corrupt inputRefs.`
    );
  }
  const targetId = storedTargetId;
  if (expectedTargetId !== undefined && targetId !== expectedTargetId) return null;
  const desired = readNanoHostDesiredObject(db.sqlite, targetId, incarnationId);
  if (!desired) return null;
  const parsedSpec = HostSandboxObjectSpecSchema.safeParse(desired.spec);
  if (!parsedSpec.success) return null;
  return {
    executionId,
    stepId: stepRow.step_id,
    createRequestId,
    targetId,
    incarnationId,
    attemptId,
    sandboxBindingRef,
    originPhysicalEpoch,
    spec: parsedSpec.data,
    specDigest: desired.specDigest,
    desired,
    stepState: step.state,
    rootPhase: root.phase,
  };
}

/**
 * S10 / R1 / B-P1 / D18 / D19 / D21: Atomically withdraws a Core-only Sandbox allocation
 * (when Native reservation was never committed) strictly through the single desired-object
 * withdrawal transition owner with full obligation hooks:
 * - Target mismatch refuses fail-closed without mutating another target's allocation (D21).
 * - Mark-0 (`contactLevel === 0`): cancels allocation step + bumps revision + moves to `forget` (D19).
 * - Exposed (`contactLevel >= 1`): leaves allocation open until absence proof + bumps revision + moves to `absent` (D18).
 */
export function withdrawCoreOnlySandboxAllocationInDb(
  db: CoreDb,
  input: {
    readonly targetId?: string | undefined;
    readonly createRequestId: string;
    readonly observedAt: string;
  },
  obligationHooks: HostDesiredSyncObligationHooks
): { readonly withdrawn: boolean; readonly want: 'run' | 'absent' | 'forget' | null } {
  if (!obligationHooks) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      'Missing desired-object obligation hooks for Core sandbox allocation withdrawal.'
    );
  }
  const existingAny = readCoreSandboxAllocationByCreateKey(db, input.createRequestId);
  if (!existingAny || !existingAny.desired) {
    return { withdrawn: false, want: null };
  }
  if (input.targetId !== undefined && existingAny.targetId !== input.targetId) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Sandbox allocation ${input.createRequestId} belongs to target ${existingAny.targetId}, not ${input.targetId}.`
    );
  }
  const record = existingAny;
  const advanced = applyNanoHostDesiredObjectsMutation(
    db.sqlite,
    {
      kind: 'advance-want',
      targetId: record.targetId,
      objectId: record.incarnationId,
      want: 'absent',
      advanceRequestId: `withdraw-allocation:${input.createRequestId}`,
    },
    obligationHooks,
    null,
    input.observedAt
  );
  if (advanced.kind === 'advance-want' && advanced.record === null) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Core Sandbox allocation ${input.createRequestId} advance-want returned no persisted record.`
    );
  }
  return {
    withdrawn: true,
    want: advanced.kind === 'advance-want' ? advanced.record!.want : 'absent',
  };
}

/** W8 / S10 product readback for a Core Sandbox allocation by `sandbox-allocation:<createRequestId>` key. */
export function readbackSandboxAllocationByOriginalKey(
  db: CoreDb,
  originalKey: CoreWriteOriginalKey,
  options?: {
    readonly inputDigest?: string | undefined;
    readonly expectedSpecDigest?: string | undefined;
    readonly frozenCommand?: unknown;
    readonly writerRealEndObserved?: boolean | undefined;
  }
): CoreWriteReadbackEvidence {
  const createRequestId = originalKey.key.startsWith('sandbox-allocation:')
    ? originalKey.key.slice('sandbox-allocation:'.length)
    : originalKey.key;
  const record = readCoreSandboxAllocationByCreateKey(db, createRequestId);
  const expectedSpecDigest =
    options?.expectedSpecDigest ??
    (() => {
      const cmd = options?.frozenCommand as
        | {
            readonly input?: { readonly mutation?: { readonly spec?: unknown } };
            readonly spec?: unknown;
          }
        | undefined;
      const spec = cmd?.input?.mutation?.spec ?? cmd?.spec;
      return spec && typeof spec === 'object' ? sha256CanonicalJson(spec) : undefined;
    })();
  const reportDigest = expectedSpecDigest ?? options?.inputDigest ?? '';
  if (record) {
    if (expectedSpecDigest !== undefined && record.specDigest !== expectedSpecDigest) {
      return {
        kind: 'input-conflict',
        originalKey,
        expectedDigest: expectedSpecDigest,
        observedDigest: record.specDigest,
      };
    }
    return {
      kind: 'committed',
      originalKey,
      inputDigest: reportDigest || record.specDigest,
      historyComplete: true,
      revision: record.desired?.desiredRevision,
      receiptRef: `${record.executionId}:${record.stepId}`,
      stages: [{ stage: 'outer-core-sql', disposition: 'committed', originalKey }],
    };
  }
  if (options?.writerRealEndObserved !== true) {
    return { kind: 'still-unknown', originalKey, reason: 'worker-alive' };
  }
  return {
    kind: 'proved-not-committed',
    originalKey,
    inputDigest: reportDigest,
    historyComplete: true,
  };
}
