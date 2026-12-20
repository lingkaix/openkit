import { isSealedTurnTerminal, TurnStatusSchema } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { readProduct } from '../storage/control-store-product-records.js';
import type { WorkspaceDb } from '../storage/db.js';
import { isSandboxReadyByBinding } from '../storage/sandbox-allocation-read.js';
import { findNamedAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import type { SchedulerExecutionAttemptRecord } from './execution-attempt-records.js';
import {
  hasGovernedWorkerTurnCleanup,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readRetainedExecutionJournalIntent,
} from './execution-journal.js';
import {
  readConsumption,
  readCreateOccurrence,
  readCreateOrReservationOccurrence,
  readCreateSettlementDecision,
} from './nanohost-create-journal.js';
import {
  createNanoHostInitialImageRequest,
  nanoHostIncarnationIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import type {
  getWorkerBackendSession,
  readNanoHostOriginalPlacement,
} from './worker-backend-session-records.js';
import { getWorkerCheckpoint } from './worker-checkpoints.js';
import { getWorkerStorageBinding } from './worker-storage-binding-records.js';

export type CreateOccurrence = NonNullable<ReturnType<typeof readCreateOccurrence>>;

/** Verify the receipt against the selected Workspace journal and the exact physical session. */
export function readJournalCreateSubject(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  anchor: ReturnType<typeof getWorkerBackendSession>,
  target: { readonly identityId: string; readonly targetId: string; readonly deploymentId: string },
  placementProof: {
    readonly generation: number | null | undefined;
    readonly original: ReturnType<typeof readNanoHostOriginalPlacement>;
  } | null
) {
  if (workspace.workspaceId !== attempt.workspaceId) return null;
  const create = readCreateOccurrence(workspace, attempt);
  if (!create || create.identityId !== target.identityId || create.targetId !== target.targetId)
    return null;
  if (
    !anchor ||
    anchor.workspaceId !== attempt.workspaceId ||
    anchor.threadId !== attempt.threadId ||
    anchor.turnId !== attempt.turnId ||
    anchor.launchId !== attempt.launchId ||
    anchor.sandboxBindingRef !== attempt.bindingRef ||
    anchor.packageSnapshotId !== create.packageSnapshotId ||
    anchor.deploymentId !== target.deploymentId ||
    anchor.runtimeTargetId !== target.targetId ||
    anchor.originPhysicalEpoch !== create.originPhysicalEpoch
  )
    return null;
  if (placementProof) {
    const { generation, original: placement } = placementProof;
    if (
      generation == null ||
      !placement ||
      placement.attachment.kind !== 'attached' ||
      placement.attachment.storageRef !== create.storageRef ||
      placement.attachment.attachmentGeneration !== create.generation ||
      placement.deploymentId !== target.deploymentId ||
      readCreateOrReservationOccurrence(workspace, generation, attempt, placement).create
        ?.requestId !== create.requestId
    )
      return null;
  }
  const laterEffect = workspace.sqlite
    .prepare(`
      SELECT 1 FROM control_execution_steps
      WHERE execution_id=? AND ordinal > ?
        AND json_extract(control_json,'$.attemptId')=?
        AND json_extract(control_json,'$.kind')<>'consume-receipt'
        AND json_extract(invocation_json,'$.carriage.operation') IN ('sandbox.create','bridge.open','sandbox.delete')
      LIMIT 1
    `)
    .get(create.original.ref.execution.executionId, create.ordinal, attempt.attemptId);

  // A submitted Turn cannot be pre-grant. Its exact historical Create and placement
  // still prove the Stop subject without decoding its old package as a current input.
  const pkg =
    attempt.deadline === null
      ? findNamedAgentEnvironmentPackageSnapshot(
          workspace,
          workspace.workspaceId,
          anchor.launchId,
          anchor.packageSnapshotId
        )?.snapshot
      : undefined;
  const preGrant =
    !!pkg &&
    attempt.deadline === null &&
    !laterEffect &&
    (attempt.operationId === null ||
      createNanoHostInitialImageRequest(anchor, attempt.attemptId, pkg).requestId ===
        attempt.operationId);
  return {
    create,
    anchor,
    preGrant,
    sandboxId: nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId),
  };
}

export type CreateReceiptSubject = NonNullable<ReturnType<typeof readJournalCreateSubject>>;

/** Checks whether the retained Create step already carries a settled or governed-cleanup disposition. */
export function hasRetainedCreateDisposition(
  workspace: WorkspaceDb,
  occurrence: CreateOccurrence['original'],
  coreFenceRef: string | null
): boolean {
  return (
    readCreateSettlementDecision(workspace, occurrence) !== null ||
    (coreFenceRef !== null &&
      occurrence.state === 'unknown' &&
      occurrence.control.outputRefs.length === 0 &&
      !readConsumption(workspace, readRetainedExecutionJournalIntent(workspace, occurrence.ref)) &&
      hasGovernedWorkerTurnCleanup(workspace, occurrence.ref, coreFenceRef))
  );
}

/** Reads an exact closed disposition before acknowledging retirement of a retained key. */
export function mayRetireCreateReceipt(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: CreateReceiptSubject,
  sqlite: Database.Database
): boolean {
  if (attempt.phase !== 'closed' || subject.anchor.state !== 'cleaned') return false;

  const occurrence = subject.create.original;
  const owner = occurrence.ref.execution.owner;
  const root = readExecutionJournalRoot(workspace, occurrence.ref.execution);
  const status = TurnStatusSchema.safeParse(
    readProduct(workspace.sqlite, owner, 'turn', attempt.turnId)?.record.status
  );
  if (
    root.phase !== 'closed' ||
    !status.success ||
    !isSealedTurnTerminal(status.data) ||
    getWorkerCheckpoint(workspace, attempt.workspaceId, attempt.threadId, attempt.turnId)
  )
    return false;
  if (!hasRetainedCreateDisposition(workspace, occurrence, attempt.fenceRef)) return false;
  const binding = getWorkerStorageBinding({ sqlite }, { storageRef: subject.create.storageRef });
  return (
    !!binding &&
    binding.workspaceId === subject.anchor.workspaceId &&
    binding.deploymentId === subject.anchor.deploymentId &&
    binding.runtimeTargetId === subject.anchor.runtimeTargetId &&
    (binding.attachmentGeneration > subject.create.generation ||
      (binding.attachmentGeneration === subject.create.generation &&
        (binding.state === 'idle' || binding.currentSandboxBindingRef !== attempt.bindingRef)))
  );
}

/** Proves that the current Turn already consumed and applied this exact Create. */
export function hasAppliedLiveCreate(
  workspace: WorkspaceDb,
  attempt: SchedulerExecutionAttemptRecord,
  subject: CreateReceiptSubject,
  currentPhysicalEpoch: string,
  sqlite: Database.Database
): boolean {
  const { create, anchor } = subject;
  if (
    attempt.phase !== 'open' ||
    attempt.disposition !== 'accepted' ||
    create.originPhysicalEpoch !== currentPhysicalEpoch
  )
    return false;
  const { binding, sandboxReady } = {
    binding: getWorkerStorageBinding({ sqlite }, { storageRef: create.storageRef }),
    sandboxReady:
      anchor.sandboxBindingRef !== null &&
      isSandboxReadyByBinding(sqlite, anchor.sandboxBindingRef),
  };
  if (
    !sandboxReady ||
    binding?.state !== 'attached' ||
    binding.attachmentGeneration !== create.generation ||
    binding.workspaceId !== anchor.workspaceId ||
    binding.runtimeTargetId !== anchor.runtimeTargetId ||
    binding.deploymentId !== anchor.deploymentId ||
    binding.reservationLaunchId !== anchor.launchId ||
    binding.currentThreadId !== anchor.threadId ||
    binding.currentSandboxBindingRef !== anchor.sandboxBindingRef
  )
    return false;

  const original = readExecutionJournalInvocation(workspace, create.original.ref);
  return readCreateSettlementDecision(workspace, original) === 'created';
}
