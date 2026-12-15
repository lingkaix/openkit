import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, isEntityId, SandboxPhysicalStopResultSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { HostSandboxObjectSpecSchema } from '@openkit/worker-protocol';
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
  DesiredAllocationTransition,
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
import { controlExecutions } from './schema/execution-journal.js';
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
  const reader = RetirementInspectionIntentSchema.safeParse(
    JSON.parse(step.control.inputRefs[0] ?? 'null')
  );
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
  const receipt = RetirementInspectionReceiptSchema.parse(
    JSON.parse(consumption.control.outputRefs[0] ?? 'null')
  );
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
  readonly readAuthoritativeTargetEpoch?: (targetId: string) => string | null | undefined;
  readonly verifyNativeHandoffReceipt?: HostDesiredSyncObligationHooks['verifyNativeHandoffReceipt'];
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

/** Helper reading the Core `image.acquire` step and root from `settlementMeta.originalExecutionRef`. */
function readImageAcquireStepFromMeta(
  db: CoreDb,
  meta: Record<string, unknown> | null,
  expectedObjectId?: string,
  expectedTargetId?: string
): {
  readonly root: ReturnType<typeof readExecutionJournalRoot>;
  readonly step: ReturnType<typeof readExecutionJournalInvocation>;
} | null {
  if (!meta) return null;
  const rawRef = meta.originalExecutionRef as
    | { readonly executionId?: unknown; readonly stepId?: unknown }
    | undefined;
  if (
    !rawRef ||
    typeof rawRef.executionId !== 'string' ||
    rawRef.executionId.length === 0 ||
    typeof rawRef.stepId !== 'string' ||
    rawRef.stepId.length === 0
  ) {
    return null;
  }
  if (!hasControlExecution(db, rawRef.executionId)) return null;
  const execution = { owner: { kind: 'server' as const }, executionId: rawRef.executionId };
  const root = readExecutionJournalRoot(db, execution);
  // C6 (A6 / BR15 / R8): Verify the referenced step is genuinely a Core `image.acquire`
  // occurrence for this exact object and target — caller metadata can NEVER cancel a foreign kind.
  if (root.definitionVersion !== CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION) {
    return null;
  }
  const step = readExecutionJournalInvocation(db, { execution, stepId: rawRef.stepId });
  if (step.carriage.operation !== 'image.acquire') {
    return null;
  }
  if (expectedObjectId !== undefined && step.carriage.requestId !== expectedObjectId) {
    return null;
  }
  if (
    expectedTargetId !== undefined &&
    step.control.target?.targetId &&
    step.control.target.targetId !== expectedTargetId
  ) {
    return null;
  }
  return { root, step };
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
    new Date().toISOString()
  );
}

function idleDeleteOccurrenceMatchesScope(
  occurrence: NonNullable<ReturnType<typeof readCoreIdleDeleteOccurrenceForSync>>,
  scope: {
    readonly targetId: string;
    readonly incarnationId: string;
    readonly sandboxBindingRef?: string | undefined;
    readonly attemptId?: string | undefined;
  }
): boolean {
  if (
    occurrence.original.control.target?.targetId &&
    occurrence.original.control.target.targetId !== scope.targetId
  ) {
    return false;
  }
  if (
    scope.sandboxBindingRef &&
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
  scope?: {
    readonly targetId: string;
    readonly storageRef?: string | undefined;
    readonly attachmentGeneration?: number | undefined;
  }
): boolean {
  if (!scope) return false;
  if (original.intent.target.targetId !== scope.targetId) {
    return false;
  }
  if (
    scope.storageRef === undefined ||
    scope.storageRef.length === 0 ||
    original.intent.storageRef !== scope.storageRef
  ) {
    return false;
  }
  if (
    scope.attachmentGeneration === undefined ||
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
    cancelOpenIdleDeleteObligation(
      deleteRequestId,
      _decision: DesiredStepTransition | undefined,
      scope
    ) {
      let occurrence: ReturnType<typeof readCoreIdleDeleteOccurrenceForSync>;
      try {
        occurrence = readCoreIdleDeleteOccurrenceForSync(db, deleteRequestId);
      } catch (error) {
        if (error instanceof CoreJournalRefusal) {
          throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', error.message);
        }
        throw error;
      }
      if (!occurrence) return false;
      if (!idleDeleteOccurrenceMatchesScope(occurrence, scope)) return false;
      const root = readExecutionJournalRoot(db, occurrence.original.ref.execution);
      if (root.phase === 'closed' || occurrence.original.state !== 'intent') {
        return occurrence.original.state === 'cancelled';
      }
      const retained = readRetainedExecutionJournalIntent(db, occurrence.original.ref);
      const nowNs = BigInt(Date.now()) * 1_000_000n;
      const endedAt = maxBigInt(nowNs, retained.span.startTimeUnixNano);
      settleExecutionJournalStep(db, {
        ref: occurrence.original.ref,
        expectedExecutionRevision: root.revision,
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
      return true;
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
    cancelOpenRetirementInspectionObligation(requestId, _decision?: DesiredStepTransition, scope?) {
      let original: ReturnType<typeof readRetirementInspectionIntentForSync>;
      try {
        original = readRetirementInspectionIntentForSync(db, requestId);
      } catch (error) {
        if (error instanceof CoreJournalRefusal) {
          throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', error.message);
        }
        throw error;
      }
      if (!original || !retirementInspectionMatchesScope(original, scope)) return false;
      if (original.root.phase === 'closed' || original.step.state !== 'intent') {
        return original.step.state === 'cancelled';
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
      return true;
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
      const rawRef = meta.originalExecutionRef as
        | { readonly executionId?: unknown; readonly stepId?: unknown }
        | undefined;
      if (
        !rawRef ||
        typeof rawRef.executionId !== 'string' ||
        rawRef.executionId.length === 0 ||
        typeof rawRef.stepId !== 'string' ||
        rawRef.stepId.length === 0
      ) {
        return null;
      }
      if (
        meta.operation !== 'image.acquire' ||
        typeof meta.authoredArtifactId !== 'string' ||
        meta.authoredArtifactVersion !== 1 ||
        typeof meta.authoredContentDigest !== 'string' ||
        typeof meta.inputDigest !== 'string'
      ) {
        return null;
      }
      if (!hasControlExecution(db, rawRef.executionId)) return null;
      const imageResultInput: ControlCoreImageResult = {
        kind: 'image-result',
        ref: {
          execution: { owner: { kind: 'server' }, executionId: rawRef.executionId },
          stepId: rawRef.stepId,
        },
        settlement: {
          authoredArtifactId: meta.authoredArtifactId,
          authoredArtifactVersion: 1,
          authoredContentDigest: meta.authoredContentDigest,
          inputDigest: meta.inputDigest,
          requestId: objectId,
          operation: meta.operation,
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
        const retained = readExecutionJournalInvocation(db, {
          execution: { owner: { kind: 'server' }, executionId },
          stepId,
        });
        if (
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
    ...(writers.readAuthoritativeTargetEpoch
      ? {
          readAuthoritativeTargetEpoch(targetId: string) {
            return writers.readAuthoritativeTargetEpoch!(targetId);
          },
        }
      : {}),
    ...(writers.verifyNativeHandoffReceipt
      ? {
          verifyNativeHandoffReceipt(
            input: Parameters<
              NonNullable<HostDesiredSyncObligationHooks['verifyNativeHandoffReceipt']>
            >[0]
          ) {
            return writers.verifyNativeHandoffReceipt!(input);
          },
        }
      : {}),
    hasOpenImageAcquireObligation(meta, expectedObjectId, expectedTargetId) {
      const entry = readImageAcquireStepFromMeta(db, meta, expectedObjectId, expectedTargetId);
      return Boolean(entry && entry.root.phase !== 'closed' && entry.step.state === 'intent');
    },
    cancelOpenImageAcquireObligation(
      meta,
      _observedAt?: string,
      _decision?: DesiredStepTransition,
      expectedObjectId?: string,
      expectedTargetId?: string
    ) {
      const entry = readImageAcquireStepFromMeta(db, meta, expectedObjectId, expectedTargetId);
      if (!entry || entry.root.phase === 'closed' || entry.step.state !== 'intent') {
        return false;
      }
      const retained = readRetainedExecutionJournalIntent(db, entry.step.ref);
      const nowNs = BigInt(Date.now()) * 1_000_000n;
      const endedAt = maxBigInt(nowNs, retained.span.startTimeUnixNano);
      settleExecutionJournalStep(db, {
        ref: entry.step.ref,
        expectedExecutionRevision: entry.root.revision,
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
      return true;
    },
    isCancelledImageAcquireStep(meta, expectedObjectId, expectedTargetId) {
      const entry = readImageAcquireStepFromMeta(db, meta, expectedObjectId, expectedTargetId);
      return Boolean(entry && entry.step.state === 'cancelled');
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
    cancelOrSettleCoreSandboxAllocation(
      { createRequestId, targetId, incarnationId, state },
      _transition?: DesiredAllocationTransition
    ) {
      const record = readCoreSandboxAllocationByCreateKey(db, createRequestId, targetId);
      if (!record || record.rootPhase === 'closed' || record.stepState !== 'intent') {
        return false;
      }
      if (incarnationId !== undefined && record.incarnationId !== incarnationId) {
        return false;
      }
      if (targetId !== undefined && record.targetId !== targetId) {
        return false;
      }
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
        state,
        outputRefs: [],
        span: {
          ...retained.span,
          endTimeUnixNano: endedAt,
          status: { code: state === 'cancelled' ? 'UNSET' : 'ERROR' },
        },
        nextPhase: 'closed',
        terminalCause: state === 'cancelled' ? 'cancelled' : 'aborted',
        exclusionRefs: [],
      });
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
  if (!status || status.kind !== 'sandbox' || status.phase !== 'absent') return null;
  if (status.proof.kind !== 'exact_stop') return null;
  const hasWriterObservation = Object.keys(status.proof.writerObservation).length > 0;
  const parsedResult = RetainedIdleDeleteExactStopResultSchema.safeParse({
    requestId: input.deleteRequestId,
    state: 'deleted',
    proofKind: 'exact',
    sandboxId: status.proof.sandboxId,
    incarnationId: status.proof.incarnationId,
    originPhysicalEpoch: status.proof.originPhysicalEpoch,
    observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
    ...(hasWriterObservation ? { writerObservation: status.proof.writerObservation } : {}),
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
  if (!stepRow) return null;
  const step = readExecutionJournalInvocation(db, {
    execution: { owner: { kind: 'server' }, executionId },
    stepId: stepRow.step_id,
  });
  const attemptId = step.control.inputRefs[0];
  const incarnationId = step.control.inputRefs[1];
  const sandboxBindingRef = step.control.inputRefs[2];
  const originPhysicalEpoch = step.control.inputRefs[3];
  const storedTargetId = step.control.inputRefs[6];
  if (!incarnationId || !attemptId || !sandboxBindingRef || !originPhysicalEpoch) return null;
  // B-P3 / D17 / D21: Never guess target_id via a cross-target LIMIT 1 scan.
  const targetId = storedTargetId ?? expectedTargetId;
  if (!targetId) return null;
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
  const desired = existingAny.desired;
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
    input.observedAt
  );
  return {
    withdrawn: true,
    want: advanced.kind === 'advance-want' ? (advanced.record?.want ?? desired.want) : 'absent',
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
