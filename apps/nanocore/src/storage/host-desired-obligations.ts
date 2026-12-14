import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, isEntityId } from '@openkit/protocol';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { z } from 'zod';
import {
  isIdleDeleteReceiptFor,
  localCoreJournalIntent,
  readCoreIdleDeleteReceipt,
} from '../runtime/core-journal-records.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_SANDBOX_ALLOCATION_EXECUTION_DEFINITION,
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  readRetainedExecutionJournalIntent,
  retirementInspectionRef,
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
  CoreJournalRefusal,
  RetirementInspectionIntentSchema,
  RetirementInspectionReceiptSchema,
} from './core-journal-codecs.js';
import {
  applyNanoHostDesiredObjectsMutation,
  type HostDesiredSyncObligationHooks,
  NanoHostDesiredObjectsRefusal,
  readNanoHostDesiredObject,
} from './nanohost-desired-objects-native.js';
import { controlExecutions } from './schema/execution-journal.js';
import type { CoreDb } from './vault-homes.js';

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
}

/** Settles one open retirement-inspection step and its linked consumption inside the Core tx. */
export function commitRetirementInspectionSettlementInDb(
  core: CoreDb,
  original: NonNullable<ReturnType<typeof readRetirementInspectionIntentForSync>>,
  receipt: z.output<typeof RetirementInspectionReceiptSchema>,
  writers: Pick<CoreHostJournalWriters, 'writeInspectionStep' | 'settleInspectionResult'>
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
      endTimeUnixNano: end < span.startTimeUnixNano ? span.startTimeUnixNano : end,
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

/** Returns whether an image desired object was already observed/contacted by a Host Sync (W1-U2 A4). */
export function isImageDesiredObjectAlreadyObservable(db: CoreDb, ref: ExecutionStepRef): boolean {
  const invocation = readExecutionJournalInvocation(db, ref);
  const targetId = invocation.control.target?.targetId;
  const requestId = invocation.carriage.requestId;
  if (!targetId || !requestId) return false;
  const desired = readNanoHostDesiredObject(db.sqlite, targetId, requestId);
  if (!desired) return false;
  return desired.everContacted || desired.lastObservedSeq !== null || desired.lastStatus !== null;
}

/** Withdraws an image desired object atomically when its Core intent is cancelled or abandoned. */
export function withdrawCancelledImageDesiredObject(db: CoreDb, ref: ExecutionStepRef): void {
  const invocation = readExecutionJournalInvocation(db, ref);
  const targetId = invocation.control.target?.targetId;
  const requestId = invocation.carriage.requestId;
  if (!targetId || !requestId) return;
  applyNanoHostDesiredObjectsMutation(db.sqlite, {
    kind: 'advance-want',
    targetId,
    objectId: requestId,
    want: 'absent',
    observedAt: new Date().toISOString(),
  });
}

/** Creates synchronous in-transaction Core obligation re-read and receipt settlement hooks for `apply-sync`. */
export function createCoreHostObligationHooks(
  db: CoreDb,
  writers: CoreHostJournalWriters
): HostDesiredSyncObligationHooks {
  return {
    hasOpenIdleDeleteObligation(deleteRequestId) {
      try {
        return readCoreIdleDeleteOccurrenceForSync(db, deleteRequestId) !== null;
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
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          'Core idle Delete receipt requires an authenticated observer.'
        );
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
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          'Core idle Delete receipt failed schema validation.'
        );
      }
      const receipt = parsedReceipt.data;
      if (!isIdleDeleteReceiptFor(occurrence.original, receipt)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          'Core idle Delete result does not match its admitted occurrence.'
        );
      }
      const previous = readCoreIdleDeleteReceipt(db, occurrence.original);
      if (previous) {
        try {
          assertCompatibleJournalReplay(previous, receipt);
        } catch (error) {
          if (error instanceof CoreJournalRefusal) {
            throw new NanoHostDesiredObjectsRefusal(
              'nanohost_object_protocol_fault',
              error.message
            );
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
    hasOpenRetirementInspectionObligation(requestId) {
      try {
        return readRetirementInspectionIntentForSync(db, requestId) !== null;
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
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          'NanoHost retirement inspection requires an authenticated observer.'
        );
      }
      const parsedReceipt = RetirementInspectionReceiptSchema.safeParse({
        requestId,
        observer,
        result,
      });
      if (!parsedReceipt.success) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          'NanoHost retirement inspection receipt failed schema validation.'
        );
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
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          'NanoHost retirement inspection has no current original observer.'
        );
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
          throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', error.message);
        }
        throw error;
      }
      if (step.state !== 'intent' || root.phase === 'closed') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          'NanoHost retirement inspection is no longer open.'
        );
      }
      return () => {
        commitRetirementInspectionSettlementInDb(db, original, receipt, writers);
        return true;
      };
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
  };
}
