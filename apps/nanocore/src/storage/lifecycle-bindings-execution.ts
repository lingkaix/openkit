import { type LifecycleEdgeId, LifecycleGateError } from '@openkit/protocol';
import type {
  WorkerStorageOnHost,
  WorkerStorageTarget,
} from '../runtime/worker-storage-binding-records.js';
import type { StorageReadTx } from './control-store.js';
import {
  type DeclarativeLifecycleBinding,
  type EdgeGuard,
  requireNonEmptyId,
} from './lifecycle-binding.js';
import { isAdmittedPhysicalEpoch } from './lifecycle-bindings-hosts.js';

/**
 * Discriminated authenticated evidence for Volume, Sandbox, and SandboxParticipant lifecycle edges
 * (CR-HOST-GUARD-1222). Each guard binds the evidence to the exact stored subject, Host store pin,
 * Epoch, generation, and original intent before allowing a commit.
 */
export type HostReport =
  | {
      readonly kind: 'volume-attach';
      readonly storageRef: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
      readonly expectedAttachmentGeneration: number;
      /** What the Host said about a storage that it had before. */
      readonly onHost?: WorkerStorageOnHost | undefined;
    }
  | {
      readonly kind: 'volume-detach';
      readonly storageRef: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
      readonly attachmentGeneration: number;
      readonly sandboxBindingRef: string;
    }
  | {
      readonly kind: 'volume-attached-loss';
      readonly cause: 'host-fenced';
      readonly storageRef: string;
      readonly attachmentGeneration: number;
      readonly sandboxBindingRef: string;
    }
  | {
      readonly kind: 'volume-attached-loss';
      readonly cause: 'definite-loss';
      readonly storageRef: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
      readonly attachmentGeneration: number;
      readonly sandboxBindingRef: string;
    }
  | {
      readonly kind: 'volume-idle-loss';
      readonly cause: 'host-fenced';
      readonly storageRef: string;
      readonly hostFenceAttested?: true | undefined;
    }
  | {
      readonly kind: 'volume-idle-loss';
      readonly cause: 'definite-loss';
      readonly storageRef: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
    }
  | {
      readonly kind: 'volume-erased';
      readonly proofKind: 'storage_purge_ack' | 'erasure_tombstone';
      readonly storageRef: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
      readonly attachmentGeneration: number;
      readonly deleteRequestId: string;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'volume-delete-loss';
      readonly cause: 'host-fenced';
      readonly storageRef: string;
      readonly hostFenceAttested?: true | undefined;
    }
  | {
      readonly kind: 'volume-delete-loss';
      readonly cause: 'deadline-expired';
      readonly storageRef: string;
      readonly deleteRequestId: string;
    }
  | {
      readonly kind: 'volume-delete-loss';
      readonly cause: 'permanent-error-or-mismatch';
      readonly storageRef: string;
      readonly physicalEpoch: string;
      readonly deleteRequestId: string;
    }
  | {
      readonly kind: 'sandbox-ready';
      readonly sandboxRuntimeId: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
      readonly createRequestId?: string | null | undefined;
    }
  | {
      readonly kind: 'sandbox-stop-intent';
      readonly sandboxRuntimeId: string;
      readonly physicalEpoch: string;
    }
  | {
      readonly kind: 'sandbox-host-loss';
      readonly targetId: string;
      readonly physicalEpoch: string;
    }
  | {
      readonly kind: 'sandbox-idle-quiescent';
      readonly sandboxRuntimeId: string;
      readonly physicalEpoch: string;
      readonly warmAuthorityConfirmed: true;
    }
  | {
      readonly kind: 'sandbox-stop-expired';
      readonly sandboxRuntimeId: string;
    }
  | {
      readonly kind: 'sandbox-stop-ambiguous';
      readonly sandboxRuntimeId: string;
      readonly physicalEpoch: string;
    }
  | {
      readonly kind: 'sandbox-present';
      readonly sandboxRuntimeId: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
      /** Core has no record of ever sending an order to end this Sandbox. */
      readonly firstStopUnused: true;
    }
  | {
      readonly kind: 'sandbox-stopped';
      readonly sandboxRuntimeId: string;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
      readonly workspaceCleanupVerified: true;
    }
  | {
      readonly kind: 'sandbox-lost-stopped';
      readonly sandboxRuntimeId: string;
      readonly workspaceCleanupVerified: true;
      readonly proof:
        | {
            readonly kind: 'same-epoch-exact';
            readonly physicalEpoch: string;
            readonly receiptStoreId: string;
          }
        | {
            readonly kind: 'qualified-replacement';
            readonly successorPhysicalEpoch: string;
            readonly receiptStoreId: string;
            readonly highestCarriedGeneration: number;
          }
        | {
            readonly kind: 'host-fenced';
          };
    }
  | {
      readonly kind: 'participant-close';
      readonly sandboxIncarnation: string;
      readonly participantId: string;
      readonly closeRef: string;
    }
  | {
      readonly kind: 'participant-dispose';
      readonly sandboxIncarnation: string;
      readonly participantId: string;
      readonly workspaceCleanupVerified: true;
      readonly proof:
        | {
            readonly kind: 'member-stopped';
            readonly physicalEpoch: string;
            readonly receiptStoreId: string;
          }
        | {
            readonly kind: 'whole-cover';
            readonly hostFenced?: true | undefined;
            readonly physicalEpoch?: string | undefined;
            readonly receiptStoreId?: string | undefined;
            readonly highestCarriedGeneration?: number | undefined;
          }
        | {
            readonly kind: 'never-sent-pre-t1';
            readonly noAuthorizedLaunchProved: true;
          };
    };

/** Full subject facts for a Host that is Online, ready, predecessor-fenced, open, and pinned. */
export interface OnlineHostSubject {
  readonly targetId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly connectionGeneration: number;
  readonly slotCount: number;
}

function isPhysicalEpochFenced(
  tx: StorageReadTx,
  deploymentId: string,
  runtimeTargetId: string,
  physicalEpoch: string
): boolean {
  return (
    tx.get(
      `SELECT 1 FROM nanohost_physical_epochs
       WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?
         AND fenced_by_epoch IS NOT NULL
       LIMIT 1`,
      deploymentId,
      runtimeTargetId,
      physicalEpoch
    ) !== undefined
  );
}

/** Reads the full current online Host subject; returns null when Host is offline, reattaching, closed, or unpinned. */
export function onlineHostSubject(
  tx: StorageReadTx,
  runtimeTargetId: string,
  deploymentId?: string
): OnlineHostSubject | null {
  const row = tx.get<{
    readonly deployment_id: string;
    readonly physical_epoch: string | null;
    readonly receipt_store_id: string | null;
    readonly connection_generation: number;
    readonly slot_count: number;
  }>(
    `SELECT deployment_id, physical_epoch, receipt_store_id, connection_generation, slot_count
     FROM nanohost_runtime_targets
     WHERE target_id = ?
       AND lifecycle_state = 'Online'
       AND ready = 1
       AND predecessor_fenced = 1
       AND reattach_pending = 0
       AND physical_epoch IS NOT NULL
       AND receipt_store_id IS NOT NULL`,
    runtimeTargetId
  );
  if (!row || !row.physical_epoch || !row.receipt_store_id) return null;
  if (deploymentId !== undefined && row.deployment_id !== deploymentId) return null;
  const closed = tx.get<{ readonly closedUpToGeneration: number | null }>(
    `SELECT MAX(closed_up_to_generation) AS closedUpToGeneration
     FROM nanohost_physical_epochs
     WHERE deployment_id = ? AND runtime_target_id = ?`,
    row.deployment_id,
    runtimeTargetId
  );
  if (
    closed?.closedUpToGeneration !== null &&
    closed?.closedUpToGeneration !== undefined &&
    row.connection_generation <= closed.closedUpToGeneration
  ) {
    return null;
  }
  if (isPhysicalEpochFenced(tx, row.deployment_id, runtimeTargetId, row.physical_epoch)) {
    return null;
  }
  return {
    targetId: runtimeTargetId,
    deploymentId: row.deployment_id,
    physicalEpoch: row.physical_epoch,
    receiptStoreId: row.receipt_store_id,
    connectionGeneration: row.connection_generation,
    slotCount: row.slot_count,
  };
}

function hostLifecycleRow(
  tx: StorageReadTx,
  runtimeTargetId: string,
  deploymentId?: string
): {
  readonly deployment_id: string;
  readonly lifecycle_state: string;
  readonly physical_epoch: string | null;
  readonly receipt_store_id: string | null;
} | null {
  const row = tx.get<{
    readonly deployment_id: string;
    readonly lifecycle_state: string;
    readonly physical_epoch: string | null;
    readonly receipt_store_id: string | null;
  }>(
    `SELECT deployment_id, lifecycle_state, physical_epoch, receipt_store_id
     FROM nanohost_runtime_targets
     WHERE target_id = ?`,
    runtimeTargetId
  );
  if (!row) return null;
  if (deploymentId !== undefined && row.deployment_id !== deploymentId) return null;
  return row;
}

/** Checks exact per-Epoch closure watermark against carried generations for qualified S13 replacement. */
function epochClosedPastCarriedGeneration(
  tx: StorageReadTx,
  deploymentId: string,
  runtimeTargetId: string,
  originPhysicalEpoch: string,
  highestCarriedGeneration: number,
  observingGeneration: number
): boolean {
  if (!Number.isSafeInteger(highestCarriedGeneration) || highestCarriedGeneration < 1) {
    return false;
  }
  const row = tx.get<{ readonly closed_up_to_generation: number }>(
    `SELECT closed_up_to_generation
     FROM nanohost_physical_epochs
     WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?`,
    deploymentId,
    runtimeTargetId,
    originPhysicalEpoch
  );
  if (!row) return false;
  return (
    row.closed_up_to_generation >= highestCarriedGeneration &&
    observingGeneration > row.closed_up_to_generation
  );
}

// ===========================================================================
// Volume (`worker_storage_bindings`)
// ===========================================================================

export type VolumeContractState = 'Ready' | 'Attached' | 'Deleting' | 'Deleted' | 'Lost';
export type VolumeSqlState = 'idle' | 'attached' | 'unknown' | 'purge-pending' | 'purged';

export interface StoredVolumeRow {
  readonly storage_ref: string;
  readonly runtime_target_id: string;
  readonly deployment_id: string;
  readonly workspace_id: string;
  readonly scope_digest: string;
  readonly layout_digest: string;
  readonly layout_family: string | null;
  readonly layout_version: string | null;
  readonly platform_os: string;
  readonly platform_architecture: string;
  readonly owner_uid: number;
  readonly owner_gid: number;
  readonly working_directory: string;
  readonly targets_json: string;
  readonly revision: number;
  readonly attachment_generation: number;
  readonly state: VolumeSqlState;
  readonly current_work_slot_ref: string | null;
  readonly current_sandbox_binding_ref: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly purged_at: string | null;
  readonly schema_version: number;
  readonly writer_hold: number;
  readonly delete_request_id: string | null;
  readonly delete_deadline_at: string | null;
  readonly host_store_id: string | null;
  readonly delete_loss_reason: string | null;
  readonly inspected_generation: number | null;
  readonly inspected_layout_digest: string | null;
}

export interface VolumeCreateData {
  readonly runtimeTargetId: string;
  readonly deploymentId: string;
  readonly workspaceId: string;
  readonly scopeDigest: string;
  readonly layoutDigest: string;
  readonly layoutFamily?: string | null | undefined;
  readonly layoutVersion?: string | null | undefined;
  readonly platformOs: string;
  readonly platformArchitecture: string;
  readonly ownerUid: number;
  readonly ownerGid: number;
  readonly workingDirectory: string;
  readonly targetsJson: string;
  readonly hostStoreId?: string | null | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface VolumeTransitionPatch {
  readonly attachmentGeneration?: number | undefined;
  readonly layoutDigest?: string | undefined;
  readonly layoutFamily?: string | null | undefined;
  readonly layoutVersion?: string | null | undefined;
  readonly platformOs?: string | undefined;
  readonly platformArchitecture?: string | undefined;
  readonly ownerUid?: number | undefined;
  readonly ownerGid?: number | undefined;
  readonly workingDirectory?: string | undefined;
  readonly targetsJson?: string | undefined;
  readonly currentWorkSlotRef?: string | null | undefined;
  readonly currentSandboxBindingRef?: string | null | undefined;
  readonly purgedAt?: string | null | undefined;
  readonly writerHold?: number | undefined;
  readonly deleteRequestId?: string | null | undefined;
  readonly deleteDeadlineAt?: string | null | undefined;
  readonly hostStoreId?: string | null | undefined;
  readonly deleteLossReason?: string | null | undefined;
  readonly inspectedGeneration?: number | null | undefined;
  readonly inspectedLayoutDigest?: string | null | undefined;
  readonly updatedAt: string;
}

export interface VolumeFactPatch {
  readonly attachmentGeneration?: number | undefined;
  readonly targetsJson?: string | undefined;
  readonly writerHold?: number | undefined;
  readonly deleteRequestId?: string | null | undefined;
  readonly deleteDeadlineAt?: string | null | undefined;
  readonly hostStoreId?: string | null | undefined;
  readonly deleteLossReason?: string | null | undefined;
  readonly updatedAt: string;
}

const SELECT_STORED_VOLUME_COLUMNS = `
  storage_ref, runtime_target_id, deployment_id, workspace_id, scope_digest,
  layout_digest, layout_family, layout_version, platform_os, platform_architecture,
  owner_uid, owner_gid, working_directory, targets_json, revision,
  attachment_generation, state, current_work_slot_ref, current_sandbox_binding_ref,
  created_at, updated_at, purged_at, schema_version, writer_hold,
  delete_request_id, delete_deadline_at, host_store_id, delete_loss_reason,
  inspected_generation, inspected_layout_digest
`;

function decodeVolumeStateStrict(
  row: StoredVolumeRow,
  edgeId?: LifecycleEdgeId
): VolumeContractState {
  switch (row.state) {
    case 'idle':
      if (row.current_sandbox_binding_ref !== null || row.current_work_slot_ref !== null) {
        throw new LifecycleGateError(
          'Execution',
          'Volume',
          'state_mismatch',
          'Idle Volume cannot hold an active attachment.',
          edgeId
        );
      }
      return 'Ready';
    case 'attached':
      if (row.current_sandbox_binding_ref === null || row.current_work_slot_ref === null) {
        throw new LifecycleGateError(
          'Execution',
          'Volume',
          'state_mismatch',
          'Attached Volume requires both sandbox and work slot refs.',
          edgeId
        );
      }
      return 'Attached';
    case 'purge-pending':
      return 'Deleting';
    case 'purged':
      if (row.purged_at === null) {
        throw new LifecycleGateError(
          'Execution',
          'Volume',
          'state_mismatch',
          'Purged Volume requires purged_at.',
          edgeId
        );
      }
      return 'Deleted';
    case 'unknown':
      return 'Lost';
    default:
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'state_mismatch',
        `Volume row has invalid state "${String(row.state)}".`,
        edgeId
      );
  }
}

function encodeVolumeSqlState(state: string, edgeId?: LifecycleEdgeId): VolumeSqlState {
  switch (state) {
    case 'Ready':
      return 'idle';
    case 'Attached':
      return 'attached';
    case 'Deleting':
      return 'purge-pending';
    case 'Deleted':
      return 'purged';
    case 'Lost':
      return 'unknown';
    default:
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'state_mismatch',
        `Unsupported Volume contract state "${state}".`,
        edgeId
      );
  }
}

const HOST_ONLINE = 'an online Host';

/** A Volume keeps its writer until the Sandbox that holds it is recorded as stopped. */
function heldBySandbox(tx: StorageReadTx, volume: StoredVolumeRow): boolean {
  return (
    volume.current_sandbox_binding_ref !== null &&
    tx.get(
      `SELECT 1 FROM sandbox_runtime_records
       WHERE sandbox_binding_ref = ? AND lifecycle_state <> 'stopped' LIMIT 1`,
      volume.current_sandbox_binding_ref
    ) !== undefined
  );
}

function hasActiveSandboxForBinding(tx: StorageReadTx, sandboxBindingRef: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM sandbox_runtime_records
       WHERE sandbox_binding_ref = ? AND lifecycle_state <> 'stopped' LIMIT 1`,
      sandboxBindingRef
    ) !== undefined
  );
}

function hasActiveParticipantForVolume(tx: StorageReadTx, storageRef: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM sandbox_participants
       WHERE storage_ref = ? AND state <> 'disposed' LIMIT 1`,
      storageRef
    ) !== undefined
  );
}

/** True only when the attached Sandbox record exists, is Stopped, and zero participants remain open. */
function attachedSandboxIsStopped(tx: StorageReadTx, volume: StoredVolumeRow): boolean {
  if (volume.current_sandbox_binding_ref === null) return false;
  const counts = tx.get<{ readonly total: number; readonly nonStopped: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN lifecycle_state <> 'stopped' THEN 1 ELSE 0 END) AS nonStopped
     FROM sandbox_runtime_records
     WHERE sandbox_binding_ref = ?`,
    volume.current_sandbox_binding_ref
  );
  if (!counts || counts.total < 1 || (counts.nonStopped ?? 0) > 0) return false;
  return !hasActiveParticipantForVolume(tx, volume.storage_ref);
}

function targetsHaveInitializedEntry(targetsJson: string): boolean {
  return (JSON.parse(targetsJson) as readonly { initialized?: unknown }[]).some((target) =>
    Boolean(target.initialized)
  );
}

/** Counts all non-stopped Sandboxes currently occupying physical Host slots on `runtimeTargetId`. */
export function countNonStoppedSandboxesOnHost(tx: StorageReadTx, runtimeTargetId: string): number {
  return tx.get<{ readonly count: number }>(
    `SELECT COUNT(*) AS count FROM sandbox_runtime_records
     WHERE runtime_target_id = ? AND lifecycle_state <> 'stopped'`,
    runtimeTargetId
  )!.count;
}

/** Lists all non-stopped Sandbox IDs currently occupying physical Host slots on `runtimeTargetId`. */
export function readOpenSandboxIdsOnHost(tx: StorageReadTx, runtimeTargetId: string): string[] {
  return tx
    .all<{ readonly sandboxRuntimeId: string }>(
      `SELECT sandbox_runtime_id AS sandboxRuntimeId
       FROM sandbox_runtime_records
       WHERE runtime_target_id = ? AND lifecycle_state <> 'stopped'`,
      runtimeTargetId
    )
    .map((row) => row.sandboxRuntimeId);
}

/**
 * Lists non-stopping Sandbox incarnations whose durable desired-object budget (`1 + 3`) remains
 * reserved on `runtimeTargetId` (`lifecycle_state IN ('allocating', 'open')`, no stop request,
 * and not whole-retirement pinned).
 */
export function readReservedSandboxIdsForBudget(
  tx: StorageReadTx,
  runtimeTargetId: string
): string[] {
  return tx
    .all<{ readonly sandboxRuntimeId: string }>(
      `SELECT sandbox_runtime_id AS sandboxRuntimeId
       FROM sandbox_runtime_records
       WHERE runtime_target_id = ?
         AND lifecycle_state IN ('allocating', 'open')
         AND stop_request_id IS NULL
         AND whole_retirement_pinned = 0`,
      runtimeTargetId
    )
    .map((row) => row.sandboxRuntimeId);
}

/** How often Core sends the order to end a Sandbox again (`delete_repeat`), and how long it waits. */
const STOP_REPEAT_LIMIT = 8;
const STOP_REPEAT_FIRST_PAUSE_MS = 30_000;
const STOP_REPEAT_LONGEST_PAUSE_MS = 600_000;

/** The repeat that Core may record at `at` for a Sandbox, or null while it waits or has none left. */
export function nextStopRepeat(
  sandbox: { readonly deleteRepeatCount: number; readonly deleteNextRepeatAt: string | null },
  at: string
): { readonly deleteRepeatCount: number; readonly deleteNextRepeatAt: string } | null {
  const { deleteRepeatCount, deleteNextRepeatAt } = sandbox;
  if (deleteRepeatCount >= STOP_REPEAT_LIMIT) return null;
  if (deleteNextRepeatAt !== null && Date.parse(at) < Date.parse(deleteNextRepeatAt)) return null;
  const pauseMs = Math.min(
    STOP_REPEAT_FIRST_PAUSE_MS * 2 ** deleteRepeatCount,
    STOP_REPEAT_LONGEST_PAUSE_MS
  );
  return {
    deleteRepeatCount: deleteRepeatCount + 1,
    deleteNextRepeatAt: new Date(Date.parse(at) + pauseMs).toISOString(),
  };
}

/** What the record of a Sandbox says about its end and the orders to end it. */
export interface SandboxStopRecord {
  readonly lifecycleState: string;
  readonly stopDeadlineAt: string | null;
  readonly firstSendState: 'unsent' | 'sent' | null;
  readonly deleteRepeatCount: number;
  readonly deleteNextRepeatAt: string | null;
}

/**
 * Whether the one first order to end a Sandbox is still unused. Its mark in the desired object
 * commits before the order leaves Core. A record that says "sent" without this mark contradicts it,
 * and then Core sends nothing.
 */
export function stopCarriage(
  isMarkedSent: boolean,
  record: Pick<SandboxStopRecord, 'firstSendState' | 'deleteRepeatCount'> | undefined
): 'unused' | 'carried' | 'contradictory' {
  if (isMarkedSent) return 'carried';
  return record !== undefined && (record.firstSendState === 'sent' || record.deleteRepeatCount > 0)
    ? 'contradictory'
    : 'unused';
}

/** Reads the stop records of the named Sandboxes. */
export function readSandboxStopRecords(
  tx: StorageReadTx,
  sandboxRuntimeIds: readonly string[]
): ReadonlyMap<string, SandboxStopRecord> {
  const records = new Map<string, SandboxStopRecord>();
  for (const id of sandboxRuntimeIds) {
    const record = tx.get<SandboxStopRecord>(
      `SELECT lifecycle_state AS lifecycleState,
              stop_deadline_at AS stopDeadlineAt,
              first_send_state AS firstSendState,
              delete_repeat_count AS deleteRepeatCount,
              delete_next_repeat_at AS deleteNextRepeatAt
       FROM sandbox_runtime_records
       WHERE sandbox_runtime_id = ?`,
      id
    );
    if (record !== undefined) records.set(id, record);
  }
  return records;
}

/** Reads the current effective slot count recorded for `runtimeTargetId`, or 1 when absent. */
export function readConfiguredSlotCountOnHost(tx: StorageReadTx, runtimeTargetId: string): number {
  const row = tx.get<{ readonly slotCount: number }>(
    `SELECT slot_count AS slotCount FROM nanohost_runtime_targets WHERE target_id = ?`,
    runtimeTargetId
  );
  return row ? Math.max(1, row.slotCount) : 1;
}

function hasContributorsForVolume(tx: StorageReadTx, storageRef: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM worker_storage_contributors WHERE storage_ref = ? LIMIT 1`,
      storageRef
    ) !== undefined
  );
}

function hasAnyNonStoppedSandboxForVolume(tx: StorageReadTx, volume: StoredVolumeRow): boolean {
  if (heldBySandbox(tx, volume)) return true;
  if (hasActiveParticipantForVolume(tx, volume.storage_ref)) return true;
  return (
    tx.get(
      `SELECT 1 FROM worker_storage_bindings b
       JOIN sandbox_runtime_records s ON s.sandbox_binding_ref = b.current_sandbox_binding_ref
       WHERE b.storage_ref = ? AND s.lifecycle_state <> 'stopped'
       LIMIT 1`,
      volume.storage_ref
    ) !== undefined
  );
}

/** Compares the answer of the Host about a storage that it had before with what Core knows of it. */
function hostHasWholeVolume(
  current: StoredVolumeRow,
  patch: VolumeTransitionPatch,
  onHost: WorkerStorageOnHost | undefined
): string | null {
  const isCurrent =
    onHost?.attachmentGeneration === current.attachment_generation &&
    onHost.layoutDigest === current.layout_digest;
  const isEarlier =
    onHost?.attachmentGeneration === current.inspected_generation &&
    onHost?.layoutDigest === current.inspected_layout_digest;
  if (!onHost || (!isCurrent && !isEarlier))
    return 'a fresh inspection of the Host before it uses a pinned Volume again';
  const known = JSON.parse(current.targets_json) as readonly WorkerStorageTarget[];
  const isOnHost = ({ target, volumeRef }: Pick<WorkerStorageTarget, 'target' | 'volumeRef'>) =>
    onHost.targets.some((made) => made.target === target && made.volumeRef === volumeRef);
  if (known.some((target) => target.initialized && !isOnHost(target)))
    return 'every directory of the Volume that Core knows to be made';
  if (onHost.targets.length === 0) {
    if (current.inspected_generation !== null) return 'the Volume that the Host had before';
    return null;
  }
  if (
    patch.inspectedGeneration !== onHost.attachmentGeneration ||
    patch.inspectedLayoutDigest !== onHost.layoutDigest
  )
    return 'the record of what the Host had';
  return null;
}

const volumeMayAttach: EdgeGuard<'Volume'> = ({ tx, current, patch, evidence }) => {
  const host = onlineHostSubject(tx, current.runtime_target_id, current.deployment_id);
  if (host === null) return HOST_ONLINE;
  if (
    evidence?.kind !== 'volume-attach' ||
    evidence.storageRef !== current.storage_ref ||
    evidence.physicalEpoch !== host.physicalEpoch ||
    evidence.receiptStoreId !== host.receiptStoreId ||
    evidence.expectedAttachmentGeneration !== current.attachment_generation
  ) {
    return 'an authenticated online Host attachment subject matching store, Epoch, and generation';
  }
  if (current.host_store_id !== null) {
    if (current.host_store_id !== host.receiptStoreId) {
      return 'the Host receipt store that owns this pinned Volume';
    }
    if (patch.hostStoreId !== undefined && patch.hostStoreId !== current.host_store_id) {
      return 'an unchanged host_store_id pin on a pinned Volume';
    }
    const refusal = hostHasWholeVolume(current, patch, evidence.onHost);
    if (refusal !== null) return refusal;
  } else {
    if (current.attachment_generation !== 0 || targetsHaveInitializedEntry(current.targets_json)) {
      return 'pristine unpinned Volume history before first pin';
    }
    if (patch.hostStoreId !== host.receiptStoreId) {
      return 'first attachment to pin host_store_id to the authenticated Host receipt store';
    }
  }
  if (patch.attachmentGeneration !== current.attachment_generation + 1) {
    return 'the exact next attachment generation';
  }
  if (hasAnyNonStoppedSandboxForVolume(tx, current)) {
    return 'no other Sandbox or participant on the Volume';
  }
  if (countNonStoppedSandboxesOnHost(tx, current.runtime_target_id) >= host.slotCount) {
    return 'an available Host slot below configured capacity';
  }
  if (
    typeof patch.currentSandboxBindingRef !== 'string' ||
    patch.currentSandboxBindingRef.length === 0
  ) {
    return 'the Sandbox that takes the Volume';
  }
  if (hasActiveSandboxForBinding(tx, patch.currentSandboxBindingRef)) {
    return 'an unallocated Sandbox binding for the Volume';
  }
  return null;
};

const volumeMayDetach: EdgeGuard<'Volume'> = ({ tx, current, evidence }) => {
  const host = onlineHostSubject(tx, current.runtime_target_id, current.deployment_id);
  if (host === null) return HOST_ONLINE;
  if (current.host_store_id === null || current.host_store_id !== host.receiptStoreId) {
    return 'the Host receipt store that owns this pinned Volume';
  }
  if (!attachedSandboxIsStopped(tx, current)) return 'the attached Sandbox to be stopped';
  return evidence?.kind === 'volume-detach' &&
    evidence.storageRef === current.storage_ref &&
    evidence.physicalEpoch === host.physicalEpoch &&
    evidence.receiptStoreId === current.host_store_id &&
    evidence.attachmentGeneration === current.attachment_generation &&
    evidence.sandboxBindingRef === current.current_sandbox_binding_ref
    ? null
    : 'a report of the online Host store and Epoch matching the exact attachment that detached';
};

const volumeMayBeLostAttached: EdgeGuard<'Volume'> = ({ tx, current, evidence }) => {
  if (!attachedSandboxIsStopped(tx, current)) return 'the attached Sandbox to be stopped';
  if (
    evidence?.kind !== 'volume-attached-loss' ||
    evidence.storageRef !== current.storage_ref ||
    evidence.attachmentGeneration !== current.attachment_generation ||
    evidence.sandboxBindingRef !== current.current_sandbox_binding_ref
  ) {
    return 'exact attached Volume loss evidence bound to this attachment';
  }
  if (evidence.cause === 'host-fenced') {
    const host = hostLifecycleRow(tx, current.runtime_target_id, current.deployment_id);
    return host?.lifecycle_state === 'Fenced'
      ? null
      : 'a Fenced Host proving loss of the attached Volume';
  }
  const host = onlineHostSubject(tx, current.runtime_target_id, current.deployment_id);
  return host !== null &&
    current.host_store_id !== null &&
    current.host_store_id === host.receiptStoreId &&
    evidence.physicalEpoch === host.physicalEpoch &&
    evidence.receiptStoreId === current.host_store_id
    ? null
    : 'definite loss reported by the pinned online Host store and Epoch';
};

const volumeMayBeLostIdle: EdgeGuard<'Volume'> = ({ tx, current, evidence }) => {
  if (current.host_store_id === null) {
    return 'a pinned Volume (unpinned Volumes delete through V6)';
  }
  if (evidence?.kind !== 'volume-idle-loss' || evidence.storageRef !== current.storage_ref) {
    return 'idle Volume loss evidence bound to this Volume';
  }
  if (evidence.cause === 'host-fenced') {
    const host = hostLifecycleRow(tx, current.runtime_target_id, current.deployment_id);
    return host?.lifecycle_state === 'Fenced' || evidence.hostFenceAttested === true
      ? null
      : 'a Fenced Host proving loss of the pinned Volume';
  }
  const host = onlineHostSubject(tx, current.runtime_target_id, current.deployment_id);
  return host !== null &&
    current.host_store_id === host.receiptStoreId &&
    evidence.physicalEpoch === host.physicalEpoch &&
    evidence.receiptStoreId === current.host_store_id
    ? null
    : 'definite loss reported by the pinned online Host store and Epoch';
};

const volumeMayEnterDeleting: EdgeGuard<'Volume'> = ({ tx, current, patch }) => {
  if (current.host_store_id === null) {
    return 'a pinned Volume with a recorded host_store_id (unpinned Volumes delete through V6)';
  }
  if (hasAnyNonStoppedSandboxForVolume(tx, current)) {
    return 'no live Sandbox or participant referencing the Volume';
  }
  if (
    typeof patch.deleteRequestId !== 'string' ||
    patch.deleteRequestId.length === 0 ||
    typeof patch.deleteDeadlineAt !== 'string' ||
    patch.deleteDeadlineAt.length === 0
  ) {
    return 'an original delete request id and bounded delete deadline';
  }
  return null;
};

const volumeWasNeverUsed: EdgeGuard<'Volume'> = ({ tx, current }) => {
  if (
    current.host_store_id !== null ||
    current.attachment_generation !== 0 ||
    targetsHaveInitializedEntry(current.targets_json) ||
    hasContributorsForVolume(tx, current.storage_ref) ||
    hasAnyNonStoppedSandboxForVolume(tx, current)
  ) {
    return 'a pristine Volume that was never pinned, attached, or initialized';
  }
  return null;
};

const volumeIsErased: EdgeGuard<'Volume'> = ({ tx, current, evidence }) => {
  const host = onlineHostSubject(tx, current.runtime_target_id, current.deployment_id);
  if (host === null) return HOST_ONLINE;
  if (current.host_store_id === null || current.host_store_id !== host.receiptStoreId) {
    return 'the pinned Host receipt store that owns this Volume';
  }
  if (current.delete_request_id === null || current.delete_deadline_at === null) {
    return 'an original committed delete request id and delete deadline on the Deleting Volume';
  }
  const deadlineMs = Date.parse(current.delete_deadline_at);
  const observedMs =
    evidence?.kind === 'volume-erased' ? Date.parse(evidence.observedAt) : Number.NaN;
  if (!Number.isFinite(deadlineMs) || !Number.isFinite(observedMs) || observedMs > deadlineMs) {
    return 'verified erasure evidence observed before the original delete deadline expired';
  }
  // Every admitted Epoch for this target worked on the same immutable receipt_store_id pin
  // (lifecycle-bindings-hosts.ts), so a kept erasure proof from an earlier admitted Epoch still
  // proves erasure on that store even after a newer Host process replaced that Epoch.
  return evidence?.kind === 'volume-erased' &&
    (evidence.proofKind === 'storage_purge_ack' || evidence.proofKind === 'erasure_tombstone') &&
    evidence.storageRef === current.storage_ref &&
    isAdmittedPhysicalEpoch(
      tx,
      current.deployment_id,
      current.runtime_target_id,
      evidence.physicalEpoch
    ) &&
    evidence.receiptStoreId === current.host_store_id &&
    evidence.attachmentGeneration === current.attachment_generation &&
    evidence.deleteRequestId === current.delete_request_id
    ? null
    : 'an authenticated erasure acknowledgement or verified tombstone matching the pinned Host store, Epoch, Volume, generation, and delete request before the delete deadline';
};

const volumeDeleteLost: EdgeGuard<'Volume'> = ({ tx, current, evidence, at }) => {
  if (evidence?.kind !== 'volume-delete-loss' || evidence.storageRef !== current.storage_ref) {
    return 'a qualified V8 delete-loss trigger bound to this Volume';
  }
  if (evidence.cause === 'host-fenced') {
    const host = hostLifecycleRow(tx, current.runtime_target_id, current.deployment_id);
    return host?.lifecycle_state === 'Fenced' || evidence.hostFenceAttested === true
      ? null
      : 'a Fenced Host proving permanent cleanup loss';
  }
  if (evidence.cause === 'deadline-expired') {
    return current.delete_request_id !== null &&
      evidence.deleteRequestId === current.delete_request_id &&
      current.delete_deadline_at !== null &&
      Date.parse(at) >= Date.parse(current.delete_deadline_at)
      ? null
      : 'an elapsed delete deadline for the original delete request';
  }
  const host = onlineHostSubject(tx, current.runtime_target_id, current.deployment_id);
  return host !== null &&
    current.delete_request_id !== null &&
    evidence.deleteRequestId === current.delete_request_id &&
    evidence.physicalEpoch === host.physicalEpoch
    ? null
    : 'a permanent wipe error or definite mismatch reported by the online Host Epoch';
};

export const VOLUME_BINDING: DeclarativeLifecycleBinding<'Volume'> = {
  object: 'Volume',
  table: 'worker_storage_bindings',
  scopes: ['nanohost'],
  initialStates: ['Ready'],
  mode: 'in-place',
  versionKind: 'revision',
  subjectIdOf: (key) => requireNonEmptyId(key?.storageRef, 'Execution', 'Volume', 'storageRef'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(
      `SELECT 1 FROM worker_storage_bindings WHERE storage_ref = ? LIMIT 1`,
      key.storageRef
    ) !== undefined,
  loadCurrent: (readTx, key, edgeId) => {
    const row = readTx.get<StoredVolumeRow>(
      `SELECT ${SELECT_STORED_VOLUME_COLUMNS} FROM worker_storage_bindings WHERE storage_ref = ?`,
      key.storageRef
    );
    if (!row) return null;
    decodeVolumeStateStrict(row, edgeId);
    return row;
  },
  decodeState: (row, edgeId) => decodeVolumeStateStrict(row, edgeId),
  decodeVersion: (row) => row.revision,
  guards: {
    V1: volumeMayAttach,
    V2: volumeMayDetach,
    V3: volumeMayBeLostAttached,
    V4: volumeMayBeLostIdle,
    V5: volumeMayEnterDeleting,
    V6: volumeWasNeverUsed,
    V7: volumeIsErased,
    V8: volumeDeleteLost,
  },
  buildCreateStatement: (_readTx, key, initialState, data) => {
    if (initialState !== 'Ready') {
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'state_mismatch',
        `Volume can only be created in Ready state, not ${initialState}.`
      );
    }
    return {
      permits: [{ table: 'worker_storage_bindings', action: 'INSERT' }],
      sql: `INSERT OR ABORT INTO worker_storage_bindings (
              storage_ref, runtime_target_id, deployment_id, workspace_id, scope_digest,
              layout_digest, layout_family, layout_version, platform_os, platform_architecture,
              owner_uid, owner_gid, working_directory, targets_json, revision,
              attachment_generation, state, current_work_slot_ref, current_sandbox_binding_ref,
              created_at, updated_at, purged_at, schema_version, writer_hold,
              delete_request_id, delete_deadline_at, host_store_id, delete_loss_reason
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'idle', NULL, NULL,
              ?, ?, NULL, 1, 0, NULL, NULL, ?, NULL
            )`,
      params: [
        key.storageRef,
        data.runtimeTargetId,
        data.deploymentId,
        data.workspaceId,
        data.scopeDigest,
        data.layoutDigest,
        data.layoutFamily ?? null,
        data.layoutVersion ?? null,
        data.platformOs,
        data.platformArchitecture,
        data.ownerUid,
        data.ownerGid,
        data.workingDirectory,
        data.targetsJson,
        data.createdAt,
        data.updatedAt,
        data.hostStoreId ?? null,
      ],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const row = VOLUME_BINDING.loadCurrent(readTx, key);
    if (
      !row ||
      decodeVolumeStateStrict(row) !== initialState ||
      row.workspace_id !== data.workspaceId ||
      row.runtime_target_id !== data.runtimeTargetId ||
      row.revision !== 1
    ) {
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'state_mismatch',
        'Created Volume row failed post-insert verification.'
      );
    }
    return row;
  },
  buildTransitionStatement: (_readTx, key, current, currentState, nextState, patch, edgeId) => {
    if (currentState === 'Deleted' || currentState === 'Lost') {
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'terminal_state_immutable',
        `Volume in terminal state ${currentState} is immutable.`,
        edgeId
      );
    }
    if (
      current.host_store_id !== null &&
      patch.hostStoreId !== undefined &&
      patch.hostStoreId !== current.host_store_id
    ) {
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'state_mismatch',
        'Volume host_store_id pin is immutable once assigned.',
        edgeId
      );
    }
    const nextSqlState = encodeVolumeSqlState(nextState, edgeId);
    const nextAttachmentGeneration = patch.attachmentGeneration ?? current.attachment_generation;
    const nextWorkSlot =
      patch.currentWorkSlotRef !== undefined
        ? patch.currentWorkSlotRef
        : nextSqlState === 'attached' || nextSqlState === 'unknown'
          ? current.current_work_slot_ref
          : null;
    const nextSandboxBinding =
      patch.currentSandboxBindingRef !== undefined
        ? patch.currentSandboxBindingRef
        : nextSqlState === 'attached' || nextSqlState === 'unknown'
          ? current.current_sandbox_binding_ref
          : null;
    const nextPurgedAt = nextSqlState === 'purged' ? (patch.purgedAt ?? patch.updatedAt) : null;
    return {
      permits: [{ table: 'worker_storage_bindings', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT worker_storage_bindings
            SET state = ?,
                revision = revision + 1,
                attachment_generation = ?,
                layout_digest = ?,
                layout_family = ?,
                layout_version = ?,
                platform_os = ?,
                platform_architecture = ?,
                owner_uid = ?,
                owner_gid = ?,
                working_directory = ?,
                targets_json = ?,
                current_work_slot_ref = ?,
                current_sandbox_binding_ref = ?,
                purged_at = ?,
                writer_hold = ?,
                delete_request_id = ?,
                delete_deadline_at = ?,
                host_store_id = ?,
                delete_loss_reason = ?,
                inspected_generation = ?,
                inspected_layout_digest = ?,
                updated_at = ?
            WHERE storage_ref = ?
              AND state = ?
              AND revision = ?`,
      params: [
        nextSqlState,
        nextAttachmentGeneration,
        patch.layoutDigest ?? current.layout_digest,
        patch.layoutFamily !== undefined ? patch.layoutFamily : current.layout_family,
        patch.layoutVersion !== undefined ? patch.layoutVersion : current.layout_version,
        patch.platformOs ?? current.platform_os,
        patch.platformArchitecture ?? current.platform_architecture,
        patch.ownerUid ?? current.owner_uid,
        patch.ownerGid ?? current.owner_gid,
        patch.workingDirectory ?? current.working_directory,
        patch.targetsJson ?? current.targets_json,
        nextWorkSlot,
        nextSandboxBinding,
        nextPurgedAt,
        patch.writerHold ?? current.writer_hold,
        patch.deleteRequestId !== undefined ? patch.deleteRequestId : current.delete_request_id,
        patch.deleteDeadlineAt !== undefined ? patch.deleteDeadlineAt : current.delete_deadline_at,
        patch.hostStoreId !== undefined ? patch.hostStoreId : current.host_store_id,
        patch.deleteLossReason !== undefined ? patch.deleteLossReason : current.delete_loss_reason,
        patch.inspectedGeneration !== undefined
          ? patch.inspectedGeneration
          : current.inspected_generation,
        patch.inspectedLayoutDigest !== undefined
          ? patch.inspectedLayoutDigest
          : current.inspected_layout_digest,
        patch.updatedAt,
        key.storageRef,
        current.state,
        current.revision,
      ],
    };
  },
  verifyAfterTransition: (readTx, key, before, nextState, _patch, edgeId) => {
    const after = VOLUME_BINDING.loadCurrent(readTx, key, edgeId);
    if (
      !after ||
      decodeVolumeStateStrict(after, edgeId) !== nextState ||
      after.revision !== before.revision + 1 ||
      after.workspace_id !== before.workspace_id
    ) {
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'state_mismatch',
        'Volume post-transition verification failed.',
        edgeId
      );
    }
    return after;
  },
  buildFactStatement: (readTx, key, current, currentState, patch) => {
    if (currentState === 'Deleted' || currentState === 'Lost') {
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'terminal_state_immutable',
        `Volume in terminal state ${currentState} cannot accept fact updates.`
      );
    }
    if (patch.hostStoreId !== undefined && patch.hostStoreId !== current.host_store_id) {
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'state_mismatch',
        'Volume host_store_id cannot be changed by a fact update.'
      );
    }
    if (
      patch.targetsJson !== undefined &&
      targetsHaveInitializedEntry(patch.targetsJson) &&
      !targetsHaveInitializedEntry(current.targets_json)
    ) {
      const host = onlineHostSubject(readTx, current.runtime_target_id, current.deployment_id);
      if (
        current.state !== 'attached' ||
        host === null ||
        current.host_store_id === null ||
        current.host_store_id !== host.receiptStoreId
      ) {
        throw new LifecycleGateError(
          'Execution',
          'Volume',
          'state_mismatch',
          'Volume target initialization requires an attached Volume pinned to the current online Host store.'
        );
      }
    }
    return {
      permits: [{ table: 'worker_storage_bindings', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT worker_storage_bindings
            SET revision = revision + 1,
                attachment_generation = ?,
                targets_json = ?,
                writer_hold = ?,
                delete_request_id = ?,
                delete_deadline_at = ?,
                host_store_id = ?,
                delete_loss_reason = ?,
                updated_at = ?
            WHERE storage_ref = ?
              AND state = ?
              AND revision = ?`,
      params: [
        patch.attachmentGeneration ?? current.attachment_generation,
        patch.targetsJson ?? current.targets_json,
        patch.writerHold ?? current.writer_hold,
        patch.deleteRequestId !== undefined ? patch.deleteRequestId : current.delete_request_id,
        patch.deleteDeadlineAt !== undefined ? patch.deleteDeadlineAt : current.delete_deadline_at,
        patch.hostStoreId !== undefined ? patch.hostStoreId : current.host_store_id,
        patch.deleteLossReason !== undefined ? patch.deleteLossReason : current.delete_loss_reason,
        patch.updatedAt,
        key.storageRef,
        current.state,
        current.revision,
      ],
    };
  },
  verifyAfterFact: (readTx, key, before, currentState) => {
    const after = VOLUME_BINDING.loadCurrent(readTx, key);
    if (
      !after ||
      decodeVolumeStateStrict(after) !== currentState ||
      after.revision !== before.revision + 1 ||
      after.workspace_id !== before.workspace_id
    ) {
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'state_mismatch',
        'Volume post-fact verification failed.'
      );
    }
    return after;
  },
};

// ===========================================================================
// Sandbox (`sandbox_runtime_records`, Ready/InUse derived from occupied participants)
// ===========================================================================

export type SandboxContractState =
  | 'Allocating'
  | 'Ready'
  | 'InUse'
  | 'Stopping'
  | 'Lost'
  | 'Stopped';
export type SandboxSqlState = 'allocating' | 'open' | 'closing' | 'lost' | 'stopped';

export interface StoredSandboxRow {
  readonly sandbox_runtime_id: string;
  readonly runtime_target_id: string;
  readonly origin_physical_epoch: string;
  readonly sandbox_binding_ref: string;
  readonly sandbox_integration_binding_ref: string;
  readonly sandbox_compatibility_key: string;
  readonly image_digest: string;
  readonly environment_class: string;
  readonly max_open_sessions: number;
  readonly max_harnesses: number;
  readonly max_active_turns: number;
  readonly lifecycle_state: SandboxSqlState;
  readonly health_state: 'allocating' | 'ready' | 'unknown';
  readonly drain_state: 'accepting' | 'draining';
  readonly cleanup_state: 'clean' | 'unknown';
  readonly created_at: string;
  readonly updated_at: string;
  readonly create_request_id: string | null;
  readonly alloc_deadline_at: string | null;
  readonly stop_request_id: string | null;
  readonly stop_deadline_at: string | null;
  readonly first_send_state: 'unsent' | 'sent' | null;
  readonly membership_revision: number;
  readonly whole_retirement_pinned: number;
  readonly adoption_boot_id: string | null;
  readonly adoption_membership_revision: number | null;
  readonly delete_repeat_count: number;
  readonly delete_next_repeat_at: string | null;
  readonly idle_expires_at: string | null;
  /** Derived count of active occupied participants (`state IN ('claimed','closing') AND turn_occupied=1`). */
  readonly occupied_participant_count: number;
}

export interface SandboxCreateData {
  readonly runtimeTargetId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxCompatibilityKey: string;
  readonly imageDigest: string;
  readonly environmentClass: string;
  readonly maxOpenSessions: number;
  readonly maxHarnesses: number;
  readonly maxActiveTurns: number;
  readonly createRequestId?: string | null | undefined;
  readonly allocDeadlineAt?: string | null | undefined;
  readonly firstSendState?: 'unsent' | 'sent' | null | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SandboxTransitionPatch {
  readonly healthState?: 'allocating' | 'ready' | 'unknown' | undefined;
  readonly drainState?: 'accepting' | 'draining' | undefined;
  readonly stopRequestId?: string | null | undefined;
  readonly stopDeadlineAt?: string | null | undefined;
  readonly firstSendState?: 'unsent' | 'sent' | null | undefined;
  readonly wholeRetirementPinned?: number | undefined;
  readonly deleteRepeatCount?: number | undefined;
  readonly deleteNextRepeatAt?: string | null | undefined;
  readonly idleExpiresAt?: string | null | undefined;
  readonly updatedAt: string;
}

export interface SandboxFactPatch {
  readonly drainState?: 'accepting' | 'draining' | undefined;
  readonly firstSendState?: 'unsent' | 'sent' | null | undefined;
  readonly wholeRetirementPinned?: number | undefined;
  readonly adoptionBootId?: string | null | undefined;
  readonly adoptionMembershipRevision?: number | null | undefined;
  readonly deleteRepeatCount?: number | undefined;
  readonly deleteNextRepeatAt?: string | null | undefined;
  readonly idleExpiresAt?: string | null | undefined;
  readonly updatedAt: string;
}

const SELECT_STORED_SANDBOX_COLUMNS = `
  s.sandbox_runtime_id, s.runtime_target_id, s.origin_physical_epoch,
  s.sandbox_binding_ref, s.sandbox_integration_binding_ref, s.sandbox_compatibility_key,
  s.image_digest, s.environment_class, s.max_open_sessions, s.max_harnesses, s.max_active_turns,
  s.lifecycle_state, s.health_state, s.drain_state, s.cleanup_state,
  s.created_at, s.updated_at, s.create_request_id, s.alloc_deadline_at,
  s.stop_request_id, s.stop_deadline_at, s.first_send_state, s.membership_revision,
  s.whole_retirement_pinned, s.adoption_boot_id, s.adoption_membership_revision,
  s.delete_repeat_count, s.delete_next_repeat_at, s.idle_expires_at,
  (SELECT COUNT(*) FROM sandbox_participants p
   WHERE p.sandbox_incarnation = s.sandbox_runtime_id
     AND p.state IN ('claimed', 'closing')) AS occupied_participant_count
`;

function decodeSandboxStateStrict(
  row: StoredSandboxRow,
  edgeId?: LifecycleEdgeId
): SandboxContractState {
  if ((row.cleanup_state === 'unknown') !== (row.lifecycle_state === 'lost')) {
    throw new LifecycleGateError(
      'Execution',
      'Sandbox',
      'state_mismatch',
      'Sandbox cleanup_state contradicts lifecycle_state.',
      edgeId
    );
  }
  switch (row.lifecycle_state) {
    case 'allocating':
      return 'Allocating';
    case 'open':
      return row.occupied_participant_count > 0 ? 'InUse' : 'Ready';
    case 'closing':
      return 'Stopping';
    case 'lost':
      return 'Lost';
    case 'stopped':
      return 'Stopped';
    default:
      throw new LifecycleGateError(
        'Execution',
        'Sandbox',
        'state_mismatch',
        `Sandbox row has invalid lifecycle_state "${String(row.lifecycle_state)}".`,
        edgeId
      );
  }
}

function encodeSandboxSqlState(state: string, edgeId?: LifecycleEdgeId): SandboxSqlState {
  switch (state) {
    case 'Allocating':
      return 'allocating';
    case 'Ready':
    case 'InUse':
      return 'open';
    case 'Stopping':
      return 'closing';
    case 'Lost':
      return 'lost';
    case 'Stopped':
      return 'stopped';
    default:
      throw new LifecycleGateError(
        'Execution',
        'Sandbox',
        'state_mismatch',
        `Unsupported Sandbox contract state "${state}".`,
        edgeId
      );
  }
}

function sandboxHostIsOnlineOnOrigin(
  tx: StorageReadTx,
  sandbox: StoredSandboxRow
): OnlineHostSubject | null {
  const host = onlineHostSubject(tx, sandbox.runtime_target_id);
  return host !== null && host.physicalEpoch === sandbox.origin_physical_epoch ? host : null;
}

/**
 * Checks whether the Sandbox's target Host is Online on the Sandbox's own unfenced physical Epoch
 * so Core can record stop intent (`S2`, `S6`, `S7`), including before the Host reattaches after a
 * Core restart. Recording stop intent never authorizes live use (`S1`, `S4`, `S5`) or physical
 * cleanup proof (`S12`, `S13`), which continue to require `onlineHostSubject`.
 */
function sandboxHostOnlineForStopOnOrigin(tx: StorageReadTx, sandbox: StoredSandboxRow): boolean {
  const host = hostLifecycleRow(tx, sandbox.runtime_target_id);
  return (
    host !== null &&
    host.lifecycle_state === 'Online' &&
    host.physical_epoch === sandbox.origin_physical_epoch &&
    !isPhysicalEpochFenced(
      tx,
      host.deployment_id,
      sandbox.runtime_target_id,
      sandbox.origin_physical_epoch
    )
  );
}

/** Members that have not left, by state. */
function openMembers(tx: StorageReadTx, sandboxId: string, state?: SandboxParticipantSqlState) {
  return tx.get<{ count: number }>(
    `SELECT count(*) AS count FROM sandbox_participants
     WHERE sandbox_incarnation = ? AND state <> 'disposed' AND state = coalesce(?, state)`,
    sandboxId,
    state ?? null
  )!.count;
}

function sandboxHostLossConfirmed(
  tx: StorageReadTx,
  current: StoredSandboxRow,
  evidence: HostReport | undefined
): boolean {
  const host = hostLifecycleRow(tx, current.runtime_target_id);
  if (!host) return false;
  if (host.lifecycle_state === 'Unreachable' || host.lifecycle_state === 'Fenced') {
    return true;
  }
  return (
    evidence?.kind === 'sandbox-host-loss' &&
    evidence.targetId === current.runtime_target_id &&
    evidence.physicalEpoch === current.origin_physical_epoch &&
    host.physical_epoch === current.origin_physical_epoch
  );
}

const sandboxIsEmpty: EdgeGuard<'Sandbox'> = ({ tx, current }) =>
  openMembers(tx, current.sandbox_runtime_id) === 0 ? null : 'no member in the Sandbox';

const sandboxReadyGuard: EdgeGuard<'Sandbox'> = ({ tx, current, evidence, at }) => {
  const host = sandboxHostIsOnlineOnOrigin(tx, current);
  if (host === null) return 'its own online Host Epoch';
  if (
    evidence?.kind !== 'sandbox-ready' ||
    evidence.sandboxRuntimeId !== current.sandbox_runtime_id ||
    evidence.physicalEpoch !== current.origin_physical_epoch ||
    evidence.receiptStoreId !== host.receiptStoreId
  ) {
    return 'a ready report from its own Host store and Epoch for this Sandbox';
  }
  if (
    current.create_request_id !== null &&
    evidence.createRequestId !== current.create_request_id
  ) {
    return 'the original Create request identity for this Sandbox';
  }
  if (openMembers(tx, current.sandbox_runtime_id) !== 0) {
    return 'a clean empty census before Ready';
  }
  if (
    current.alloc_deadline_at !== null &&
    Date.parse(at) > Date.parse(current.alloc_deadline_at)
  ) {
    return 'a live allocation deadline before Ready';
  }
  return null;
};

const sandboxStoppedGuard: EdgeGuard<'Sandbox'> = ({ tx, current, evidence }) => {
  const host = sandboxHostIsOnlineOnOrigin(tx, current);
  if (host === null) return 'its own online Host Epoch';
  if (openMembers(tx, current.sandbox_runtime_id) !== 0) {
    return 'all participants Disposed before Sandbox Stopped';
  }
  return evidence?.kind === 'sandbox-stopped' &&
    evidence.sandboxRuntimeId === current.sandbox_runtime_id &&
    evidence.physicalEpoch === current.origin_physical_epoch &&
    evidence.receiptStoreId === host.receiptStoreId &&
    evidence.workspaceCleanupVerified === true
    ? null
    : 'an authenticated StoppedAck from its own Host store and Epoch with verified Workspace cleanup';
};

const sandboxLostToStoppedGuard: EdgeGuard<'Sandbox'> = ({ tx, current, evidence }) => {
  if (openMembers(tx, current.sandbox_runtime_id) !== 0) {
    return 'all participants Disposed before Lost Sandbox release';
  }
  if (
    evidence?.kind !== 'sandbox-lost-stopped' ||
    evidence.sandboxRuntimeId !== current.sandbox_runtime_id ||
    evidence.workspaceCleanupVerified !== true
  ) {
    return 'verified Workspace cleanup and a qualified S13 physical release proof';
  }
  const { proof } = evidence;
  if (proof.kind === 'host-fenced') {
    const host = hostLifecycleRow(tx, current.runtime_target_id);
    return host?.lifecycle_state === 'Fenced' ? null : 'a terminally Fenced Host for S13 release';
  }
  const host = onlineHostSubject(tx, current.runtime_target_id);
  if (host === null) return HOST_ONLINE;
  if (proof.kind === 'same-epoch-exact') {
    return host.physicalEpoch === current.origin_physical_epoch &&
      proof.physicalEpoch === current.origin_physical_epoch &&
      proof.receiptStoreId === host.receiptStoreId
      ? null
      : 'an exact same-Epoch stop proof from the pinned online Host store';
  }
  return host.physicalEpoch !== current.origin_physical_epoch &&
    proof.successorPhysicalEpoch === host.physicalEpoch &&
    proof.receiptStoreId === host.receiptStoreId &&
    epochClosedPastCarriedGeneration(
      tx,
      host.deploymentId,
      current.runtime_target_id,
      current.origin_physical_epoch,
      proof.highestCarriedGeneration,
      host.connectionGeneration
    )
    ? null
    : 'a qualified successor Epoch whose predecessor closed past every carried effect generation';
};

export const SANDBOX_BINDING: DeclarativeLifecycleBinding<'Sandbox'> = {
  object: 'Sandbox',
  table: 'sandbox_runtime_records',
  scopes: ['nanohost'],
  initialStates: ['Allocating'],
  mode: 'in-place',
  versionKind: 'revision',
  subjectIdOf: (key) =>
    requireNonEmptyId(key?.sandboxRuntimeId, 'Execution', 'Sandbox', 'sandboxRuntimeId'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(
      `SELECT 1 FROM sandbox_runtime_records WHERE sandbox_runtime_id = ? LIMIT 1`,
      key.sandboxRuntimeId
    ) !== undefined,
  loadCurrent: (readTx, key, edgeId) => {
    const row = readTx.get<StoredSandboxRow>(
      `SELECT ${SELECT_STORED_SANDBOX_COLUMNS}
       FROM sandbox_runtime_records s
       WHERE s.sandbox_runtime_id = ?`,
      key.sandboxRuntimeId
    );
    if (!row) return null;
    decodeSandboxStateStrict(row, edgeId);
    return row;
  },
  decodeState: (row, edgeId) => decodeSandboxStateStrict(row, edgeId),
  decodeVersion: (row) => row.membership_revision,
  guards: {
    S1: sandboxReadyGuard,
    S2: ({ tx, current, patch, evidence }) =>
      !sandboxHostOnlineForStopOnOrigin(tx, current)
        ? 'its own Online Host Epoch (including pre-reattach boot survivor drain)'
        : evidence?.kind !== 'sandbox-stop-intent' ||
            evidence.sandboxRuntimeId !== current.sandbox_runtime_id ||
            evidence.physicalEpoch !== current.origin_physical_epoch ||
            typeof patch.stopDeadlineAt !== 'string' ||
            patch.stopDeadlineAt.length === 0
          ? 'a stop intent with bounded deadline on its own Host Epoch'
          : null,
    S3: ({ tx, current, evidence }) =>
      sandboxHostLossConfirmed(tx, current, evidence)
        ? null
        : 'Host loss or fence for this Sandbox Epoch',
    S4: ({ tx, current }) =>
      sandboxHostIsOnlineOnOrigin(tx, current) === null
        ? 'its own online Host Epoch'
        : current.whole_retirement_pinned !== 0 || current.drain_state !== 'accepting'
          ? 'an accepting untainted Sandbox'
          : sandboxIsEmpty({ tx, current, patch: { updatedAt: '' }, evidence: undefined, at: '' }),
    // The last member is already closing; its end follows in the same transaction.
    S5: ({ tx, current, evidence }) =>
      sandboxHostIsOnlineOnOrigin(tx, current) === null
        ? 'its own online Host Epoch'
        : openMembers(tx, current.sandbox_runtime_id, 'claimed') > 0 ||
            openMembers(tx, current.sandbox_runtime_id) !== 1
          ? 'exact last Closing member in the Sandbox'
          : current.whole_retirement_pinned !== 0 || current.drain_state !== 'accepting'
            ? 'a Sandbox that is not being retired'
            : evidence?.kind === 'sandbox-idle-quiescent' &&
                evidence.sandboxRuntimeId === current.sandbox_runtime_id &&
                evidence.physicalEpoch === current.origin_physical_epoch &&
                evidence.warmAuthorityConfirmed === true
              ? null
              : 'confirmed guest quiescence and continuing warm authority on its own Host Epoch',
    S6: ({ tx, current, patch }) =>
      !sandboxHostOnlineForStopOnOrigin(tx, current)
        ? 'its own Online Host Epoch (including pre-reattach boot survivor drain)'
        : openMembers(tx, current.sandbox_runtime_id) !== 0
          ? 'no member in the Sandbox'
          : typeof patch.stopDeadlineAt !== 'string' || patch.stopDeadlineAt.length === 0
            ? 'a bounded stop deadline'
            : null,
    S7: ({ tx, current, patch }) => {
      if (!sandboxHostOnlineForStopOnOrigin(tx, current)) {
        return 'its own Online Host Epoch (including pre-reattach boot survivor drain)';
      }
      if (typeof patch.stopDeadlineAt !== 'string' || patch.stopDeadlineAt.length === 0) {
        return 'a bounded stop deadline';
      }
      return patch.wholeRetirementPinned === 1 || current.whole_retirement_pinned === 1
        ? null
        : 'pinned whole withdrawal before Stopping an InUse Sandbox';
    },
    S8: ({ tx, current, evidence }) =>
      sandboxHostLossConfirmed(tx, current, evidence)
        ? null
        : 'Host loss or fence for this Sandbox Epoch',
    S9: ({ tx, current, evidence }) =>
      !sandboxHostLossConfirmed(tx, current, evidence)
        ? 'Host loss or fence for this Sandbox Epoch'
        : openMembers(tx, current.sandbox_runtime_id, 'claimed') > 0
          ? 'all Claimed participants moved to Closing in the same transaction'
          : null,
    S10: ({ tx, current, evidence, at }) => {
      if (sandboxHostLossConfirmed(tx, current, evidence)) return null;
      if (
        evidence?.kind === 'sandbox-stop-expired' &&
        evidence.sandboxRuntimeId === current.sandbox_runtime_id &&
        current.stop_deadline_at !== null &&
        Date.parse(at) >= Date.parse(current.stop_deadline_at)
      ) {
        return null;
      }
      if (
        evidence?.kind === 'sandbox-stop-ambiguous' &&
        evidence.sandboxRuntimeId === current.sandbox_runtime_id &&
        evidence.physicalEpoch === current.origin_physical_epoch
      ) {
        return null;
      }
      return 'Host loss, elapsed stop deadline, or ambiguous stop evidence on this Sandbox';
    },
    S11: ({ tx, current, patch, evidence }) => {
      const host = sandboxHostIsOnlineOnOrigin(tx, current);
      if (host === null) return 'its own online Host Epoch';
      if (
        evidence?.kind !== 'sandbox-present' ||
        evidence.sandboxRuntimeId !== current.sandbox_runtime_id ||
        evidence.physicalEpoch !== current.origin_physical_epoch ||
        evidence.receiptStoreId !== host.receiptStoreId
      ) {
        return 'a report from its own Host store and Epoch that this Sandbox is still there';
      }
      if (
        evidence.firstStopUnused !== true ||
        current.first_send_state === 'sent' ||
        current.delete_repeat_count !== 0
      ) {
        return 'an order to end it that Core never sent';
      }
      const { stopRequestId, stopDeadlineAt } = patch;
      return stopRequestId &&
        stopDeadlineAt &&
        (current.stop_request_id ?? stopRequestId) === stopRequestId &&
        (current.stop_deadline_at ?? stopDeadlineAt) === stopDeadlineAt
        ? null
        : 'its original stop request and deadline';
    },
    S12: sandboxStoppedGuard,
    S13: sandboxLostToStoppedGuard,
  },
  buildCreateStatement: (_readTx, key, initialState, data) => {
    if (initialState !== 'Allocating') {
      throw new LifecycleGateError(
        'Execution',
        'Sandbox',
        'state_mismatch',
        `Sandbox can only be created in Allocating state, not ${initialState}.`
      );
    }
    return {
      permits: [{ table: 'sandbox_runtime_records', action: 'INSERT' }],
      sql: `INSERT OR ABORT INTO sandbox_runtime_records (
              sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
              sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
              image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
              lifecycle_state, health_state, drain_state, cleanup_state,
              created_at, updated_at, create_request_id, alloc_deadline_at,
              first_send_state, membership_revision
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              'allocating', 'allocating', 'accepting', 'clean',
              ?, ?, ?, ?, ?, 0
            )`,
      params: [
        key.sandboxRuntimeId,
        data.runtimeTargetId,
        data.originPhysicalEpoch,
        data.sandboxBindingRef,
        data.sandboxIntegrationBindingRef,
        data.sandboxCompatibilityKey,
        data.imageDigest,
        data.environmentClass,
        data.maxOpenSessions,
        data.maxHarnesses,
        data.maxActiveTurns,
        data.createdAt,
        data.updatedAt,
        data.createRequestId ?? null,
        data.allocDeadlineAt ?? null,
        data.firstSendState ?? null,
      ],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const row = SANDBOX_BINDING.loadCurrent(readTx, key);
    if (
      !row ||
      decodeSandboxStateStrict(row) !== initialState ||
      row.runtime_target_id !== data.runtimeTargetId ||
      row.sandbox_binding_ref !== data.sandboxBindingRef
    ) {
      throw new LifecycleGateError(
        'Execution',
        'Sandbox',
        'state_mismatch',
        'Created Sandbox row failed post-insert verification.'
      );
    }
    return row;
  },
  buildTransitionStatement: (_readTx, key, current, currentState, nextState, patch, edgeId) => {
    if (currentState === 'Stopped') {
      throw new LifecycleGateError(
        'Execution',
        'Sandbox',
        'terminal_state_immutable',
        'Stopped Sandbox is terminal and immutable.',
        edgeId
      );
    }
    const nextSqlState = encodeSandboxSqlState(nextState, edgeId);
    const nextCleanupState: 'clean' | 'unknown' = nextSqlState === 'lost' ? 'unknown' : 'clean';
    const nextHealthState =
      patch.healthState ??
      (nextSqlState === 'open'
        ? 'ready'
        : nextSqlState === 'lost'
          ? 'unknown'
          : current.health_state);
    const nextDrainState =
      patch.drainState ??
      (nextSqlState === 'closing' || nextSqlState === 'lost' || nextSqlState === 'stopped'
        ? 'draining'
        : current.drain_state);
    // The order to end it can go out from now on, so the pause before its first repeat starts here.
    const nextRepeatAt =
      (nextSqlState === 'closing' || nextSqlState === 'lost') && current.delete_repeat_count === 0
        ? new Date(Date.parse(patch.updatedAt) + STOP_REPEAT_FIRST_PAUSE_MS).toISOString()
        : current.delete_next_repeat_at;
    return {
      permits: [{ table: 'sandbox_runtime_records', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT sandbox_runtime_records
            SET lifecycle_state = ?,
                health_state = ?,
                drain_state = ?,
                cleanup_state = ?,
                stop_request_id = ?,
                stop_deadline_at = ?,
                first_send_state = ?,
                membership_revision = membership_revision + 1,
                whole_retirement_pinned = ?,
                delete_repeat_count = ?,
                delete_next_repeat_at = ?,
                idle_expires_at = ?,
                updated_at = ?
            WHERE sandbox_runtime_id = ?
              AND lifecycle_state = ?
              AND membership_revision = ?`,
      params: [
        nextSqlState,
        nextHealthState,
        nextDrainState,
        nextCleanupState,
        patch.stopRequestId !== undefined ? patch.stopRequestId : current.stop_request_id,
        patch.stopDeadlineAt !== undefined ? patch.stopDeadlineAt : current.stop_deadline_at,
        patch.firstSendState !== undefined ? patch.firstSendState : current.first_send_state,
        patch.wholeRetirementPinned ?? current.whole_retirement_pinned,
        patch.deleteRepeatCount ?? current.delete_repeat_count,
        patch.deleteNextRepeatAt !== undefined ? patch.deleteNextRepeatAt : nextRepeatAt,
        patch.idleExpiresAt !== undefined ? patch.idleExpiresAt : current.idle_expires_at,
        patch.updatedAt,
        key.sandboxRuntimeId,
        current.lifecycle_state,
        current.membership_revision,
      ],
    };
  },
  verifyAfterTransition: (readTx, key, before, nextState, _patch, edgeId) => {
    const after = SANDBOX_BINDING.loadCurrent(readTx, key, edgeId);
    const derivedOpenEdge = edgeId === 'S4' || edgeId === 'S5';
    const stateOk = derivedOpenEdge
      ? after?.lifecycle_state === 'open'
      : after !== null && decodeSandboxStateStrict(after, edgeId) === nextState;
    if (
      !after ||
      !stateOk ||
      after.membership_revision !== before.membership_revision + 1 ||
      after.runtime_target_id !== before.runtime_target_id
    ) {
      throw new LifecycleGateError(
        'Execution',
        'Sandbox',
        'state_mismatch',
        'Sandbox post-transition verification failed.',
        edgeId
      );
    }
    return after;
  },
  buildFactStatement: (_readTx, key, current, currentState, patch) => {
    if (currentState === 'Stopped') {
      throw new LifecycleGateError(
        'Execution',
        'Sandbox',
        'terminal_state_immutable',
        'Stopped Sandbox cannot accept fact updates.'
      );
    }
    return {
      permits: [{ table: 'sandbox_runtime_records', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT sandbox_runtime_records
            SET drain_state = ?,
                first_send_state = ?,
                membership_revision = membership_revision + 1,
                whole_retirement_pinned = ?,
                adoption_boot_id = ?,
                adoption_membership_revision = ?,
                delete_repeat_count = ?,
                delete_next_repeat_at = ?,
                idle_expires_at = ?,
                updated_at = ?
            WHERE sandbox_runtime_id = ?
              AND lifecycle_state = ?
              AND membership_revision = ?`,
      params: [
        patch.drainState ?? current.drain_state,
        patch.firstSendState !== undefined ? patch.firstSendState : current.first_send_state,
        patch.wholeRetirementPinned ?? current.whole_retirement_pinned,
        patch.adoptionBootId !== undefined ? patch.adoptionBootId : current.adoption_boot_id,
        patch.adoptionMembershipRevision !== undefined
          ? patch.adoptionMembershipRevision
          : current.adoption_membership_revision,
        patch.deleteRepeatCount ?? current.delete_repeat_count,
        patch.deleteNextRepeatAt !== undefined
          ? patch.deleteNextRepeatAt
          : current.delete_next_repeat_at,
        patch.idleExpiresAt !== undefined ? patch.idleExpiresAt : current.idle_expires_at,
        patch.updatedAt,
        key.sandboxRuntimeId,
        current.lifecycle_state,
        current.membership_revision,
      ],
    };
  },
  verifyAfterFact: (readTx, key, before, currentState) => {
    const after = SANDBOX_BINDING.loadCurrent(readTx, key);
    if (
      !after ||
      decodeSandboxStateStrict(after) !== currentState ||
      after.membership_revision !== before.membership_revision + 1 ||
      after.runtime_target_id !== before.runtime_target_id
    ) {
      throw new LifecycleGateError(
        'Execution',
        'Sandbox',
        'state_mismatch',
        'Sandbox post-fact verification failed.'
      );
    }
    return after;
  },
};

// ===========================================================================
// SandboxParticipant (`sandbox_participants`)
// ===========================================================================

export type SandboxParticipantContractState = 'Claimed' | 'Closing' | 'Disposed';
export type SandboxParticipantSqlState = 'claimed' | 'closing' | 'disposed';

export interface SandboxParticipantSubjectKey {
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly sandboxId: string;
  readonly sandboxIncarnation: string;
  readonly participantId: string;
}

export interface StoredSandboxParticipantRow {
  readonly workspace_id: string;
  readonly db_generation: number;
  readonly sandbox_id: string;
  readonly sandbox_incarnation: string;
  readonly participant_id: string;
  readonly agent_id: string;
  readonly thread_id: string;
  readonly turn_id: string;
  readonly run_occurrence_id: string;
  readonly turn_occupied: 0 | 1;
  readonly task_id: string | null;
  readonly goal_id: string | null;
  readonly principal_id: string;
  readonly role: string;
  readonly sharing_group: string;
  readonly exposure_digest: string;
  readonly exposure_version: string;
  readonly physical_group_id: string;
  readonly original_launch_ref: string;
  readonly launch_spec_digest: string;
  readonly original_placement_ref: string;
  readonly attempt_id: string;
  readonly volume_id: string | null;
  readonly volume_generation: number | null;
  readonly storage_ref: string | null;
  readonly attachment_generation: number | null;
  readonly work_slot_ref: string | null;
  readonly harness_handle_id: string;
  readonly harness_instance_id: string;
  readonly harness_sequence: number;
  readonly state: SandboxParticipantSqlState;
  readonly schema_version: number;
}

export interface SandboxParticipantCreateData {
  readonly agentId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly runOccurrenceId: string;
  readonly turnOccupied: boolean;
  readonly taskId?: string | null | undefined;
  readonly goalId?: string | null | undefined;
  readonly principalId: string;
  readonly role: string;
  readonly sharingGroup: string;
  readonly exposureDigest: string;
  readonly exposureVersion: string;
  readonly physicalGroupId: string;
  readonly originalLaunchRef: string;
  readonly launchSpecDigest: string;
  readonly originalPlacementRef: string;
  readonly attemptId: string;
  readonly volumeId?: string | null | undefined;
  readonly volumeGeneration?: number | null | undefined;
  readonly storageRef?: string | null | undefined;
  readonly attachmentGeneration?: number | null | undefined;
  readonly workSlotRef?: string | null | undefined;
  readonly harnessHandleId: string;
  readonly harnessInstanceId: string;
  readonly harnessSequence: number;
}

export interface SandboxParticipantTransitionPatch {
  readonly turnOccupied?: boolean | undefined;
  readonly harnessSequence?: number | undefined;
}

export interface SandboxParticipantFactPatch {
  readonly turnId?: string | undefined;
  readonly runOccurrenceId?: string | undefined;
  readonly turnOccupied?: boolean | undefined;
  readonly attemptId?: string | undefined;
  readonly harnessSequence?: number | undefined;
}

const SELECT_STORED_PARTICIPANT_COLUMNS = `
  workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
  agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
  task_id, goal_id, principal_id, role, sharing_group,
  exposure_digest, exposure_version, physical_group_id, original_launch_ref,
  launch_spec_digest, original_placement_ref, attempt_id,
  volume_id, volume_generation, storage_ref, attachment_generation, work_slot_ref,
  harness_handle_id, harness_instance_id, harness_sequence, state, schema_version
`;

function decodeParticipantStateStrict(
  row: StoredSandboxParticipantRow,
  edgeId?: LifecycleEdgeId
): SandboxParticipantContractState {
  switch (row.state) {
    case 'claimed':
      return 'Claimed';
    case 'closing':
      return 'Closing';
    case 'disposed':
      if (row.turn_occupied !== 0) {
        throw new LifecycleGateError(
          'Execution',
          'SandboxParticipant',
          'state_mismatch',
          'Disposed SandboxParticipant cannot have turn_occupied=1.',
          edgeId
        );
      }
      return 'Disposed';
    default:
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'state_mismatch',
        `SandboxParticipant row has invalid state "${String(row.state)}".`,
        edgeId
      );
  }
}

function encodeParticipantSqlState(
  state: string,
  edgeId?: LifecycleEdgeId
): SandboxParticipantSqlState {
  switch (state) {
    case 'Claimed':
      return 'claimed';
    case 'Closing':
      return 'closing';
    case 'Disposed':
      return 'disposed';
    default:
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'state_mismatch',
        `Unsupported SandboxParticipant state "${state}".`,
        edgeId
      );
  }
}

export const SANDBOX_PARTICIPANT_BINDING: DeclarativeLifecycleBinding<'SandboxParticipant'> = {
  object: 'SandboxParticipant',
  table: 'sandbox_participants',
  scopes: ['nanohost'],
  initialStates: ['Claimed'],
  mode: 'in-place',
  versionKind: 'revision',
  subjectIdOf: (key) => {
    const ws = requireNonEmptyId(
      key?.workspaceId,
      'Execution',
      'SandboxParticipant',
      'workspaceId'
    );
    const sbx = requireNonEmptyId(key?.sandboxId, 'Execution', 'SandboxParticipant', 'sandboxId');
    const inc = requireNonEmptyId(
      key?.sandboxIncarnation,
      'Execution',
      'SandboxParticipant',
      'sandboxIncarnation'
    );
    const pid = requireNonEmptyId(
      key?.participantId,
      'Execution',
      'SandboxParticipant',
      'participantId'
    );
    if (!Number.isSafeInteger(key?.dbGeneration) || key.dbGeneration < 1) {
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'object_mismatch',
        'SandboxParticipant requires a positive integer dbGeneration.'
      );
    }
    return `${ws}:${key.dbGeneration}:${sbx}:${inc}:${pid}`;
  },
  hasPriorRecord: (readTx, key) =>
    readTx.get(
      `SELECT 1 FROM sandbox_participants
       WHERE workspace_id = ? AND db_generation = ? AND sandbox_id = ?
         AND sandbox_incarnation = ? AND participant_id = ?
       LIMIT 1`,
      key.workspaceId,
      key.dbGeneration,
      key.sandboxId,
      key.sandboxIncarnation,
      key.participantId
    ) !== undefined,
  loadCurrent: (readTx, key, edgeId) => {
    const row = readTx.get<StoredSandboxParticipantRow>(
      `SELECT ${SELECT_STORED_PARTICIPANT_COLUMNS}
       FROM sandbox_participants
       WHERE workspace_id = ? AND db_generation = ? AND sandbox_id = ?
         AND sandbox_incarnation = ? AND participant_id = ?`,
      key.workspaceId,
      key.dbGeneration,
      key.sandboxId,
      key.sandboxIncarnation,
      key.participantId
    );
    if (!row) return null;
    decodeParticipantStateStrict(row, edgeId);
    return row;
  },
  decodeState: (row, edgeId) => decodeParticipantStateStrict(row, edgeId),
  decodeVersion: (row) => row.harness_sequence,
  guards: {
    J1: ({ tx, current, evidence }) => {
      const sandbox = tx.get<{ readonly lifecycle_state: SandboxSqlState }>(
        `SELECT lifecycle_state FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`,
        current.sandbox_incarnation
      );
      if (!sandbox || sandbox.lifecycle_state === 'stopped') {
        return 'a non-Stopped parent Sandbox';
      }
      return evidence?.kind === 'participant-close' &&
        evidence.sandboxIncarnation === current.sandbox_incarnation &&
        evidence.participantId === current.participant_id &&
        evidence.closeRef.trim().length > 0
        ? null
        : 'a pinned participant close reference matching this member';
    },
    J2: ({ tx, current, evidence }) => {
      const sandbox = tx.get<{
        readonly runtime_target_id: string;
        readonly origin_physical_epoch: string;
        readonly lifecycle_state: SandboxSqlState;
      }>(
        `SELECT runtime_target_id, origin_physical_epoch, lifecycle_state
         FROM sandbox_runtime_records
         WHERE sandbox_runtime_id = ?`,
        current.sandbox_incarnation
      );
      if (!sandbox) return 'the parent Sandbox record';
      if (
        evidence?.kind !== 'participant-dispose' ||
        evidence.sandboxIncarnation !== current.sandbox_incarnation ||
        evidence.participantId !== current.participant_id ||
        evidence.workspaceCleanupVerified !== true
      ) {
        return 'verified Workspace cleanup and a positive J2 disposal proof for this participant';
      }
      const { proof } = evidence;
      if (proof.kind === 'never-sent-pre-t1') {
        return proof.noAuthorizedLaunchProved === true
          ? null
          : 'proved unused pre-T1 placement exclusion';
      }
      if (proof.kind === 'member-stopped') {
        const host = onlineHostSubject(tx, sandbox.runtime_target_id);
        return host !== null &&
          host.physicalEpoch === sandbox.origin_physical_epoch &&
          proof.physicalEpoch === sandbox.origin_physical_epoch &&
          proof.receiptStoreId === host.receiptStoreId
          ? null
          : 'an attributed member stop from the pinned online Host store and Epoch';
      }
      // proof.kind === 'whole-cover'
      if (sandbox.lifecycle_state === 'stopped') return null;
      if (sandbox.lifecycle_state === 'lost') {
        if (proof.hostFenced === true) {
          const host = hostLifecycleRow(tx, sandbox.runtime_target_id);
          return host?.lifecycle_state === 'Fenced' ? null : 'a Fenced Host whole cover';
        }
        const host = onlineHostSubject(tx, sandbox.runtime_target_id);
        if (host === null) return 'an online Host or Fenced Host proving whole-Sandbox cover';
        if (
          proof.physicalEpoch === sandbox.origin_physical_epoch &&
          host.physicalEpoch === sandbox.origin_physical_epoch &&
          proof.receiptStoreId === host.receiptStoreId
        ) {
          return null;
        }
        if (
          proof.physicalEpoch === host.physicalEpoch &&
          host.physicalEpoch !== sandbox.origin_physical_epoch &&
          proof.receiptStoreId === host.receiptStoreId &&
          proof.highestCarriedGeneration !== undefined &&
          epochClosedPastCarriedGeneration(
            tx,
            host.deploymentId,
            sandbox.runtime_target_id,
            sandbox.origin_physical_epoch,
            proof.highestCarriedGeneration,
            host.connectionGeneration
          )
        ) {
          return null;
        }
      }
      return 'a Stopped parent Sandbox or qualified whole-Sandbox release cover';
    },
  },
  buildCreateStatement: (_readTx, key, initialState, data) => {
    if (initialState !== 'Claimed') {
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'state_mismatch',
        `SandboxParticipant can only be created in Claimed state, not ${initialState}.`
      );
    }
    return {
      permits: [{ table: 'sandbox_participants', action: 'INSERT' }],
      sql: `INSERT OR ABORT INTO sandbox_participants (
              workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
              agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
              task_id, goal_id, principal_id, role, sharing_group,
              exposure_digest, exposure_version, physical_group_id, original_launch_ref,
              launch_spec_digest, original_placement_ref, attempt_id,
              volume_id, volume_generation, storage_ref, attachment_generation, work_slot_ref,
              harness_handle_id, harness_instance_id, harness_sequence, state, schema_version
            ) VALUES (
              ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?,
              ?, ?, ?, ?, ?,
              ?, ?, ?, 'claimed', 1
            )`,
      params: [
        key.workspaceId,
        key.dbGeneration,
        key.sandboxId,
        key.sandboxIncarnation,
        key.participantId,
        data.agentId,
        data.threadId,
        data.turnId,
        data.runOccurrenceId,
        data.turnOccupied ? 1 : 0,
        data.taskId ?? null,
        data.goalId ?? null,
        data.principalId,
        data.role,
        data.sharingGroup,
        data.exposureDigest,
        data.exposureVersion,
        data.physicalGroupId,
        data.originalLaunchRef,
        data.launchSpecDigest,
        data.originalPlacementRef,
        data.attemptId,
        data.volumeId ?? null,
        data.volumeGeneration ?? null,
        data.storageRef ?? null,
        data.attachmentGeneration ?? null,
        data.workSlotRef ?? null,
        data.harnessHandleId,
        data.harnessInstanceId,
        data.harnessSequence,
      ],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const row = SANDBOX_PARTICIPANT_BINDING.loadCurrent(readTx, key);
    if (
      !row ||
      decodeParticipantStateStrict(row) !== initialState ||
      row.original_launch_ref !== data.originalLaunchRef ||
      row.attempt_id !== data.attemptId
    ) {
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'state_mismatch',
        'Created SandboxParticipant row failed post-insert verification.'
      );
    }
    return row;
  },
  buildTransitionStatement: (_readTx, key, current, currentState, nextState, patch, edgeId) => {
    if (currentState === 'Disposed') {
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'terminal_state_immutable',
        'Disposed SandboxParticipant is terminal and immutable.',
        edgeId
      );
    }
    const nextSqlState = encodeParticipantSqlState(nextState, edgeId);
    const nextSequence = patch.harnessSequence ?? current.harness_sequence + 1;
    if (!Number.isSafeInteger(nextSequence) || nextSequence < current.harness_sequence) {
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'revision_conflict',
        'SandboxParticipant transition cannot lower harness_sequence.',
        edgeId
      );
    }
    const nextTurnOccupied =
      nextSqlState === 'disposed'
        ? 0
        : patch.turnOccupied !== undefined
          ? patch.turnOccupied
            ? 1
            : 0
          : current.turn_occupied;
    return {
      permits: [{ table: 'sandbox_participants', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT sandbox_participants
            SET state = ?,
                turn_occupied = ?,
                harness_sequence = ?
            WHERE workspace_id = ?
              AND db_generation = ?
              AND sandbox_id = ?
              AND sandbox_incarnation = ?
              AND participant_id = ?
              AND state = ?
              AND harness_sequence = ?`,
      params: [
        nextSqlState,
        nextTurnOccupied,
        nextSequence,
        key.workspaceId,
        key.dbGeneration,
        key.sandboxId,
        key.sandboxIncarnation,
        key.participantId,
        current.state,
        current.harness_sequence,
      ],
    };
  },
  verifyAfterTransition: (readTx, key, before, nextState, patch, edgeId) => {
    const after = SANDBOX_PARTICIPANT_BINDING.loadCurrent(readTx, key, edgeId);
    const expectedSeq = patch.harnessSequence ?? before.harness_sequence + 1;
    if (
      !after ||
      decodeParticipantStateStrict(after, edgeId) !== nextState ||
      after.harness_sequence !== expectedSeq ||
      after.original_launch_ref !== before.original_launch_ref
    ) {
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'state_mismatch',
        'SandboxParticipant post-transition verification failed.',
        edgeId
      );
    }
    return after;
  },
  buildFactStatement: (_readTx, key, current, currentState, patch) => {
    if (currentState === 'Disposed') {
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'terminal_state_immutable',
        'Disposed SandboxParticipant cannot accept fact updates.'
      );
    }
    const nextSequence = patch.harnessSequence ?? current.harness_sequence + 1;
    if (!Number.isSafeInteger(nextSequence) || nextSequence < current.harness_sequence) {
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'revision_conflict',
        'SandboxParticipant fact update cannot lower harness_sequence.'
      );
    }
    return {
      permits: [{ table: 'sandbox_participants', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT sandbox_participants
            SET turn_id = ?,
                run_occurrence_id = ?,
                turn_occupied = ?,
                attempt_id = ?,
                harness_sequence = ?
            WHERE workspace_id = ?
              AND db_generation = ?
              AND sandbox_id = ?
              AND sandbox_incarnation = ?
              AND participant_id = ?
              AND state = ?
              AND harness_sequence = ?`,
      params: [
        patch.turnId ?? current.turn_id,
        patch.runOccurrenceId ?? current.run_occurrence_id,
        patch.turnOccupied !== undefined ? (patch.turnOccupied ? 1 : 0) : current.turn_occupied,
        patch.attemptId ?? current.attempt_id,
        nextSequence,
        key.workspaceId,
        key.dbGeneration,
        key.sandboxId,
        key.sandboxIncarnation,
        key.participantId,
        current.state,
        current.harness_sequence,
      ],
    };
  },
  verifyAfterFact: (readTx, key, before, currentState, patch) => {
    const after = SANDBOX_PARTICIPANT_BINDING.loadCurrent(readTx, key);
    const expectedSeq = patch.harnessSequence ?? before.harness_sequence + 1;
    if (
      !after ||
      decodeParticipantStateStrict(after) !== currentState ||
      after.harness_sequence !== expectedSeq ||
      after.original_launch_ref !== before.original_launch_ref
    ) {
      throw new LifecycleGateError(
        'Execution',
        'SandboxParticipant',
        'state_mismatch',
        'SandboxParticipant post-fact verification failed.'
      );
    }
    return after;
  },
};
