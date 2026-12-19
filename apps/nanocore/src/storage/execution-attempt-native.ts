import { sha256CanonicalJson } from '@openkit/protocol/digest';
import * as records from '../runtime/execution-attempt-records.js';
import { commitWorkerInputFinding } from '../runtime/execution-journal.js';
import {
  armNanoHostAttemptReconnect,
  bindNanoHostAttemptPreparation,
  markNanoHostAttemptNeedsEvidence,
} from '../runtime/nanohost-attempt-records.js';
import { writeWorkerControlAcceptedRecord } from '../runtime/worker-control-records.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import type { CoreJournalWorkerHooks } from './core-journal-codecs.js';
import { type CoreDb, readWorkspaceLifecycle } from './db.js';
import type { ControlExecutionAttemptInput } from './execution-attempt-codecs.js';
import {
  createCoreHostObligationHooks,
  withdrawClosingAttemptAllocation,
} from './host-desired-obligations.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';

/** Applies one original attempt tuple within the existing Core savepoint and FULL acknowledgement. */
export function applyControlExecutionAttempt(
  db: CoreDb,
  input: ControlExecutionAttemptInput,
  content?: ArrayBuffer,
  readReady?: CoreJournalWorkerHooks['readAuthoritativeReadyFacts']
) {
  assertControlProductWriter(db.sqlite);
  const now =
    'observedAt' in input && input.observedAt !== undefined ? { now: () => input.observedAt! } : {};
  switch (input.kind) {
    case 'native-preparation':
      bindNanoHostAttemptPreparation(db, { ...input, ...now });
      return records.requireSchedulerExecutionAttempt(db, input.attemptId);
    case 'native-reconnect-arm':
      armNanoHostAttemptReconnect(db, { ...input, ...now });
      return records.requireSchedulerExecutionAttempt(db, input.attemptId);
    case 'native-needs-evidence':
      markNanoHostAttemptNeedsEvidence(db, input.attemptId);
      return records.requireSchedulerExecutionAttempt(db, input.attemptId);

    case 'simulator-final': {
      const attempt = records.requireSchedulerExecutionAttempt(db, input.attemptId);
      const lineage = input.lineage;
      if (
        attempt.workspaceId !== lineage.workspaceId ||
        attempt.threadId !== lineage.threadId ||
        attempt.turnId !== lineage.turnId ||
        attempt.launchId !== lineage.launchId ||
        attempt.inputRef !== lineage.packageSnapshotId
      )
        throw new ControlProductPreconditionError();
      writeWorkerControlAcceptedRecord(db, {
        acceptedAt: input.acceptedAt,
        lineage,
        operation: 'final_status',
        record: { sequence: 1, status: 'completed', stopReason: 'completed' },
        recordKey: '1',
        sequence: 1,
      });
      return attempt;
    }

    case 'create': {
      if (!content) throw new ControlProductPreconditionError();
      // The old method consumed only this address and expected backend from its input entry;
      // all admission, identity and current authority facts are reread inside this same owner.
      const entry = requireSchedulerAdmissionEntry(db, input.queueEntryId);
      return records.createSchedulerExecutionAttempt(db, {
        entry: { ...entry, backendId: input.backendId },
        preparationInput: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)),
        ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
        ...(input.deferredQueueEntryIds === undefined
          ? {}
          : { deferredQueueEntryIds: input.deferredQueueEntryIds }),
        ...now,
      });
    }
    case 'bind-session':
      return records.bindSchedulerExecutionAttemptSession(db, {
        attemptId: input.attemptId,
        launchId: input.launchId,
        ...now,
      });
    case 'finalize-input':
      return records.finalizeSchedulerExecutionAttemptInput(db, {
        attemptId: input.attemptId,
        inputRef: input.inputRef,
        bindingRef: input.bindingRef,
        ...(input.retirementSelectionJson === undefined
          ? {}
          : { retirementSelection: JSON.parse(input.retirementSelectionJson) }),
        ...now,
      });
    case 'record-operation':
      return records.recordSchedulerExecutionOperation(db, {
        attemptId: input.attemptId,
        operationId: input.operationId,
        ...(input.submission === undefined ? {} : { submission: input.submission }),
        ...now,
      });
    case 'observe': {
      const attempt = records.acceptSchedulerExecutionObservation(db, input.observation);
      // A correlated refusal settles the original input in the same Core decision as the attempt.
      if (
        attempt?.backendId === 'nanohost' &&
        attempt.deadline &&
        attempt.phase !== 'closed' &&
        attempt.disposition === 'not_accepted' &&
        input.observation?.disposition === 'not_accepted'
      ) {
        const original = readRetainedNanoHostSubmission(db, attempt.attemptId);
        if (
          original &&
          !commitWorkerInputFinding(db, original.lease, {
            kind: 'non-submission',
            digest: sha256CanonicalJson(input.observation),
          })
        )
          throw new ControlProductPreconditionError();
      }
      return attempt;
    }
    case 'observe-closing-fence':
      return records.commitClosingSchedulerAttemptFenceInDb(db, { ...input, ...now });
    case 'closing': {
      const timestamp = input.observedAt ?? new Date().toISOString();
      // Both decisions share this Core savepoint. B-R5 requires the original scheduling
      // authority to remain open while the failure close withdraws its Sandbox.
      if (input.cause === 'execution-failed' || input.cause === 'preparation-or-execution-failed') {
        const attempt = records.requireSchedulerExecutionAttempt(db, input.attemptId);
        if (
          attempt.phase === 'open' &&
          attempt.backendId === 'nanohost' &&
          attempt.bindingRef !== null &&
          (!input.requireUnsubmitted || attempt.deadline === null)
        ) {
          if (!readReady) throw new ControlProductPreconditionError();
          const hooks = createCoreHostObligationHooks(db, {
            readWorkspaceLifecycle,
            readAuthoritativeReadyFacts: (targetId) => readReady(db.dataRoot, targetId),
          });
          withdrawClosingAttemptAllocation(
            db,
            attempt.attemptId,
            attempt.bindingRef,
            timestamp,
            hooks
          );
        }
      }
      return records.markSchedulerExecutionAttemptClosing(db, {
        attemptId: input.attemptId,
        cause: input.cause,
        ...(input.requireUnsubmitted ? { requireUnsubmitted: true } : {}),
        ...(input.outcomeRef === undefined ? {} : { outcomeRef: input.outcomeRef }),
        now: () => timestamp,
      });
    }
    case 'close-without-effects':
      return records.closeSchedulerExecutionAttemptWithoutEffects(db, {
        attemptId: input.attemptId,
        noOutstandingEffects: true,
        cause: input.cause,
        ...(input.requeue === undefined ? {} : { requeue: input.requeue }),
        ...now,
      });
    case 'close-with-fence':
      return records.closeSchedulerExecutionAttemptWithFence(db, {
        correlation: input.correlation,
        proof: input.proof,
        fenceRef: input.fenceRef,
        ...now,
      });
  }
}

/** Uses only the actual admission/attempt's Turn and session for existing predecessor-failure ordering. */
export function controlExecutionAttemptLanes(
  db: CoreDb,
  input: ControlExecutionAttemptInput
): ReadonlySet<string> {
  const lanes = new Set<string>();
  if (input.kind === 'observe' && input.observation === null) return lanes;
  const row =
    input.kind === 'create'
      ? requireSchedulerAdmissionEntry(db, input.queueEntryId)
      : records.requireSchedulerExecutionAttempt(
          db,
          input.kind === 'observe'
            ? input.observation!.attemptId
            : input.kind === 'close-with-fence' || input.kind === 'observe-closing-fence'
              ? input.correlation.attemptId
              : input.attemptId
        );
  lanes.add(row.turnId);
  if ('launchId' in row && row.launchId) lanes.add(`session:${row.launchId}`);
  if (input.kind === 'bind-session') lanes.add(`session:${input.launchId}`);
  return lanes;
}
