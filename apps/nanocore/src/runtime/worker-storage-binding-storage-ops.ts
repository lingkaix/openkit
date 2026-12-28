import { desiredObjectBudgetError } from '../hosts/desired-object-decide.js';
import { readActiveDesiredObjectsForBudget } from '../hosts/nanohost-desired-objects-native.js';
import { workerEnvironmentEffectRequestId } from '../hosts/nanohost-effect-identity.js';
import { OperationError } from '../operation-error.js';
import {
  DEFAULT_STORAGE_CALL_TIMEOUT_MS,
  getCoreStorageClient,
} from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { type AbsoluteMonotonicDeadline, remainingTimeMs } from '../storage/core-write-time.js';
import {
  countNonStoppedSandboxesOnHost,
  type OnlineHostSubject,
  onlineHostSubject,
  readReservedSandboxIdsForBudget,
  type SandboxParticipantSubjectKey,
} from '../storage/lifecycle-bindings-execution.js';
import { isAdmittedPhysicalEpoch } from '../storage/lifecycle-bindings-hosts.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { coreTarget, nanohostTarget } from '../storage/workspace-target.js';
import {
  assertExactWorkerStorageAttachment,
  assertSelectable,
  assertWorkerStorageAdmission,
  nextWorkerStorageTargets,
  normalizeWorkerStorageLayout,
  prepareWorkerStorageContributor,
  projectWorkerStorageBindingRow,
  requireWorkerStorageIdentity,
  resolveWorkerStorageWorkSlotRef,
  verifiedInitializedWorkerStorageTargets,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageBindingErrorCode,
  type WorkerStorageBindingRow,
  type WorkerStorageContributor,
  type WorkerStorageContributorRow,
  type WorkerStorageLayout,
  type WorkerStorageOnHost,
  type WorkerStorageTarget,
  workerStorageLayoutDigest,
  workerStorageOpaqueRef,
  workerStorageRevisionConflict,
  workerStorageScopeDigest,
} from './worker-storage-binding-records.js';

/** Coupled Sandbox(Allocating) fields created atomically with Volume V1 when supplied. */
export interface VolumeSandboxAllocationInput {
  readonly sandboxRuntimeId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxCompatibilityKey: string;
  readonly originPhysicalEpoch: string;
  readonly imageDigest: string;
  readonly createRequestId: string;
  readonly allocDeadlineAt: string;
  readonly maxActiveTurns: number;
  readonly environmentClass?: string | undefined;
  readonly maxOpenSessions?: number | undefined;
  readonly maxHarnesses?: number | undefined;
}

/** Active Scheduler reference snapshot carried into purge admission. */
export interface VolumeSchedulerRowRef {
  readonly queueEntryId: string;
  readonly status: string;
  readonly turnId: string;
  readonly choice: string | null;
}

/** Authenticated erasure proof required to commit V7 (Deleting -> Deleted). */
export interface VolumeErasureProofInput {
  readonly kind: 'storage_purge_ack' | 'erasure_tombstone';
  readonly storageRef: string;
  readonly attachmentGeneration: number;
  readonly deleteRequestId: string;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly observedAt: string;
}

/** Result of settling expired or timely-proved Deleting Volumes off-Main. */
export interface SettleExpiredWorkerStoragePurgesResult {
  readonly scopeKey: string;
  readonly settled: readonly {
    readonly storageRef: string;
    readonly state: 'purged' | 'unknown';
    readonly revision: number;
    readonly deleteLossReason: string | null;
  }[];
  readonly nextDeadlineAt: string | null;
}

/** Closed command union accepted by the Execution Volume storage owner. */
export type WorkerStorageBindingCommand =
  | {
      readonly kind: 'create';
      readonly storageRef: string;
      readonly deploymentId: string;
      readonly runtimeTargetId: string;
      readonly workspaceId: string;
      readonly layout: WorkerStorageLayout;
      readonly hostStoreId?: string | null | undefined;
      readonly now?: string | undefined;
    }
  | {
      readonly kind: 'create-and-reserve';
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly deploymentId: string;
      readonly runtimeTargetId: string;
      readonly workspaceId: string;
      readonly layout: WorkerStorageLayout;
      readonly responsibleUserId: string;
      readonly threadId: string;
      readonly goalId?: string | null | undefined;
      readonly taskId?: string | null | undefined;
      readonly purpose: 'work' | 'independent-review';
      readonly launchId: string;
      readonly sandboxBindingRef: string;
      readonly reuseWorkSlotRef?: string | undefined;
      readonly adjudicatedThreadIds?: readonly string[] | undefined;
      readonly authorizedContributorRefs: readonly string[];
      readonly sandboxAllocation: VolumeSandboxAllocationInput;
      readonly hostStoreId?: string | null | undefined;
      readonly now?: string | undefined;
    }
  | {
      readonly kind: 'reserve-existing';
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly runtimeTargetId: string;
      readonly workspaceId: string;
      readonly layout: WorkerStorageLayout;
      readonly responsibleUserId: string;
      readonly threadId: string;
      readonly goalId?: string | null | undefined;
      readonly taskId?: string | null | undefined;
      readonly purpose: 'work' | 'independent-review';
      readonly launchId: string;
      readonly sandboxBindingRef: string;
      readonly reuseWorkSlotRef?: string | undefined;
      readonly adjudicatedThreadIds?: readonly string[] | undefined;
      readonly authorizedContributorRefs: readonly string[];
      readonly sandboxAllocation: VolumeSandboxAllocationInput;
      readonly onHost?: WorkerStorageOnHost | undefined;
      readonly now?: string | undefined;
    }
  | {
      readonly kind: 'admit-contributor';
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly workspaceId: string;
      readonly layout: WorkerStorageLayout;
      readonly responsibleUserId: string;
      readonly threadId: string;
      readonly goalId?: string | null | undefined;
      readonly taskId?: string | null | undefined;
      readonly purpose: 'work' | 'independent-review';
      readonly reuseWorkSlotRef?: string | undefined;
      readonly adjudicatedThreadIds?: readonly string[] | undefined;
      readonly authorizedContributorRefs: readonly string[];
      readonly now?: string | undefined;
    }
  | {
      readonly kind: 'activate';
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly attachmentGeneration: number;
      readonly sandboxBindingRef: string;
      readonly targets: readonly WorkerStorageTarget[];
      readonly createOriginPhysicalEpoch: string;
      readonly divertToStopping?: boolean | undefined;
      readonly idleExpiresAt?: string | undefined;
      readonly receiptDigest?: string | undefined;
      readonly now?: string | undefined;
    }
  | {
      readonly kind: 'release';
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly attachmentGeneration: number;
      readonly cleanupProved: boolean;
      readonly sandboxBindingRef: string;
      readonly sandboxStopPending?: boolean | undefined;
      readonly receiptDigest?: string | undefined;
      readonly createOriginPhysicalEpoch: string;
      readonly receiptStoreId?: string | undefined;
      readonly initializedTargets?: readonly WorkerStorageTarget[] | undefined;
      readonly workspaceCleanupReadbackVerified?: boolean | undefined;
      readonly proofKind?: 'stopped_ack' | 'host_fence_or_watermark' | undefined;
      readonly now?: string | undefined;
    }
  | {
      readonly kind: 'mark-unknown';
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly attachmentGeneration: number;
      readonly clearOccupant?: boolean | undefined;
      readonly hostLost?: boolean | undefined;
      readonly physicalEpoch?: string | undefined;
      readonly receiptStoreId?: string | undefined;
      readonly deleteLossReason?: string | undefined;
      readonly receiptDigest?: string | undefined;
      readonly sandboxBindingRef?: string | null | undefined;
      readonly now?: string | undefined;
    }
  | {
      readonly kind: 'purge-pending';
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly deleteRequestId?: string | undefined;
      readonly deleteDeadlineAt?: string | undefined;
      readonly hostless?: boolean | undefined;
      readonly schedulerRows?: readonly VolumeSchedulerRowRef[] | undefined;
      readonly now?: string | undefined;
    }
  | {
      readonly kind: 'purge-settle';
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly outcome: 'purged' | 'retained' | 'unknown';
      readonly erasureProof?: VolumeErasureProofInput | undefined;
      readonly settlementRequestId?: string | undefined;
      readonly physicalEpoch?: string | undefined;
      readonly receiptStoreId?: string | undefined;
      readonly deleteRequestId?: string | undefined;
      readonly now?: string | undefined;
    };

const ERROR_CODE_TO_REFUSAL: Readonly<
  Record<WorkerStorageBindingErrorCode, ApprovedStorageRefusalCode>
> = {
  not_found: 'worker_storage_not_found',
  authorization_denied: 'worker_storage_unauthorized',
  cross_workspace_forbidden: 'worker_storage_cross_workspace',
  independent_review_conflict: 'worker_storage_review_conflict',
  layout_conflict: 'worker_storage_layout_conflict',
  occupied: 'worker_storage_occupied',
  purge_blocked: 'worker_storage_purge_blocked',
  revision_conflict: 'worker_storage_conflict',
  storage_fenced: 'worker_storage_fenced',
};

const REFUSAL_TO_ERROR_CODE: Readonly<
  Partial<Record<ApprovedStorageRefusalCode, WorkerStorageBindingErrorCode>>
> = {
  worker_storage_not_found: 'not_found',
  worker_storage_unauthorized: 'authorization_denied',
  worker_storage_cross_workspace: 'cross_workspace_forbidden',
  worker_storage_review_conflict: 'independent_review_conflict',
  worker_storage_layout_conflict: 'layout_conflict',
  worker_storage_occupied: 'occupied',
  worker_storage_purge_blocked: 'purge_blocked',
  worker_storage_conflict: 'revision_conflict',
  worker_storage_fenced: 'storage_fenced',
};

function mapBindingErrorToRefusal(error: WorkerStorageBindingError, check: string): never {
  throw new StorageOperationRefusalError(ERROR_CODE_TO_REFUSAL[error.code], {
    owner: 'Execution',
    check,
    stage: 'execute',
  });
}

/** Converts a closed off-Main storage refusal back to the typed Volume domain error. */
export function mapStorageRefusalToWorkerStorageError(error: unknown): never {
  if (error instanceof StorageOperationRefusalError || error instanceof OperationError) {
    const mapped = REFUSAL_TO_ERROR_CODE[error.code as ApprovedStorageRefusalCode];
    if (mapped) {
      throw new WorkerStorageBindingError(mapped, error.message);
    }
  }
  throw error;
}

function assertObject(value: unknown, check: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check,
      stage: 'validate',
    });
  }
  return value as Record<string, unknown>;
}

function assertNonEmptyString(value: unknown, check: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check,
      stage: 'validate',
    });
  }
  return value;
}

function readVolumeBindingInTx(
  readTx: StorageReadTx,
  storageRef: string
): WorkerStorageBinding | null {
  const row = readTx.get<WorkerStorageBindingRow>(
    'SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings WHERE storage_ref = ?',
    storageRef
  );
  if (!row) return null;
  const contributorRows = readTx.all<WorkerStorageContributorRow>(
    `SELECT * FROM worker_storage_contributors
     WHERE storage_ref = ? ORDER BY attachment_generation`,
    row.storage_ref
  );
  return projectWorkerStorageBindingRow(row, contributorRows);
}

function requireVolumeBindingInTx(readTx: StorageReadTx, storageRef: string): WorkerStorageBinding {
  const binding = readVolumeBindingInTx(readTx, storageRef);
  if (!binding) {
    throw new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
  }
  return binding;
}

function requireOnlineHostForVolumeInTx(
  readTx: StorageReadTx,
  runtimeTargetId: string,
  deploymentId: string,
  expectedPhysicalEpoch: string
): OnlineHostSubject {
  const host = onlineHostSubject(readTx, runtimeTargetId, deploymentId);
  if (!host || host.physicalEpoch !== expectedPhysicalEpoch) {
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Host is not Online on the requested physical Epoch and store for Volume transition.'
    );
  }
  return host;
}

function assertOnlineHostForPurgeProofInTx(
  readTx: StorageReadTx,
  binding: WorkerStorageBinding,
  proofPhysicalEpoch: string | undefined
): OnlineHostSubject {
  if (typeof proofPhysicalEpoch !== 'string' || proofPhysicalEpoch.trim().length === 0) {
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage transition requires the Host physical Epoch.'
    );
  }
  const host = onlineHostSubject(readTx, binding.runtimeTargetId, binding.deploymentId);
  if (
    !host ||
    !isAdmittedPhysicalEpoch(
      readTx,
      binding.deploymentId,
      binding.runtimeTargetId,
      proofPhysicalEpoch
    )
  ) {
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Host is not Online or physical Epoch is not recognized for Volume erasure.'
    );
  }
  return host;
}

function assertRequiredCreateStorageEpochInTx(
  readTx: StorageReadTx,
  binding: WorkerStorageBinding,
  originPhysicalEpoch: string | undefined
): OnlineHostSubject {
  if (typeof originPhysicalEpoch !== 'string' || originPhysicalEpoch.trim().length === 0) {
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage transition requires the live Host physical Epoch.'
    );
  }
  return requireOnlineHostForVolumeInTx(
    readTx,
    binding.runtimeTargetId,
    binding.deploymentId,
    originPhysicalEpoch
  );
}

/**
 * Declares all Execution child lifecycle effects that must commit atomically in the same
 * transaction as a Hosts H1 loss or H3/H4 fence (CR-HOST-GUARD-1222).
 */
export function hostLossExecutionEffectsInTx(
  tx: StorageReadTx,
  targetId: string,
  kind: 'host-loss' | 'host-fence'
): LifecycleEffect[] {
  const effects: LifecycleEffect[] = [];
  const participants = tx.all<{
    readonly workspace_id: string;
    readonly db_generation: number;
    readonly sandbox_id: string;
    readonly sandbox_incarnation: string;
    readonly participant_id: string;
    readonly harness_sequence: number;
  }>(
    `SELECT p.workspace_id, p.db_generation, p.sandbox_id, p.sandbox_incarnation,
            p.participant_id, p.harness_sequence
     FROM sandbox_participants p
     JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = p.sandbox_incarnation
     WHERE s.runtime_target_id = ? AND p.state = 'claimed'
     ORDER BY p.sandbox_incarnation, p.participant_id`,
    targetId
  );
  for (const participant of participants) {
    const subjectKey: SandboxParticipantSubjectKey = {
      workspaceId: participant.workspace_id,
      dbGeneration: participant.db_generation,
      sandboxId: participant.sandbox_id,
      sandboxIncarnation: participant.sandbox_incarnation,
      participantId: participant.participant_id,
    };
    effects.push({
      object: 'SandboxParticipant',
      subjectKey,
      endsIn: ['Closing'],
      expectedVersion: participant.harness_sequence,
    });
  }
  const sandboxes = tx.all<{
    readonly sandbox_runtime_id: string;
    readonly membership_revision: number;
  }>(
    `SELECT sandbox_runtime_id, membership_revision
     FROM sandbox_runtime_records
     WHERE runtime_target_id = ? AND lifecycle_state IN ('allocating', 'open', 'closing')
     ORDER BY sandbox_runtime_id`,
    targetId
  );
  for (const sandbox of sandboxes) {
    effects.push({
      object: 'Sandbox',
      subjectKey: { sandboxRuntimeId: sandbox.sandbox_runtime_id },
      endsIn: ['Lost'],
      expectedVersion: sandbox.membership_revision,
    });
  }
  if (kind === 'host-fence') {
    const volumes = tx.all<{ readonly storage_ref: string; readonly revision: number }>(
      `SELECT storage_ref, revision
       FROM worker_storage_bindings
       WHERE runtime_target_id = ?
         AND (state = 'purge-pending' OR (state = 'idle' AND host_store_id IS NOT NULL))
       ORDER BY storage_ref`,
      targetId
    );
    for (const volume of volumes) {
      effects.push({
        object: 'Volume',
        subjectKey: { storageRef: volume.storage_ref },
        endsIn: ['Lost'],
        expectedVersion: volume.revision,
      });
    }
  }
  return effects;
}

/**
 * Transitions all affected Execution Sandboxes, Claimed participants, and (for H3/H4) pinned
 * idle/deleting Volumes inside the enclosing Hosts transaction, under `ownerModule: 'Execution'`.
 */
export function quarantineHostExecutionChildrenInTx(
  tx: StorageWriteTx,
  readTx: StorageReadTx,
  input: {
    readonly targetId: string;
    readonly physicalEpoch: string | null;
    readonly kind: 'host-loss' | 'host-fence';
    readonly originalKeyPrefix: string;
    readonly observedAt: string;
  }
): void {
  const participants = readTx.all<{
    readonly workspace_id: string;
    readonly db_generation: number;
    readonly sandbox_id: string;
    readonly sandbox_incarnation: string;
    readonly participant_id: string;
    readonly harness_sequence: number;
  }>(
    `SELECT p.workspace_id, p.db_generation, p.sandbox_id, p.sandbox_incarnation,
            p.participant_id, p.harness_sequence
     FROM sandbox_participants p
     JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = p.sandbox_incarnation
     WHERE s.runtime_target_id = ? AND p.state = 'claimed'
     ORDER BY p.sandbox_incarnation, p.participant_id`,
    input.targetId
  );
  for (const participant of participants) {
    runLifecycleTransition(tx, {
      object: 'SandboxParticipant',
      ownerModule: 'Execution',
      edgeId: 'J1',
      subjectKey: {
        workspaceId: participant.workspace_id,
        dbGeneration: participant.db_generation,
        sandboxId: participant.sandbox_id,
        sandboxIncarnation: participant.sandbox_incarnation,
        participantId: participant.participant_id,
      },
      expectedVersion: participant.harness_sequence,
      originalKey: `${input.originalKeyPrefix}:j1:${participant.sandbox_incarnation}:${participant.participant_id}`,
      evidence: {
        kind: 'participant-close',
        sandboxIncarnation: participant.sandbox_incarnation,
        participantId: participant.participant_id,
        closeRef: input.originalKeyPrefix,
      },
      committedAt: input.observedAt,
      decide: () => ({
        authorized: true,
        patch: { harnessSequence: participant.harness_sequence + 1 },
      }),
    });
  }

  const sandboxes = readTx.all<{
    readonly sandbox_runtime_id: string;
    readonly origin_physical_epoch: string;
    readonly lifecycle_state: 'allocating' | 'open' | 'closing';
    readonly membership_revision: number;
    readonly active_members: number;
  }>(
    `SELECT s.sandbox_runtime_id, s.origin_physical_epoch, s.lifecycle_state, s.membership_revision,
            (SELECT COUNT(*) FROM sandbox_participants p
             WHERE p.sandbox_incarnation = s.sandbox_runtime_id
               AND p.state IN ('claimed', 'closing')) AS active_members
     FROM sandbox_runtime_records s
     WHERE s.runtime_target_id = ? AND s.lifecycle_state IN ('allocating', 'open', 'closing')
     ORDER BY s.sandbox_runtime_id`,
    input.targetId
  );
  for (const sandbox of sandboxes) {
    const edgeId =
      sandbox.lifecycle_state === 'allocating'
        ? ('S3' as const)
        : sandbox.lifecycle_state === 'closing'
          ? ('S10' as const)
          : sandbox.active_members > 0
            ? ('S9' as const)
            : ('S8' as const);
    runLifecycleTransition(tx, {
      object: 'Sandbox',
      ownerModule: 'Execution',
      edgeId,
      subjectKey: { sandboxRuntimeId: sandbox.sandbox_runtime_id },
      expectedVersion: sandbox.membership_revision,
      originalKey: `${input.originalKeyPrefix}:${edgeId.toLowerCase()}:${sandbox.sandbox_runtime_id}`,
      evidence: {
        kind: 'sandbox-host-loss',
        targetId: input.targetId,
        physicalEpoch: input.physicalEpoch ?? sandbox.origin_physical_epoch,
      },
      committedAt: input.observedAt,
      decide: () => ({
        authorized: true,
        patch: { updatedAt: input.observedAt },
      }),
    });
  }

  if (input.kind === 'host-fence') {
    const volumes = readTx.all<{
      readonly storage_ref: string;
      readonly state: 'idle' | 'purge-pending';
      readonly revision: number;
    }>(
      `SELECT storage_ref, state, revision
       FROM worker_storage_bindings
       WHERE runtime_target_id = ?
         AND (state = 'purge-pending' OR (state = 'idle' AND host_store_id IS NOT NULL))
       ORDER BY storage_ref`,
      input.targetId
    );
    for (const volume of volumes) {
      if (volume.state === 'idle') {
        runLifecycleTransition(tx, {
          object: 'Volume',
          ownerModule: 'Execution',
          edgeId: 'V4',
          subjectKey: { storageRef: volume.storage_ref },
          expectedVersion: volume.revision,
          originalKey: `${input.originalKeyPrefix}:v4:${volume.storage_ref}`,
          evidence: {
            kind: 'volume-idle-loss',
            cause: 'host-fenced',
            storageRef: volume.storage_ref,
            hostFenceAttested: true,
          },
          committedAt: input.observedAt,
          decide: () => ({
            authorized: true,
            patch: { deleteLossReason: 'host_fenced', updatedAt: input.observedAt },
          }),
        });
      } else {
        runLifecycleTransition(tx, {
          object: 'Volume',
          ownerModule: 'Execution',
          edgeId: 'V8',
          subjectKey: { storageRef: volume.storage_ref },
          expectedVersion: volume.revision,
          originalKey: `${input.originalKeyPrefix}:v8:${volume.storage_ref}`,
          evidence: {
            kind: 'volume-delete-loss',
            cause: 'host-fenced',
            storageRef: volume.storage_ref,
            hostFenceAttested: true,
          },
          committedAt: input.observedAt,
          decide: () => ({
            authorized: true,
            patch: {
              purgedAt: null,
              deleteLossReason: 'host_fenced',
              updatedAt: input.observedAt,
            },
          }),
        });
      }
    }
  }
}

function insertContributorInTx(
  tx: StorageWriteTx,
  contributor: WorkerStorageContributor,
  reservationLaunchId: string | null = null
): void {
  tx.run(
    `INSERT INTO worker_storage_contributors (
       contributor_ref, storage_ref, attachment_generation, workspace_id, responsible_user_id,
       thread_id, goal_id, task_id, purpose, work_slot_ref, created_at, reservation_launch_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    contributor.contributorRef,
    contributor.storageRef,
    contributor.attachmentGeneration,
    contributor.workspaceId,
    contributor.responsibleUserId,
    contributor.threadId,
    contributor.goalId,
    contributor.taskId,
    contributor.purpose,
    contributor.workSlotRef,
    contributor.createdAt,
    reservationLaunchId
  );
}

function createCoupledAllocatingSandboxInTx(
  tx: StorageWriteTx,
  runtimeTargetId: string,
  allocation: VolumeSandboxAllocationInput,
  now: string
): void {
  runObjectFactWrite(tx, {
    kind: 'create',
    object: 'Sandbox',
    ownerModule: 'Execution',
    subjectKey: { sandboxRuntimeId: allocation.sandboxRuntimeId },
    initialState: 'Allocating',
    originalKey: `sbx-create:${allocation.createRequestId}`,
    requestId: allocation.createRequestId,
    committedAt: now,
    decide: () => ({
      authorized: true,
      data: {
        runtimeTargetId,
        originPhysicalEpoch: allocation.originPhysicalEpoch,
        sandboxBindingRef: allocation.sandboxBindingRef,
        sandboxIntegrationBindingRef: allocation.sandboxIntegrationBindingRef,
        sandboxCompatibilityKey: allocation.sandboxCompatibilityKey,
        imageDigest: allocation.imageDigest,
        environmentClass: allocation.environmentClass ?? 'default',
        maxOpenSessions: allocation.maxOpenSessions ?? 2,
        maxHarnesses: allocation.maxHarnesses ?? 2,
        maxActiveTurns: allocation.maxActiveTurns,
        createRequestId: allocation.createRequestId,
        allocDeadlineAt: allocation.allocDeadlineAt,
        createdAt: now,
        updatedAt: now,
      },
    }),
  });
}

function volumeMutationEffects(
  _readCtx: { readonly tx: StorageReadTx },
  input: WorkerStorageBindingCommand
): readonly LifecycleEffect[] {
  switch (input.kind) {
    case 'create':
      return [
        {
          object: 'Volume',
          subjectKey: { storageRef: input.storageRef },
          endsIn: ['Ready'],
        },
      ];
    case 'create-and-reserve':
      return [
        {
          object: 'Volume',
          subjectKey: { storageRef: input.storageRef },
          endsIn: ['Attached'],
        },
        {
          object: 'Sandbox',
          subjectKey: { sandboxRuntimeId: input.sandboxAllocation.sandboxRuntimeId },
          endsIn: ['Allocating'],
        },
      ];
    case 'reserve-existing':
      return [
        {
          object: 'Volume',
          subjectKey: { storageRef: input.storageRef },
          endsIn: ['Attached'],
          expectedVersion: input.expectedRevision,
        },
        {
          object: 'Sandbox',
          subjectKey: { sandboxRuntimeId: input.sandboxAllocation.sandboxRuntimeId },
          endsIn: ['Allocating'],
        },
      ];
    case 'admit-contributor':
    case 'activate':
      return [
        {
          object: 'Volume',
          subjectKey: { storageRef: input.storageRef },
          endsIn: ['Attached'],
          expectedVersion: input.expectedRevision,
          optional: true,
        },
      ];
    case 'release':
      return [
        {
          object: 'Volume',
          subjectKey: { storageRef: input.storageRef },
          endsIn: ['Ready'],
          expectedVersion: input.expectedRevision,
        },
      ];
    case 'mark-unknown':
      return [
        {
          object: 'Volume',
          subjectKey: { storageRef: input.storageRef },
          endsIn: ['Lost'],
          expectedVersion: input.expectedRevision,
          optional: true,
        },
      ];
    case 'purge-pending':
      return [
        {
          object: 'Volume',
          subjectKey: { storageRef: input.storageRef },
          endsIn: ['Deleting', 'Deleted'],
          expectedVersion: input.expectedRevision,
        },
      ];
    case 'purge-settle':
      return [
        {
          object: 'Volume',
          subjectKey: { storageRef: input.storageRef },
          endsIn: input.outcome === 'purged' ? ['Deleted'] : ['Deleting', 'Lost'],
          expectedVersion: input.expectedRevision,
          optional: input.outcome === 'unknown',
        },
      ];
  }
}

function assertHostPlacementCapacityInTx(
  readTx: StorageReadTx,
  coreTx: StorageReadTx | undefined,
  runtimeTargetId: string,
  slotCount: number,
  addingSandboxId: string
): void {
  if (countNonStoppedSandboxesOnHost(readTx, runtimeTargetId) >= slotCount) {
    throw new StorageOperationRefusalError('nanohost_object_set_bound_exceeded', {
      owner: 'Execution',
      check: 'host-slot-full',
      stage: 'execute',
    });
  }
  if (!coreTx) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Execution',
      check: 'volume-capacity-core-tx-missing',
      stage: 'execute',
    });
  }
  const activeDesired = readActiveDesiredObjectsForBudget(coreTx, runtimeTargetId);
  const reserved = readReservedSandboxIdsForBudget(readTx, runtimeTargetId);
  const budgetError = desiredObjectBudgetError(activeDesired, reserved, { addingSandboxId });
  if (budgetError !== null) {
    throw new StorageOperationRefusalError('nanohost_object_set_bound_exceeded', {
      owner: 'Execution',
      check: 'object-budget-full',
      stage: 'execute',
    });
  }
}

function mutateVolumeInTx(
  tx: StorageWriteTx,
  readTx: StorageReadTx,
  coreTx: StorageReadTx | undefined,
  input: WorkerStorageBindingCommand,
  nowIso: string
): void {
  const now = input.now ?? nowIso;

  if (input.kind === 'create' || input.kind === 'create-and-reserve') {
    const deploymentId = requireWorkerStorageIdentity(input.deploymentId, 'deployment');
    const runtimeTargetId = requireWorkerStorageIdentity(input.runtimeTargetId, 'RuntimeTarget');
    const workspaceId = requireWorkerStorageIdentity(input.workspaceId, 'Workspace');
    const storageRef = requireWorkerStorageIdentity(input.storageRef, 'storage');
    const layout = normalizeWorkerStorageLayout(input.layout);
    const target = readTx.get<{ readonly deployment_id: string }>(
      'SELECT deployment_id FROM nanohost_runtime_targets WHERE target_id = ?',
      runtimeTargetId
    );
    if (!target || target.deployment_id !== deploymentId) {
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Worker storage RuntimeTarget is unavailable.'
      );
    }
    let attachHost: OnlineHostSubject | null = null;
    if (input.kind === 'create-and-reserve') {
      const sandboxBindingRef = requireWorkerStorageIdentity(
        input.sandboxBindingRef,
        'Sandbox binding'
      );
      if (input.sandboxAllocation.sandboxBindingRef !== sandboxBindingRef) {
        throw new WorkerStorageBindingError(
          'layout_conflict',
          'Coupled Sandbox allocation binding does not match Volume attachment.'
        );
      }
      attachHost = requireOnlineHostForVolumeInTx(
        readTx,
        runtimeTargetId,
        deploymentId,
        input.sandboxAllocation.originPhysicalEpoch
      );
      if (
        input.hostStoreId !== undefined &&
        input.hostStoreId !== null &&
        input.hostStoreId !== attachHost.receiptStoreId
      ) {
        throw new WorkerStorageBindingError(
          'storage_fenced',
          'Volume host_store_id does not match the current online Host receipt store.'
        );
      }
    }
    const targets: WorkerStorageTarget[] = layout.targets.map(({ target: targetPath }) => ({
      active: true,
      initialized: false,
      target: targetPath,
      volumeRef: workerStorageOpaqueRef('wsv', `${storageRef}\0${targetPath}`),
    }));
    runObjectFactWrite(tx, {
      kind: 'create',
      object: 'Volume',
      ownerModule: 'Execution',
      subjectKey: { storageRef },
      initialState: 'Ready',
      originalKey: `vol-create:${storageRef}`,
      committedAt: now,
      decide: () => ({
        authorized: true,
        data: {
          runtimeTargetId,
          deploymentId,
          workspaceId,
          scopeDigest: workerStorageScopeDigest(workspaceId),
          layoutDigest: workerStorageLayoutDigest(layout),
          layoutFamily: layout.family,
          layoutVersion: layout.version,
          platformOs: layout.platform.os,
          platformArchitecture: layout.platform.architecture,
          ownerUid: layout.uid,
          ownerGid: layout.gid,
          workingDirectory: layout.workingDirectory,
          targetsJson: JSON.stringify(targets),
          // For create-and-reserve, V1 pins host_store_id atomically on first attachment.
          hostStoreId: input.kind === 'create' ? (input.hostStoreId ?? null) : null,
          createdAt: now,
          updatedAt: now,
        },
      }),
    });
    if (input.kind === 'create') return;

    const binding = requireVolumeBindingInTx(readTx, storageRef);
    const authorizedRefs = new Set(input.authorizedContributorRefs);
    const authorizeContributor = (contributor: WorkerStorageContributor) =>
      authorizedRefs.has(contributor.contributorRef);
    const sandboxBindingRef = requireWorkerStorageIdentity(
      input.sandboxBindingRef,
      'Sandbox binding'
    );
    const launchId = requireWorkerStorageIdentity(input.launchId, 'AgentSession');
    const workSlotRef = resolveWorkerStorageWorkSlotRef(binding, input);
    const contributor = prepareWorkerStorageContributor(binding, input, now, 1);
    if (!authorizeContributor(contributor)) {
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Worker storage contributor is not currently authorized.'
      );
    }
    assertHostPlacementCapacityInTx(
      readTx,
      coreTx,
      runtimeTargetId,
      attachHost!.slotCount,
      input.sandboxAllocation.sandboxRuntimeId
    );
    runLifecycleTransition(tx, {
      object: 'Volume',
      ownerModule: 'Execution',
      edgeId: 'V1',
      subjectKey: { storageRef },
      expectedVersion: 1,
      originalKey: `vol-v1:${storageRef}:1:${launchId}`,
      evidence: {
        kind: 'volume-attach',
        storageRef,
        physicalEpoch: attachHost!.physicalEpoch,
        receiptStoreId: attachHost!.receiptStoreId,
        expectedAttachmentGeneration: 0,
      },
      committedAt: now,
      decide: () => ({
        authorized: true,
        patch: {
          attachmentGeneration: 1,
          hostStoreId: attachHost!.receiptStoreId,
          currentWorkSlotRef: workSlotRef,
          currentSandboxBindingRef: sandboxBindingRef,
          updatedAt: now,
        },
      }),
    });
    insertContributorInTx(tx, contributor, launchId);
    createCoupledAllocatingSandboxInTx(tx, runtimeTargetId, input.sandboxAllocation, now);
    return;
  }

  if (input.kind === 'reserve-existing') {
    const binding = requireVolumeBindingInTx(readTx, input.storageRef);
    const authorizedRefs = new Set(input.authorizedContributorRefs);
    const authorizeContributor = (contributor: WorkerStorageContributor) =>
      authorizedRefs.has(contributor.contributorRef);
    assertSelectable(binding, { ...input, authorizeContributor });
    const runtimeTargetId = requireWorkerStorageIdentity(input.runtimeTargetId, 'RuntimeTarget');
    if (binding.runtimeTargetId !== runtimeTargetId) {
      throw new WorkerStorageBindingError(
        'layout_conflict',
        'Worker storage belongs to a different RuntimeTarget.'
      );
    }
    const sandboxBindingRef = requireWorkerStorageIdentity(
      input.sandboxBindingRef,
      'Sandbox binding'
    );
    if (input.sandboxAllocation.sandboxBindingRef !== sandboxBindingRef) {
      throw new WorkerStorageBindingError(
        'layout_conflict',
        'Coupled Sandbox allocation binding does not match Volume attachment.'
      );
    }
    const attachHost = requireOnlineHostForVolumeInTx(
      readTx,
      runtimeTargetId,
      binding.deploymentId,
      input.sandboxAllocation.originPhysicalEpoch
    );
    if (binding.hostStoreId && binding.hostStoreId !== attachHost.receiptStoreId) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Pinned Worker storage belongs to a different Host receipt store.'
      );
    }
    if (binding.attachmentGeneration >= Number.MAX_SAFE_INTEGER) {
      throw new WorkerStorageBindingError(
        'revision_conflict',
        'Worker storage attachment generation is exhausted.'
      );
    }
    const launchId = requireWorkerStorageIdentity(input.launchId, 'AgentSession');
    const generation = binding.attachmentGeneration + 1;
    const workSlotRef = resolveWorkerStorageWorkSlotRef(binding, input);
    const nextLayout = normalizeWorkerStorageLayout(input.layout);
    const { onHost } = input;
    const nextTargets = nextWorkerStorageTargets(binding, onHost, nextLayout);
    const contributor = prepareWorkerStorageContributor(binding, input, now, generation);
    if (!authorizeContributor(contributor)) {
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Worker storage contributor is not currently authorized.'
      );
    }
    assertHostPlacementCapacityInTx(
      readTx,
      coreTx,
      runtimeTargetId,
      attachHost.slotCount,
      input.sandboxAllocation.sandboxRuntimeId
    );
    runLifecycleTransition(tx, {
      object: 'Volume',
      ownerModule: 'Execution',
      edgeId: 'V1',
      subjectKey: { storageRef: binding.storageRef },
      expectedVersion: input.expectedRevision,
      originalKey: `vol-v1:${binding.storageRef}:${input.expectedRevision}:${launchId}`,
      evidence: {
        kind: 'volume-attach',
        storageRef: binding.storageRef,
        physicalEpoch: attachHost.physicalEpoch,
        receiptStoreId: attachHost.receiptStoreId,
        expectedAttachmentGeneration: binding.attachmentGeneration,
        ...(binding.hostStoreId ? { onHost: input.onHost } : {}),
      },
      committedAt: now,
      decide: () => ({
        authorized: true,
        patch: {
          attachmentGeneration: generation,
          ...(!binding.hostStoreId ? { hostStoreId: attachHost.receiptStoreId } : {}),
          layoutDigest: workerStorageLayoutDigest(nextLayout),
          layoutFamily: nextLayout.family,
          layoutVersion: nextLayout.version,
          platformOs: nextLayout.platform.os,
          platformArchitecture: nextLayout.platform.architecture,
          ownerUid: nextLayout.uid,
          ownerGid: nextLayout.gid,
          workingDirectory: nextLayout.workingDirectory,
          targetsJson: JSON.stringify(nextTargets),
          ...(onHost?.targets.length
            ? {
                inspectedGeneration: onHost.attachmentGeneration,
                inspectedLayoutDigest: onHost.layoutDigest,
              }
            : {}),
          currentWorkSlotRef: workSlotRef,
          currentSandboxBindingRef: sandboxBindingRef,
          updatedAt: now,
        },
      }),
    });
    insertContributorInTx(tx, contributor, launchId);
    createCoupledAllocatingSandboxInTx(tx, runtimeTargetId, input.sandboxAllocation, now);
    return;
  }

  if (input.kind === 'admit-contributor') {
    const binding = requireVolumeBindingInTx(readTx, input.storageRef);
    const authorizedRefs = new Set(input.authorizedContributorRefs);
    const authorizeContributor = (contributor: WorkerStorageContributor) =>
      authorizedRefs.has(contributor.contributorRef);
    assertWorkerStorageAdmission(binding, { ...input, authorizeContributor });
    if (binding.layoutDigest !== workerStorageLayoutDigest(input.layout)) {
      throw new WorkerStorageBindingError(
        'layout_conflict',
        'Attached Worker storage cannot change its active target set.'
      );
    }
    if (binding.revision !== input.expectedRevision) throw workerStorageRevisionConflict();
    if (binding.state !== 'attached') {
      throw new WorkerStorageBindingError('occupied', 'Worker storage is not attached.');
    }
    const contributor = prepareWorkerStorageContributor(
      binding,
      input,
      now,
      binding.attachmentGeneration
    );
    if (!authorizeContributor(contributor)) {
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Worker storage contributor is not currently authorized.'
      );
    }
    const existing = readTx.get(
      'SELECT contributor_ref FROM worker_storage_contributors WHERE contributor_ref = ?',
      contributor.contributorRef
    );
    if (existing) return;
    runObjectFactWrite(tx, {
      kind: 'fact',
      object: 'Volume',
      ownerModule: 'Execution',
      subjectKey: { storageRef: binding.storageRef },
      expectedVersion: input.expectedRevision,
      originalKey: `vol-admit:${binding.storageRef}:${input.expectedRevision}:${contributor.contributorRef}`,
      committedAt: now,
      decide: () => ({ authorized: true, patch: { updatedAt: now } }),
    });
    insertContributorInTx(tx, contributor, null);
    return;
  }

  if (input.kind === 'activate') {
    const expectedSandboxRef = requireWorkerStorageIdentity(
      input.sandboxBindingRef,
      'Sandbox binding'
    );
    const binding = requireVolumeBindingInTx(readTx, input.storageRef);
    assertExactWorkerStorageAttachment(
      binding,
      input.expectedRevision,
      input.attachmentGeneration,
      'attached'
    );
    if (binding.currentSandboxBindingRef !== expectedSandboxRef) {
      throw workerStorageRevisionConflict();
    }
    const liveHost = assertRequiredCreateStorageEpochInTx(
      readTx,
      binding,
      input.createOriginPhysicalEpoch
    );
    if (!binding.hostStoreId || binding.hostStoreId !== liveHost.receiptStoreId) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage activation requires a matching Host receipt store pin.'
      );
    }
    const activeSandbox = readTx.get<{
      readonly lifecycle_state: string;
      readonly origin_physical_epoch: string;
    }>(
      `SELECT lifecycle_state, origin_physical_epoch
       FROM sandbox_runtime_records
       WHERE sandbox_binding_ref = ?`,
      expectedSandboxRef
    );
    if (
      !activeSandbox ||
      (activeSandbox.lifecycle_state !== 'allocating' &&
        activeSandbox.lifecycle_state !== 'open') ||
      activeSandbox.origin_physical_epoch !== liveHost.physicalEpoch
    ) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Attached Sandbox is not active on the live Host physical Epoch.'
      );
    }
    const retainedTargets = verifiedInitializedWorkerStorageTargets(binding, input.targets);
    if (JSON.stringify(binding.targets) === JSON.stringify(retainedTargets)) return;
    runObjectFactWrite(tx, {
      kind: 'fact',
      object: 'Volume',
      ownerModule: 'Execution',
      subjectKey: { storageRef: binding.storageRef },
      expectedVersion: input.expectedRevision,
      originalKey: `vol-activate:${binding.storageRef}:${input.expectedRevision}:${binding.attachmentGeneration}`,
      committedAt: now,
      decide: () => ({
        authorized: true,
        patch: {
          targetsJson: JSON.stringify(retainedTargets),
          updatedAt: now,
        },
      }),
    });
    return;
  }

  if (input.kind === 'release') {
    if (!input.cleanupProved) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage cleanup is not proved.'
      );
    }
    const binding = requireVolumeBindingInTx(readTx, input.storageRef);
    if (binding.state !== 'attached') {
      throw new WorkerStorageBindingError('storage_fenced', 'Worker storage is not releasable.');
    }
    assertExactWorkerStorageAttachment(
      binding,
      input.expectedRevision,
      input.attachmentGeneration,
      'attached'
    );
    const liveHost = assertRequiredCreateStorageEpochInTx(
      readTx,
      binding,
      input.createOriginPhysicalEpoch
    );
    const reportedStoreId = input.receiptStoreId ?? liveHost.receiptStoreId;
    if (
      !binding.hostStoreId ||
      binding.hostStoreId !== liveHost.receiptStoreId ||
      reportedStoreId !== binding.hostStoreId
    ) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage release requires a matching Host receipt store.'
      );
    }
    if (binding.currentSandboxBindingRef !== (input.sandboxBindingRef ?? null)) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage Sandbox cleanup proof does not match.'
      );
    }
    const targets = input.initializedTargets
      ? verifiedInitializedWorkerStorageTargets(binding, input.initializedTargets)
      : binding.targets;
    runLifecycleTransition(tx, {
      object: 'Volume',
      ownerModule: 'Execution',
      edgeId: 'V2',
      subjectKey: { storageRef: binding.storageRef },
      expectedVersion: input.expectedRevision,
      originalKey: `vol-v2:${binding.storageRef}:${input.expectedRevision}:${binding.attachmentGeneration}`,
      evidence: {
        kind: 'volume-detach',
        storageRef: binding.storageRef,
        physicalEpoch: liveHost.physicalEpoch,
        receiptStoreId: reportedStoreId,
        attachmentGeneration: input.attachmentGeneration,
        sandboxBindingRef: input.sandboxBindingRef,
      },
      committedAt: now,
      decide: () => ({
        authorized: true,
        patch: {
          writerHold: 0,
          currentWorkSlotRef: null,
          currentSandboxBindingRef: null,
          targetsJson: JSON.stringify(targets),
          updatedAt: now,
        },
      }),
    });
    return;
  }

  if (input.kind === 'mark-unknown') {
    const binding = requireVolumeBindingInTx(readTx, input.storageRef);
    const hostRow = readTx.get<{ readonly lifecycle_state: string }>(
      `SELECT lifecycle_state FROM nanohost_runtime_targets WHERE target_id = ?`,
      binding.runtimeTargetId
    );
    const hostIsFenced = hostRow?.lifecycle_state === 'Fenced';
    if (binding.state === 'unknown') {
      assertExactWorkerStorageAttachment(
        binding,
        input.expectedRevision,
        input.attachmentGeneration,
        'unknown'
      );
      if (
        input.sandboxBindingRef !== undefined &&
        binding.currentSandboxBindingRef !== input.sandboxBindingRef
      ) {
        throw new WorkerStorageBindingError(
          'storage_fenced',
          'Worker storage Sandbox binding does not match.'
        );
      }
      // Terminal Lost is immutable; idempotently accept when caller does not require occupant clear.
      if (
        input.clearOccupant &&
        (binding.currentWorkSlotRef !== null || binding.currentSandboxBindingRef !== null)
      ) {
        throw new WorkerStorageBindingError(
          'storage_fenced',
          'Lost Worker storage is terminal and immutable.'
        );
      }
      return;
    }
    if (binding.state === 'idle') {
      if (binding.revision !== input.expectedRevision) throw workerStorageRevisionConflict();
      const evidence = hostIsFenced
        ? ({
            kind: 'volume-idle-loss',
            cause: 'host-fenced',
            storageRef: binding.storageRef,
          } as const)
        : ({
            kind: 'volume-idle-loss',
            cause: 'definite-loss',
            storageRef: binding.storageRef,
            physicalEpoch: input.physicalEpoch ?? '',
            receiptStoreId: input.receiptStoreId ?? '',
          } as const);
      runLifecycleTransition(tx, {
        object: 'Volume',
        ownerModule: 'Execution',
        edgeId: 'V4',
        subjectKey: { storageRef: binding.storageRef },
        expectedVersion: input.expectedRevision,
        originalKey: `vol-v4:${binding.storageRef}:${input.expectedRevision}`,
        evidence,
        committedAt: now,
        decide: () => ({
          authorized: true,
          patch: {
            deleteLossReason:
              input.deleteLossReason ?? (hostIsFenced ? 'host_fenced' : 'definite_loss'),
            updatedAt: now,
          },
        }),
      });
      return;
    }
    if (binding.state !== 'attached') {
      throw new WorkerStorageBindingError('storage_fenced', 'Worker storage is not attachable.');
    }
    assertExactWorkerStorageAttachment(
      binding,
      input.expectedRevision,
      input.attachmentGeneration,
      'attached'
    );
    if (
      input.sandboxBindingRef !== undefined &&
      binding.currentSandboxBindingRef !== input.sandboxBindingRef
    ) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage Sandbox binding does not match.'
      );
    }
    const attachedEvidence = hostIsFenced
      ? ({
          kind: 'volume-attached-loss',
          cause: 'host-fenced',
          storageRef: binding.storageRef,
          attachmentGeneration: binding.attachmentGeneration,
          sandboxBindingRef: binding.currentSandboxBindingRef ?? '',
        } as const)
      : ({
          kind: 'volume-attached-loss',
          cause: 'definite-loss',
          storageRef: binding.storageRef,
          physicalEpoch: input.physicalEpoch ?? '',
          receiptStoreId: input.receiptStoreId ?? '',
          attachmentGeneration: binding.attachmentGeneration,
          sandboxBindingRef: binding.currentSandboxBindingRef ?? '',
        } as const);
    runLifecycleTransition(tx, {
      object: 'Volume',
      ownerModule: 'Execution',
      edgeId: 'V3',
      subjectKey: { storageRef: binding.storageRef },
      expectedVersion: input.expectedRevision,
      originalKey: `vol-v3:${binding.storageRef}:${input.expectedRevision}:${binding.attachmentGeneration}`,
      evidence: attachedEvidence,
      committedAt: now,
      decide: () => ({
        authorized: true,
        patch: {
          ...(input.clearOccupant
            ? { currentWorkSlotRef: null, currentSandboxBindingRef: null }
            : {}),
          deleteLossReason:
            input.deleteLossReason ?? (hostIsFenced ? 'host_fenced' : 'attachment_lost'),
          updatedAt: now,
        },
      }),
    });
    return;
  }

  if (input.kind === 'purge-pending') {
    const binding = requireVolumeBindingInTx(readTx, input.storageRef);
    if (binding.revision !== input.expectedRevision) throw workerStorageRevisionConflict();
    if (binding.state !== 'idle' || (input.schedulerRows && input.schedulerRows.length > 0)) {
      throw new WorkerStorageBindingError(
        'purge_blocked',
        'Worker storage still has an attachment or surviving reference.'
      );
    }
    const hasHistoryOrPin =
      Boolean(binding.hostStoreId) ||
      binding.attachmentGeneration > 0 ||
      binding.targets.some((t) => t.initialized) ||
      binding.contributors.length > 0;
    if (input.hostless === true && hasHistoryOrPin) {
      throw new WorkerStorageBindingError(
        'purge_blocked',
        'Materialized or previously reserved Worker storage cannot take hostless V6 deletion.'
      );
    }
    const isHostless = !hasHistoryOrPin;
    if (!isHostless && !binding.hostStoreId) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage has prior history without a host_store_id pin and requires recovery inspection.'
      );
    }
    const deleteRequestId =
      input.deleteRequestId ?? `purge:${binding.storageRef}:${binding.revision}`;
    const deleteDeadlineAt =
      input.deleteDeadlineAt ?? new Date(Date.parse(now) + 5 * 60_000).toISOString();
    if (isHostless) {
      runLifecycleTransition(tx, {
        object: 'Volume',
        ownerModule: 'Execution',
        edgeId: 'V6',
        subjectKey: { storageRef: binding.storageRef },
        expectedVersion: input.expectedRevision,
        originalKey: `vol-v6:${binding.storageRef}:${input.expectedRevision}:${deleteRequestId}`,
        requestId: deleteRequestId,
        committedAt: now,
        decide: () => ({
          authorized: true,
          patch: {
            deleteRequestId,
            deleteDeadlineAt: null,
            purgedAt: now,
            updatedAt: now,
          },
        }),
      });
    } else {
      runLifecycleTransition(tx, {
        object: 'Volume',
        ownerModule: 'Execution',
        edgeId: 'V5',
        subjectKey: { storageRef: binding.storageRef },
        expectedVersion: input.expectedRevision,
        originalKey: `vol-v5:${binding.storageRef}:${input.expectedRevision}:${deleteRequestId}`,
        requestId: deleteRequestId,
        committedAt: now,
        decide: () => ({
          authorized: true,
          patch: {
            deleteRequestId,
            deleteDeadlineAt,
            purgedAt: null,
            updatedAt: now,
          },
        }),
      });
    }
    return;
  }

  // input.kind === 'purge-settle'
  const binding = requireVolumeBindingInTx(readTx, input.storageRef);
  if (binding.revision !== input.expectedRevision || binding.state !== 'purge-pending') {
    throw workerStorageRevisionConflict();
  }
  if (input.outcome === 'purged') {
    const proof = input.erasureProof;
    const observedMs =
      proof && typeof proof.observedAt === 'string' ? Date.parse(proof.observedAt) : Number.NaN;
    if (
      !proof ||
      (proof.kind !== 'storage_purge_ack' && proof.kind !== 'erasure_tombstone') ||
      typeof proof.storageRef !== 'string' ||
      proof.storageRef.length === 0 ||
      typeof proof.physicalEpoch !== 'string' ||
      proof.physicalEpoch.length === 0 ||
      typeof proof.receiptStoreId !== 'string' ||
      proof.receiptStoreId.length === 0 ||
      typeof proof.deleteRequestId !== 'string' ||
      proof.deleteRequestId.length === 0 ||
      typeof proof.observedAt !== 'string' ||
      !Number.isFinite(observedMs) ||
      !Number.isSafeInteger(proof.attachmentGeneration) ||
      proof.attachmentGeneration < 0
    ) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Volume erasure requires an authenticated erasure acknowledgement or verified tombstone with a valid observation timestamp.'
      );
    }
    const deadlineMs =
      typeof binding.deleteDeadlineAt === 'string'
        ? Date.parse(binding.deleteDeadlineAt)
        : Number.NaN;
    if (!Number.isFinite(deadlineMs) || observedMs > deadlineMs) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Volume erasure proof arrived after the original delete deadline expired.'
      );
    }
    const liveHost = assertOnlineHostForPurgeProofInTx(readTx, binding, proof.physicalEpoch);
    if (
      !binding.hostStoreId ||
      binding.hostStoreId !== liveHost.receiptStoreId ||
      proof.storageRef !== binding.storageRef ||
      proof.receiptStoreId !== binding.hostStoreId ||
      proof.attachmentGeneration !== binding.attachmentGeneration ||
      !binding.deleteRequestId ||
      proof.deleteRequestId !== binding.deleteRequestId
    ) {
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Volume erasure requires matching pinned Host store, Epoch, generation, and original delete request.'
      );
    }
    runLifecycleTransition(tx, {
      object: 'Volume',
      ownerModule: 'Execution',
      edgeId: 'V7',
      subjectKey: { storageRef: binding.storageRef },
      expectedVersion: input.expectedRevision,
      originalKey: `vol-v7:${binding.storageRef}:${input.expectedRevision}:${proof.deleteRequestId}`,
      requestId: input.settlementRequestId ?? proof.deleteRequestId,
      evidence: {
        kind: 'volume-erased',
        proofKind: proof.kind,
        storageRef: proof.storageRef,
        physicalEpoch: proof.physicalEpoch,
        receiptStoreId: proof.receiptStoreId,
        attachmentGeneration: proof.attachmentGeneration,
        deleteRequestId: proof.deleteRequestId,
        observedAt: proof.observedAt,
      },
      committedAt: now,
      decide: () => ({
        authorized: true,
        patch: {
          purgedAt: now,
          updatedAt: now,
        },
      }),
    });
  } else if (input.outcome === 'retained') {
    const liveHost = assertRequiredCreateStorageEpochInTx(readTx, binding, input.physicalEpoch);
    const v8RequestId = input.settlementRequestId ?? binding.deleteRequestId ?? undefined;
    runLifecycleTransition(tx, {
      object: 'Volume',
      ownerModule: 'Execution',
      edgeId: 'V8',
      subjectKey: { storageRef: binding.storageRef },
      expectedVersion: input.expectedRevision,
      originalKey: `vol-v8:${binding.storageRef}:${input.expectedRevision}:${v8RequestId ?? 'v8'}`,
      ...(v8RequestId ? { requestId: v8RequestId } : {}),
      evidence: {
        kind: 'volume-delete-loss',
        cause: 'permanent-error-or-mismatch',
        storageRef: binding.storageRef,
        physicalEpoch: liveHost.physicalEpoch,
        deleteRequestId: input.deleteRequestId ?? binding.deleteRequestId ?? '',
      },
      committedAt: now,
      decide: () => ({
        authorized: true,
        patch: {
          purgedAt: null,
          deleteLossReason: 'erase_retained',
          updatedAt: now,
        },
      }),
    });
  } else {
    // outcome === 'unknown': only transition Deleting -> Lost when Host is Fenced or delete deadline elapsed.
    const hostRow = readTx.get<{ readonly lifecycle_state: string }>(
      `SELECT lifecycle_state FROM nanohost_runtime_targets WHERE target_id = ?`,
      binding.runtimeTargetId
    );
    const hostIsFenced = hostRow?.lifecycle_state === 'Fenced';
    const deadlineElapsed =
      binding.deleteDeadlineAt != null && Date.parse(now) >= Date.parse(binding.deleteDeadlineAt);
    if (!hostIsFenced && !deadlineElapsed) {
      // Transient uncertainty within delete bound keeps Deleting unchanged (no write).
      return;
    }
    const v8RequestId = input.settlementRequestId ?? binding.deleteRequestId ?? undefined;
    runLifecycleTransition(tx, {
      object: 'Volume',
      ownerModule: 'Execution',
      edgeId: 'V8',
      subjectKey: { storageRef: binding.storageRef },
      expectedVersion: input.expectedRevision,
      originalKey: `vol-v8:${binding.storageRef}:${input.expectedRevision}:${v8RequestId ?? 'v8'}`,
      ...(v8RequestId ? { requestId: v8RequestId } : {}),
      evidence: hostIsFenced
        ? {
            kind: 'volume-delete-loss',
            cause: 'host-fenced',
            storageRef: binding.storageRef,
          }
        : {
            kind: 'volume-delete-loss',
            cause: 'deadline-expired',
            storageRef: binding.storageRef,
            deleteRequestId: binding.deleteRequestId ?? '',
          },
      committedAt: now,
      decide: () => ({
        authorized: true,
        patch: {
          purgedAt: null,
          deleteLossReason: hostIsFenced ? 'host_fenced' : 'unresolved_cleanup',
          updatedAt: now,
        },
      }),
    });
  }
}

function listRemainingVolumesInTx(tx: StorageReadTx, workspaceId: string): WorkerStorageBinding[] {
  return tx
    .all<WorkerStorageBindingRow>(
      `SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings
       WHERE workspace_id = ? AND state <> 'purged'
       ORDER BY created_at, storage_ref`,
      workspaceId
    )
    .map((row) =>
      projectWorkerStorageBindingRow(
        row,
        tx.all<WorkerStorageContributorRow>(
          `SELECT * FROM worker_storage_contributors
           WHERE storage_ref = ? ORDER BY attachment_generation`,
          row.storage_ref
        )
      )
    );
}

const VALID_COMMAND_KINDS = new Set<WorkerStorageBindingCommand['kind']>([
  'create',
  'create-and-reserve',
  'reserve-existing',
  'admit-contributor',
  'activate',
  'release',
  'mark-unknown',
  'purge-pending',
  'purge-settle',
]);

/** Sealed Execution operations for Volume (`worker_storage_bindings`) on `nanohost.sqlite`. */
export const workerStorageBindingStorageOperations = defineOwnerStorageOperations('Execution', {
  get: {
    kind: 'read',
    op: 'execution.volume.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): { readonly storageRef: string } => {
      const obj = assertObject(payload, 'execution.volume.get');
      return { storageRef: assertNonEmptyString(obj.storageRef, 'storageRef') };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkerStorageBinding | null =>
      value as WorkerStorageBinding | null,
    handler: (ctx, p: { readonly storageRef: string }): WorkerStorageBinding | null =>
      readVolumeBindingInTx(ctx.tx, p.storageRef),
  },

  getForSandbox: {
    kind: 'read',
    op: 'execution.volume.get-for-sandbox',
    families: ['nanohost'],
    validateInput: (payload: unknown): { readonly sandboxBindingRef: string } => {
      const obj = assertObject(payload, 'execution.volume.get-for-sandbox');
      return {
        sandboxBindingRef: assertNonEmptyString(obj.sandboxBindingRef, 'sandboxBindingRef'),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkerStorageBinding | null =>
      value as WorkerStorageBinding | null,
    handler: (ctx, p: { readonly sandboxBindingRef: string }): WorkerStorageBinding | null => {
      const row = ctx.tx.get<WorkerStorageBindingRow>(
        'SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings WHERE current_sandbox_binding_ref = ?',
        p.sandboxBindingRef
      );
      if (!row) return null;
      const contributorRows = ctx.tx.all<WorkerStorageContributorRow>(
        `SELECT * FROM worker_storage_contributors
         WHERE storage_ref = ? ORDER BY attachment_generation`,
        row.storage_ref
      );
      return projectWorkerStorageBindingRow(row, contributorRows);
    },
  },

  list: {
    kind: 'read',
    op: 'execution.volume.list',
    families: ['nanohost'],
    validateInput: (payload: unknown): { readonly workspaceId: string } => {
      const obj = assertObject(payload, 'execution.volume.list');
      return { workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId') };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkerStorageBinding[] => value as WorkerStorageBinding[],
    handler: (ctx, p: { readonly workspaceId: string }): WorkerStorageBinding[] => {
      return listRemainingVolumesInTx(ctx.tx, p.workspaceId);
    },
  },

  listOfDeletedWorkspaces: {
    kind: 'read',
    op: 'execution.volume.list-of-deleted-workspaces',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (payload: unknown): { readonly workspaceId?: string } => {
      const obj = assertObject(payload, 'execution.volume.list-of-deleted-workspaces');
      return obj.workspaceId === undefined
        ? {}
        : { workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId') };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkerStorageBinding[] => value as WorkerStorageBinding[],
    handler: (ctx, p: { readonly workspaceId?: string }): WorkerStorageBinding[] => {
      const { ownerTx } = ctx;
      // Without this view no Host store was ever created, so no Worker had a storage.
      if (!ownerTx) return [];
      const workspaceIds = ownerTx.all<{ readonly workspace_id: string }>(
        `SELECT DISTINCT workspace_id FROM worker_storage_bindings WHERE state <> 'purged'`
      );
      return workspaceIds
        .filter(
          ({ workspace_id }) =>
            (p.workspaceId === undefined || workspace_id === p.workspaceId) &&
            ctx.tx.get(
              `SELECT 1 FROM workspace_registry
               WHERE workspace_id = ? AND lifecycle_state = 'deleted'`,
              workspace_id
            ) !== undefined
        )
        .flatMap(({ workspace_id }) => listRemainingVolumesInTx(ownerTx, workspace_id));
    },
  },

  getMany: {
    kind: 'read',
    op: 'execution.volume.get-many',
    families: ['nanohost'],
    validateInput: (payload: unknown): { readonly storageRefs: readonly string[] } => {
      const obj = assertObject(payload, 'execution.volume.get-many');
      if (!Array.isArray(obj.storageRefs) || obj.storageRefs.length > 256) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'storageRefs',
          stage: 'validate',
        });
      }
      const storageRefs = obj.storageRefs.map((ref) => assertNonEmptyString(ref, 'storageRef'));
      return { storageRefs };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): (WorkerStorageBinding | null)[] =>
      value as (WorkerStorageBinding | null)[],
    handler: (
      ctx,
      p: { readonly storageRefs: readonly string[] }
    ): (WorkerStorageBinding | null)[] =>
      p.storageRefs.map((storageRef) => readVolumeBindingInTx(ctx.tx, storageRef)),
  },

  findPurgeCommitByRequest: {
    kind: 'read',
    op: 'execution.volume.find-purge-commit-by-request',
    families: ['nanohost'],
    validateInput: (
      payload: unknown
    ): { readonly storageRef: string; readonly requestId: string } => {
      const obj = assertObject(payload, 'execution.volume.find-purge-commit-by-request');
      return {
        storageRef: assertNonEmptyString(obj.storageRef, 'storageRef'),
        requestId: assertNonEmptyString(obj.requestId, 'requestId'),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) =>
      value as {
        readonly binding: WorkerStorageBinding | null;
        readonly matchedByBindingDeleteRequest: boolean;
        readonly matchedCommit: {
          readonly edgeId: string;
          readonly originalKey: string;
          readonly committedState: string;
          readonly committedAt: string;
        } | null;
      },
    handler: (
      ctx,
      p: { readonly storageRef: string; readonly requestId: string }
    ): {
      readonly binding: WorkerStorageBinding | null;
      readonly matchedByBindingDeleteRequest: boolean;
      readonly matchedCommit: {
        readonly edgeId: string;
        readonly originalKey: string;
        readonly committedState: string;
        readonly committedAt: string;
      } | null;
    } => {
      const binding = readVolumeBindingInTx(ctx.tx, p.storageRef);
      const commits = ctx.tx.all<{
        readonly edge_id: string | null;
        readonly original_key: string;
        readonly committed_state: string;
        readonly committed_at: string;
      }>(
        `SELECT edge_id, original_key, committed_state, committed_at
         FROM lifecycle_original_commits
         WHERE owner_module = 'Execution'
           AND object_name = 'Volume'
           AND edge_id IN ('V5', 'V6', 'V7', 'V8')
           AND request_id = ?`,
        p.requestId
      );
      const prefixes = [
        `vol-v5:${p.storageRef}:`,
        `vol-v6:${p.storageRef}:`,
        `vol-v7:${p.storageRef}:`,
        `vol-v8:${p.storageRef}:`,
      ];
      const match = commits.find(
        (row) =>
          row.edge_id !== null && prefixes.some((prefix) => row.original_key.startsWith(prefix))
      );
      return {
        binding,
        matchedByBindingDeleteRequest: binding !== null && binding.deleteRequestId === p.requestId,
        matchedCommit:
          match && match.edge_id !== null
            ? {
                edgeId: match.edge_id,
                originalKey: match.original_key,
                committedState: match.committed_state,
                committedAt: match.committed_at,
              }
            : null,
      };
    },
  },

  select: {
    kind: 'read',
    op: 'execution.volume.select',
    families: ['nanohost'],
    validateInput: (
      payload: unknown
    ): {
      readonly adjudicatedThreadIds?: readonly string[] | undefined;
      readonly expectedRevision: number;
      readonly goalId?: string | null | undefined;
      readonly purpose: 'work' | 'independent-review';
      readonly responsibleUserId: string;
      readonly storageRef: string;
      readonly taskId?: string | null | undefined;
      readonly threadId: string;
      readonly workspaceId: string;
    } => {
      const obj = assertObject(payload, 'execution.volume.select');
      const expectedRevision = obj.expectedRevision;
      if (
        typeof expectedRevision !== 'number' ||
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 1
      ) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'expectedRevision',
          stage: 'validate',
        });
      }
      const purpose = obj.purpose;
      if (purpose !== 'work' && purpose !== 'independent-review') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'purpose',
          stage: 'validate',
        });
      }
      const adjudicatedThreadIds = Array.isArray(obj.adjudicatedThreadIds)
        ? obj.adjudicatedThreadIds.map((id) => assertNonEmptyString(id, 'adjudicatedThreadId'))
        : undefined;
      return {
        ...(adjudicatedThreadIds !== undefined ? { adjudicatedThreadIds } : {}),
        expectedRevision,
        goalId: typeof obj.goalId === 'string' ? obj.goalId : null,
        purpose,
        responsibleUserId: assertNonEmptyString(obj.responsibleUserId, 'responsibleUserId'),
        storageRef: assertNonEmptyString(obj.storageRef, 'storageRef'),
        taskId: typeof obj.taskId === 'string' ? obj.taskId : null,
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (
      value: unknown
    ): {
      readonly binding: WorkerStorageBinding;
      readonly refusal: {
        readonly code: WorkerStorageBindingErrorCode;
        readonly message: string;
      } | null;
    } | null =>
      value as {
        readonly binding: WorkerStorageBinding;
        readonly refusal: {
          readonly code: WorkerStorageBindingErrorCode;
          readonly message: string;
        } | null;
      } | null,
    handler: (
      ctx,
      p: {
        readonly adjudicatedThreadIds?: readonly string[];
        readonly expectedRevision: number;
        readonly goalId: string | null;
        readonly purpose: 'work' | 'independent-review';
        readonly responsibleUserId: string;
        readonly storageRef: string;
        readonly taskId: string | null;
        readonly threadId: string;
        readonly workspaceId: string;
      }
    ) => {
      const binding = readVolumeBindingInTx(ctx.tx, p.storageRef);
      if (!binding || binding.workspaceId !== p.workspaceId || binding.state === 'purged') {
        return null;
      }
      const sameAudience = (contributor: WorkerStorageContributor) =>
        contributor.workspaceId === p.workspaceId &&
        contributor.responsibleUserId === p.responsibleUserId;
      if (!binding.contributors.every(sameAudience)) return null;
      try {
        assertSelectable(binding, {
          ...p,
          layout: binding.layout,
          authorizeContributor: sameAudience,
        });
        return { binding, refusal: null };
      } catch (error) {
        if (!(error instanceof WorkerStorageBindingError)) throw error;
        return { binding, refusal: { code: error.code, message: error.message } };
      }
    },
  },

  residentGroup: {
    kind: 'read',
    op: 'execution.volume.resident-group',
    families: ['nanohost'],
    validateInput: (
      payload: unknown
    ): { readonly workspaceId: string; readonly threadId: string } => {
      const obj = assertObject(payload, 'execution.volume.resident-group');
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) =>
      value as {
        readonly selected: {
          readonly sandboxBindingRef: string;
          readonly sandboxRuntimeId: string;
          readonly threadId: string;
          readonly turnId: string | null;
        };
        readonly memberRows: readonly {
          readonly workspaceId: string;
          readonly threadId: string;
          readonly turnId: string | null;
        }[];
        readonly binding: WorkerStorageBinding | null;
      } | null,
    handler: (ctx, p: { readonly workspaceId: string; readonly threadId: string }) => {
      const selectedRows = ctx.tx.all<{
        readonly threadId: string;
        readonly turnId: string | null;
        readonly sandboxRuntimeId: string;
        readonly sandboxBindingRef: string;
      }>(
        `SELECT b.thread_id AS threadId, b.occupied_turn_id AS turnId,
                s.sandbox_runtime_id AS sandboxRuntimeId,
                s.sandbox_binding_ref AS sandboxBindingRef
         FROM harness_residency b
         JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
         JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
         WHERE b.workspace_id = ? AND b.thread_id = ? AND b.participant_state = 'claimed'`,
        p.workspaceId,
        p.threadId
      );
      if (selectedRows.length !== 1) return null;
      const selected = selectedRows[0]!;
      const memberRows = ctx.tx.all<{
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string | null;
      }>(
        `SELECT b.workspace_id AS workspaceId, b.thread_id AS threadId,
                b.occupied_turn_id AS turnId
         FROM harness_residency b
         JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
         WHERE h.sandbox_runtime_id = ? AND b.participant_state IS NOT NULL
         ORDER BY b.thread_id, b.harness_handle_id`,
        selected.sandboxRuntimeId
      );
      const bindingRow = ctx.tx.get<WorkerStorageBindingRow>(
        'SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings WHERE current_sandbox_binding_ref = ?',
        selected.sandboxBindingRef
      );
      const binding = bindingRow
        ? projectWorkerStorageBindingRow(
            bindingRow,
            ctx.tx.all<WorkerStorageContributorRow>(
              `SELECT * FROM worker_storage_contributors
               WHERE storage_ref = ? ORDER BY attachment_generation`,
              bindingRow.storage_ref
            )
          )
        : null;
      return { selected, memberRows, binding };
    },
  },

  mutate: {
    kind: 'write',
    op: 'execution.volume.mutate',
    families: ['nanohost'],
    readsCore: true,
    lifecycleObjects: ['Volume', 'Sandbox'],
    effects: volumeMutationEffects,
    validateInput: (payload: unknown): WorkerStorageBindingCommand => {
      const obj = assertObject(payload, 'execution.volume.mutate');
      const kind = assertNonEmptyString(obj.kind, 'kind') as WorkerStorageBindingCommand['kind'];
      if (!VALID_COMMAND_KINDS.has(kind)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'kind',
          stage: 'validate',
        });
      }
      assertNonEmptyString(obj.storageRef, 'storageRef');
      if (kind === 'create-and-reserve' || kind === 'reserve-existing') {
        const sandboxBindingRef = assertNonEmptyString(obj.sandboxBindingRef, 'sandboxBindingRef');
        const alloc = assertObject(obj.sandboxAllocation, 'sandboxAllocation');
        assertNonEmptyString(alloc.sandboxRuntimeId, 'sandboxAllocation.sandboxRuntimeId');
        const allocBindingRef = assertNonEmptyString(
          alloc.sandboxBindingRef,
          'sandboxAllocation.sandboxBindingRef'
        );
        assertNonEmptyString(
          alloc.sandboxIntegrationBindingRef,
          'sandboxAllocation.sandboxIntegrationBindingRef'
        );
        assertNonEmptyString(
          alloc.sandboxCompatibilityKey,
          'sandboxAllocation.sandboxCompatibilityKey'
        );
        assertNonEmptyString(alloc.originPhysicalEpoch, 'sandboxAllocation.originPhysicalEpoch');
        assertNonEmptyString(alloc.imageDigest, 'sandboxAllocation.imageDigest');
        assertNonEmptyString(alloc.createRequestId, 'sandboxAllocation.createRequestId');
        assertNonEmptyString(alloc.allocDeadlineAt, 'sandboxAllocation.allocDeadlineAt');
        if (
          typeof alloc.maxActiveTurns !== 'number' ||
          !Number.isInteger(alloc.maxActiveTurns) ||
          alloc.maxActiveTurns <= 0
        ) {
          throw new StorageOperationRefusalError('invalid_request', {
            owner: 'Execution',
            check: 'sandboxAllocation.maxActiveTurns',
            stage: 'validate',
          });
        }
        if (allocBindingRef !== sandboxBindingRef) {
          throw new StorageOperationRefusalError('invalid_request', {
            owner: 'Execution',
            check: 'sandbox-allocation-binding',
            stage: 'validate',
          });
        }
      }
      return obj as unknown as WorkerStorageBindingCommand;
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkerStorageBinding => value as WorkerStorageBinding,
    answer: {
      requested: (_ctx, input: WorkerStorageBindingCommand) => input.storageRef,
      key: (binding: WorkerStorageBinding) => binding.storageRef,
      project: (tx, input: WorkerStorageBindingCommand): WorkerStorageBinding => {
        const stored = readVolumeBindingInTx(tx, input.storageRef);
        if (!stored) {
          throw new StorageOperationRefusalError('worker_storage_not_found', {
            owner: 'Execution',
            check: 'volume-project',
            stage: 'execute',
          });
        }
        return stored;
      },
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: WorkerStorageBindingCommand): void => {
      try {
        mutateVolumeInTx(ctx.tx, ctx.readTx, ctx.coreTx, input, ctx.now);
      } catch (error) {
        if (error instanceof StorageOperationRefusalError) throw error;
        if (error instanceof WorkerStorageBindingError) {
          mapBindingErrorToRefusal(error, `volume-${input.kind}`);
        }
        throw error;
      }
    },
  },

  settleExpiredPurges: {
    kind: 'write',
    op: 'execution.volume.settle-expired-purges',
    families: ['nanohost'],
    readsCore: true,
    lifecycleObjects: ['Volume'],
    effects: (readCtx, input: SettleExpiredPurgesInput): readonly LifecycleEffect[] =>
      selectPurgeSettlementCandidates(readCtx.tx, readCtx.coreTx, input).map((candidate) => ({
        object: 'Volume' as const,
        subjectKey: { storageRef: candidate.binding.storageRef },
        endsIn: candidate.action === 'v7' ? (['Deleted'] as const) : (['Lost'] as const),
        expectedVersion: candidate.binding.revision,
      })),
    validateInput: (payload: unknown): SettleExpiredPurgesInput => {
      const obj = assertObject(payload ?? {}, 'execution.volume.settle-expired-purges');
      let storageRef: string | undefined;
      if (obj.storageRef !== undefined) {
        storageRef = assertNonEmptyString(obj.storageRef, 'storageRef');
      }
      const now =
        obj.now !== undefined ? assertNonEmptyString(obj.now, 'now') : new Date().toISOString();
      if (!Number.isFinite(Date.parse(now))) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'now',
          stage: 'validate',
        });
      }
      const settleTimelyBeforeDeadline = obj.settleTimelyBeforeDeadline === true;
      return {
        ...(storageRef !== undefined ? { storageRef } : {}),
        now,
        settleTimelyBeforeDeadline,
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): SettleExpiredWorkerStoragePurgesResult =>
      value as SettleExpiredWorkerStoragePurgesResult,
    answer: {
      requested: (_ctx, input: SettleExpiredPurgesInput) => input.storageRef ?? '*',
      key: (value: SettleExpiredWorkerStoragePurgesResult) => value.scopeKey,
      project: (
        tx: StorageReadTx,
        input: SettleExpiredPurgesInput
      ): SettleExpiredWorkerStoragePurgesResult => {
        const settledRows = input.storageRef
          ? tx.all<{
              readonly storage_ref: string;
              readonly state: 'purged' | 'unknown';
              readonly revision: number;
              readonly delete_loss_reason: string | null;
            }>(
              `SELECT storage_ref, state, revision, delete_loss_reason
               FROM worker_storage_bindings
               WHERE storage_ref = ? AND state IN ('purged', 'unknown') AND updated_at = ?`,
              input.storageRef,
              input.now
            )
          : tx.all<{
              readonly storage_ref: string;
              readonly state: 'purged' | 'unknown';
              readonly revision: number;
              readonly delete_loss_reason: string | null;
            }>(
              `SELECT storage_ref, state, revision, delete_loss_reason
               FROM worker_storage_bindings
               WHERE state IN ('purged', 'unknown') AND updated_at = ?
               ORDER BY storage_ref ASC`,
              input.now
            );
        // One timer waits for all Volumes, so the answer about one Volume names the next limit of any.
        const nextRow = tx.get<{ readonly delete_deadline_at: string | null }>(
          `SELECT MIN(delete_deadline_at) AS delete_deadline_at FROM worker_storage_bindings
           WHERE state = 'purge-pending' AND delete_deadline_at IS NOT NULL`
        );
        return {
          scopeKey: input.storageRef ?? '*',
          settled: settledRows.map((row) => ({
            storageRef: row.storage_ref,
            state: row.state,
            revision: row.revision,
            deleteLossReason: row.delete_loss_reason ?? null,
          })),
          nextDeadlineAt: nextRow?.delete_deadline_at ?? null,
        };
      },
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: SettleExpiredPurgesInput): void => {
      const candidates = selectPurgeSettlementCandidates(ctx.readTx, ctx.coreTx, input);
      for (const candidate of candidates) {
        const { binding } = candidate;
        if (candidate.action === 'v7') {
          const { proof } = candidate;
          runLifecycleTransition(ctx.tx, {
            object: 'Volume',
            ownerModule: 'Execution',
            edgeId: 'V7',
            subjectKey: { storageRef: binding.storageRef },
            expectedVersion: binding.revision,
            originalKey: `vol-v7:${binding.storageRef}:${binding.revision}:${proof.deleteRequestId}`,
            requestId: proof.deleteRequestId,
            evidence: {
              kind: 'volume-erased',
              proofKind: proof.kind,
              storageRef: proof.storageRef,
              physicalEpoch: proof.physicalEpoch,
              receiptStoreId: proof.receiptStoreId,
              attachmentGeneration: proof.attachmentGeneration,
              deleteRequestId: proof.deleteRequestId,
              observedAt: proof.observedAt,
            },
            committedAt: input.now,
            decide: () => ({
              authorized: true,
              patch: {
                purgedAt: input.now,
                updatedAt: input.now,
              },
            }),
          });
        } else {
          const v8RequestId = binding.deleteRequestId ?? undefined;
          runLifecycleTransition(ctx.tx, {
            object: 'Volume',
            ownerModule: 'Execution',
            edgeId: 'V8',
            subjectKey: { storageRef: binding.storageRef },
            expectedVersion: binding.revision,
            originalKey: `vol-v8:${binding.storageRef}:${binding.revision}:${v8RequestId ?? 'v8'}`,
            ...(v8RequestId ? { requestId: v8RequestId } : {}),
            evidence:
              candidate.lossCause === 'host-fenced'
                ? {
                    kind: 'volume-delete-loss',
                    cause: 'host-fenced',
                    storageRef: binding.storageRef,
                  }
                : {
                    kind: 'volume-delete-loss',
                    cause: 'deadline-expired',
                    storageRef: binding.storageRef,
                    deleteRequestId: binding.deleteRequestId ?? '',
                  },
            committedAt: input.now,
            decide: () => ({
              authorized: true,
              patch: {
                purgedAt: null,
                deleteLossReason:
                  candidate.lossCause === 'host-fenced' ? 'host_fenced' : 'unresolved_cleanup',
                updatedAt: input.now,
              },
            }),
          });
        }
      }
    },
  },
});

interface SettleExpiredPurgesInput {
  readonly storageRef?: string | undefined;
  readonly now: string;
  readonly settleTimelyBeforeDeadline: boolean;
}

type PurgeSettlementCandidate =
  | {
      readonly action: 'v7';
      readonly binding: WorkerStorageBinding;
      readonly proof: VolumeErasureProofInput;
    }
  | {
      readonly action: 'v8';
      readonly binding: WorkerStorageBinding;
      readonly lossCause: 'host-fenced' | 'deadline-expired';
    };

function readTimelyDurablePurgeProofInTx(
  readTx: StorageReadTx,
  coreTx: StorageReadTx | undefined,
  binding: WorkerStorageBinding
): VolumeErasureProofInput | null {
  if (
    !coreTx ||
    binding.state !== 'purge-pending' ||
    !binding.deleteRequestId ||
    !binding.deleteDeadlineAt ||
    !binding.hostStoreId
  ) {
    return null;
  }
  const deadlineMs = Date.parse(binding.deleteDeadlineAt);
  if (!Number.isFinite(deadlineMs)) return null;
  const host = onlineHostSubject(readTx, binding.runtimeTargetId, binding.deploymentId);
  if (!host || host.receiptStoreId !== binding.hostStoreId) return null;
  const objectId = workerEnvironmentEffectRequestId(binding.deleteRequestId, 'storage.purge');
  const desired = coreTx.get<{
    readonly spec_json: string;
    readonly last_observed_epoch: string | null;
    readonly last_status_json: string | null;
    readonly settled_at: string | null;
    readonly updated_at: string;
  }>(
    `SELECT spec_json, last_observed_epoch, last_status_json, settled_at, updated_at
     FROM host_desired_objects
     WHERE target_id = ? AND object_id = ? AND kind = 'storage'`,
    binding.runtimeTargetId,
    objectId
  );
  if (
    !desired ||
    !desired.last_status_json ||
    !desired.last_observed_epoch ||
    !isAdmittedPhysicalEpoch(
      readTx,
      binding.deploymentId,
      binding.runtimeTargetId,
      desired.last_observed_epoch
    )
  ) {
    return null;
  }
  const observedAt = desired.settled_at ?? desired.updated_at;
  const observedMs = Date.parse(observedAt);
  if (!Number.isFinite(observedMs) || observedMs > deadlineMs) return null;
  let spec: Record<string, unknown>;
  let status: Record<string, unknown>;
  try {
    spec = JSON.parse(desired.spec_json) as Record<string, unknown>;
    status = JSON.parse(desired.last_status_json) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (
    spec.operation !== 'purge' ||
    spec.storageRef !== binding.storageRef ||
    spec.attachmentGeneration !== binding.attachmentGeneration
  ) {
    return null;
  }
  const result =
    status.phase === 'succeeded' &&
    status.result &&
    typeof status.result === 'object' &&
    !Array.isArray(status.result)
      ? (status.result as Record<string, unknown>)
      : null;
  if (!result || result.state !== 'purged' || result.storageRef !== binding.storageRef) {
    return null;
  }
  return {
    kind: 'storage_purge_ack',
    storageRef: binding.storageRef,
    attachmentGeneration: binding.attachmentGeneration,
    deleteRequestId: binding.deleteRequestId,
    physicalEpoch: desired.last_observed_epoch,
    receiptStoreId: binding.hostStoreId,
    observedAt,
  };
}

function selectPurgeSettlementCandidates(
  readTx: StorageReadTx,
  coreTx: StorageReadTx | undefined,
  input: SettleExpiredPurgesInput
): PurgeSettlementCandidate[] {
  const nowMs = Date.parse(input.now);
  const rows = input.storageRef
    ? readTx.all<WorkerStorageBindingRow>(
        `SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings
         WHERE storage_ref = ? AND state = 'purge-pending'`,
        input.storageRef
      )
    : readTx.all<WorkerStorageBindingRow>(
        `SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings
         WHERE state = 'purge-pending'
         ORDER BY delete_deadline_at ASC, storage_ref ASC`
      );
  const candidates: PurgeSettlementCandidate[] = [];
  for (const row of rows) {
    const binding = readVolumeBindingInTx(readTx, row.storage_ref);
    if (!binding || binding.state !== 'purge-pending') continue;
    const hostRow = readTx.get<{ readonly lifecycle_state: string }>(
      `SELECT lifecycle_state FROM nanohost_runtime_targets WHERE target_id = ?`,
      binding.runtimeTargetId
    );
    const hostIsFenced = hostRow?.lifecycle_state === 'Fenced';
    const deadlineMs =
      typeof binding.deleteDeadlineAt === 'string'
        ? Date.parse(binding.deleteDeadlineAt)
        : Number.NaN;
    const deadlineElapsed = Number.isFinite(deadlineMs) && deadlineMs <= nowMs;
    const timelyProof = readTimelyDurablePurgeProofInTx(readTx, coreTx, binding);
    if (timelyProof && (deadlineElapsed || input.settleTimelyBeforeDeadline)) {
      candidates.push({ action: 'v7', binding, proof: timelyProof });
      continue;
    }
    if (hostIsFenced) {
      candidates.push({ action: 'v8', binding, lossCause: 'host-fenced' });
      continue;
    }
    if (deadlineElapsed) {
      candidates.push({ action: 'v8', binding, lossCause: 'deadline-expired' });
    }
  }
  return candidates;
}

/** Sealed operation tokens for Volume storage. */
export const workerStorageBindingStorageOps = workerStorageBindingStorageOperations.ops;

// ---------------------------------------------------------------------------
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ---------------------------------------------------------------------------

/** Reads one exact Volume binding off-Main. */
export async function readWorkerStorageBindingOffMain(
  dataRoot: string,
  storageRef: string,
  signal?: AbortSignal
): Promise<WorkerStorageBinding | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerStorageBindingStorageOps.get,
    { storageRef },
    { signal }
  );
}

/** Reads the sole Volume binding currently attached to one Sandbox binding off-Main. */
export async function readWorkerStorageBindingForSandboxOffMain(
  dataRoot: string,
  sandboxBindingRef: string
): Promise<WorkerStorageBinding | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerStorageBindingStorageOps.getForSandbox,
    { sandboxBindingRef }
  );
}

/** Lists non-purged Volume bindings for one Workspace off-Main. */
export async function listWorkerStorageBindingsOffMain(
  dataRoot: string,
  workspaceId: string
): Promise<WorkerStorageBinding[]> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerStorageBindingStorageOps.list,
    { workspaceId }
  );
}

/** Reads multiple Volume bindings by storageRef in order off-Main. */
export async function readWorkerStorageBindingsByRefsOffMain(
  dataRoot: string,
  storageRefs: readonly string[],
  signal?: AbortSignal
): Promise<(WorkerStorageBinding | null)[]> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerStorageBindingStorageOps.getMany,
    { storageRefs },
    { signal }
  );
}

/** Evaluates explicit Volume selection for one Workspace and User off-Main. */
export async function selectWorkerStorageBindingOffMain(
  dataRoot: string,
  input: {
    readonly adjudicatedThreadIds?: readonly string[] | undefined;
    readonly expectedRevision: number;
    readonly goalId?: string | null | undefined;
    readonly purpose: 'work' | 'independent-review';
    readonly responsibleUserId: string;
    readonly storageRef: string;
    readonly taskId?: string | null | undefined;
    readonly threadId: string;
    readonly workspaceId: string;
  }
): Promise<{
  readonly binding: WorkerStorageBinding;
  readonly refusal: {
    readonly code: WorkerStorageBindingErrorCode;
    readonly message: string;
  } | null;
} | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerStorageBindingStorageOps.select,
    input
  );
}

/** Reads the resident Sandbox sharing group and attached Volume for one Thread off-Main. */
export async function readWorkerEnvironmentGroupOffMain(
  dataRoot: string,
  input: { readonly workspaceId: string; readonly threadId: string }
): Promise<{
  readonly selected: {
    readonly sandboxBindingRef: string;
    readonly sandboxRuntimeId: string;
    readonly threadId: string;
    readonly turnId: string | null;
  };
  readonly memberRows: readonly {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string | null;
  }[];
  readonly binding: WorkerStorageBinding | null;
} | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerStorageBindingStorageOps.residentGroup,
    input
  );
}

/** Checks whether a Volume purge request already mutated `nanohost.sqlite` (V5–V8) off-Main. */
export async function findWorkerStoragePurgeCommitOffMain(
  dataRoot: string,
  input: { readonly storageRef: string; readonly requestId: string }
): Promise<{
  readonly binding: WorkerStorageBinding | null;
  readonly matchedByBindingDeleteRequest: boolean;
  readonly matchedCommit: {
    readonly edgeId: string;
    readonly originalKey: string;
    readonly committedState: string;
    readonly committedAt: string;
  } | null;
}> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerStorageBindingStorageOps.findPurgeCommitByRequest,
    input
  );
}

/** Executes one Volume lifecycle or fact mutation off-Main through the exclusive runner. */
export async function mutateWorkerStorageBindingOffMain(
  dataRoot: string,
  input: WorkerStorageBindingCommand,
  deadline?: AbsoluteMonotonicDeadline,
  signal?: AbortSignal
): Promise<WorkerStorageBinding> {
  try {
    const client = getCoreStorageClient(dataRoot);
    // Sample after authorization, inspection and the reservation lock. The client refuses
    // zero before posting and preserves uncertainty if a posted write times out.
    const { value } = await client.write(
      nanohostTarget(dataRoot),
      workerStorageBindingStorageOps.mutate,
      input,
      deadline
        ? {
            signal,
            timeoutMs: Math.min(DEFAULT_STORAGE_CALL_TIMEOUT_MS, remainingTimeMs(deadline)),
          }
        : undefined
    );
    return value;
  } catch (error) {
    mapStorageRefusalToWorkerStorageError(error);
  }
}

/**
 * Atomically settles elapsed or timely-proved Deleting Volumes off-Main against durable
 * `host_desired_objects` in Core, preserving timely pre-deadline proof (V7) and retiring
 * expired or fenced Volumes as Lost/`unresolved_cleanup` (V8) without human follow-up.
 */
export async function settleExpiredWorkerStoragePurgesOffMain(
  dataRoot: string,
  options?: {
    readonly storageRef?: string | undefined;
    readonly now?: string | undefined;
    readonly settleTimelyBeforeDeadline?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<SettleExpiredWorkerStoragePurgesResult> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    nanohostTarget(dataRoot),
    workerStorageBindingStorageOps.settleExpiredPurges,
    {
      ...(options?.storageRef ? { storageRef: options.storageRef } : {}),
      now: options?.now ?? new Date().toISOString(),
      settleTimelyBeforeDeadline: options?.settleTimelyBeforeDeadline === true,
    },
    options?.signal ? { signal: options.signal } : undefined
  );
  return value;
}

/** Lists the storages, except removed ones, of all deleted Workspaces or of one of them. */
export async function listStoragesOfDeletedWorkspacesOffMain(
  dataRoot: string,
  workspaceId?: string
): Promise<readonly WorkerStorageBinding[]> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    workerStorageBindingStorageOps.listOfDeletedWorkspaces,
    workspaceId === undefined ? {} : { workspaceId }
  );
}
