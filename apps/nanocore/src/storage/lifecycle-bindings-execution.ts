import { type LifecycleEdgeId, LifecycleGateError } from '@openkit/protocol';
import type { StorageReadTx } from './control-store.js';
import {
  type DeclarativeLifecycleBinding,
  type EdgeGuard,
  requireNonEmptyId,
  ruleNotWritten,
  startStateOnly,
} from './lifecycle-binding.js';

/**
 * What the Host reported about one subject. The database records what Core decided, so only a report
 * can say what is true on the machine.
 *
 * `physicalEpoch` names the running Host that reported. A report of another Epoch is about another
 * machine state and refuses. It is null only where the operation does not carry one yet.
 */
export interface HostReport {
  readonly reports: 'ready' | 'stopped' | 'detached' | 'lost' | 'erased';
  readonly physicalEpoch: string | null;
}

/** Physical Epoch of a Host that is Online, ready, predecessor-fenced, and on an open connection generation. */
function onlineEpoch(
  tx: StorageReadTx,
  runtimeTargetId: string,
  deploymentId?: string
): string | null {
  const row = tx.get<{
    readonly deployment_id: string;
    readonly physical_epoch: string | null;
    readonly connection_generation: number;
  }>(
    `SELECT deployment_id, physical_epoch, connection_generation
     FROM nanohost_runtime_targets
     WHERE target_id = ?
       AND lifecycle_state = 'Online'
       AND ready = 1
       AND predecessor_fenced = 1
       AND physical_epoch IS NOT NULL`,
    runtimeTargetId
  );
  if (!row || !row.physical_epoch) return null;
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
  return row.physical_epoch;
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
  delete_request_id, delete_deadline_at, host_store_id, delete_loss_reason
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

function volumeIsMaterialized(row: StoredVolumeRow): boolean {
  return Boolean(row.host_store_id) || targetsHaveInitializedEntry(row.targets_json);
}

const volumeMayAttach: EdgeGuard<'Volume'> = ({ tx, current, patch, evidence }) => {
  const epoch = onlineEpoch(tx, current.runtime_target_id, current.deployment_id);
  if (epoch === null) return HOST_ONLINE;
  if (evidence?.reports !== 'ready' || evidence.physicalEpoch !== epoch) {
    return 'a live online Host Epoch matching the attachment';
  }
  if (heldBySandbox(tx, current) || hasActiveParticipantForVolume(tx, current.storage_ref)) {
    return 'no other Sandbox on the Volume';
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
  const epoch = onlineEpoch(tx, current.runtime_target_id, current.deployment_id);
  if (epoch === null) return HOST_ONLINE;
  if (!attachedSandboxIsStopped(tx, current)) return 'the attached Sandbox to be stopped';
  return evidence?.reports === 'detached' && evidence.physicalEpoch === epoch
    ? null
    : 'a report of the online Host that nothing uses the Volume';
};

const volumeMayBeLost: EdgeGuard<'Volume'> = ({ tx, current }) =>
  attachedSandboxIsStopped(tx, current) ? null : 'the attached Sandbox to be stopped';

const volumeWasMaterialized: EdgeGuard<'Volume'> = ({ current }) =>
  volumeIsMaterialized(current)
    ? null
    : 'a materialized Volume (uninitialized Volumes delete through V6)';

const volumeWasNeverUsed: EdgeGuard<'Volume'> = ({ current }) =>
  volumeIsMaterialized(current) ? 'a Volume that no Host initialized' : null;

const volumeIsErased: EdgeGuard<'Volume'> = ({ tx, current, evidence }) => {
  const epoch = onlineEpoch(tx, current.runtime_target_id, current.deployment_id);
  if (epoch === null) return HOST_ONLINE;
  return evidence?.reports === 'erased' && evidence.physicalEpoch === epoch
    ? null
    : 'a report of the online Host Epoch that the Volume is erased';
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
    V3: volumeMayBeLost,
    V4: startStateOnly,
    V5: volumeWasMaterialized,
    V6: volumeWasNeverUsed,
    V7: volumeIsErased,
    V8: startStateOnly,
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
    if (
      patch.targetsJson !== undefined &&
      targetsHaveInitializedEntry(patch.targetsJson) &&
      !targetsHaveInitializedEntry(current.targets_json) &&
      onlineEpoch(readTx, current.runtime_target_id, current.deployment_id) === null
    ) {
      throw new LifecycleGateError(
        'Execution',
        'Volume',
        'state_mismatch',
        'Volume target initialization requires an online Host.'
      );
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
     AND p.state IN ('claimed', 'closing')
     AND p.turn_occupied = 1) AS occupied_participant_count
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

function sandboxHostIsOnline(tx: StorageReadTx, sandbox: StoredSandboxRow): boolean {
  return onlineEpoch(tx, sandbox.runtime_target_id) !== null;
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

/** The report comes from the Epoch that created this Sandbox, and that Epoch is still online. */
const reportedByItsEpoch =
  (reports: 'ready' | 'stopped'): EdgeGuard<'Sandbox'> =>
  ({ tx, current, evidence }) =>
    onlineEpoch(tx, current.runtime_target_id) === current.origin_physical_epoch &&
    evidence?.reports === reports &&
    evidence.physicalEpoch === current.origin_physical_epoch
      ? null
      : `a report of its own Host Epoch that the Sandbox is ${reports}`;

const sandboxHostOnline: EdgeGuard<'Sandbox'> = ({ tx, current }) =>
  sandboxHostIsOnline(tx, current) ? null : HOST_ONLINE;

const sandboxIsEmpty: EdgeGuard<'Sandbox'> = ({ tx, current }) =>
  openMembers(tx, current.sandbox_runtime_id) === 0 ? null : 'no member in the Sandbox';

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
    S1: reportedByItsEpoch('ready'),
    S2: sandboxHostOnline,
    S3: startStateOnly,
    S4: sandboxIsEmpty,
    // The last member is already closing; its end follows in the same transaction.
    S5: ({ tx, current }) =>
      !sandboxHostIsOnline(tx, current)
        ? HOST_ONLINE
        : openMembers(tx, current.sandbox_runtime_id, 'claimed') > 0 ||
            openMembers(tx, current.sandbox_runtime_id) > 1
          ? 'no other member in the Sandbox'
          : current.whole_retirement_pinned
            ? 'a Sandbox that is not being retired'
            : null,
    S6: (input) => sandboxHostOnline(input) ?? sandboxIsEmpty(input),
    S7: sandboxHostOnline,
    S8: startStateOnly,
    S9: startStateOnly,
    S10: startStateOnly,
    S11: ruleNotWritten,
    S12: (input) => reportedByItsEpoch('stopped')(input) ?? sandboxIsEmpty(input),
    S13: ruleNotWritten,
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
    J1: startStateOnly,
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
      if (evidence?.reports === 'stopped') {
        const epoch = onlineEpoch(tx, sandbox.runtime_target_id);
        return epoch !== null &&
          epoch === sandbox.origin_physical_epoch &&
          evidence.physicalEpoch === sandbox.origin_physical_epoch
          ? null
          : 'a stop report from the online Host Epoch that owns the Sandbox';
      }
      if (evidence?.reports === 'lost') {
        return sandbox.lifecycle_state === 'lost' ||
          sandbox.lifecycle_state === 'stopped' ||
          onlineEpoch(tx, sandbox.runtime_target_id) === null
          ? null
          : 'a lost or stopped parent Sandbox or an unavailable Host';
      }
      return 'a report that the member has stopped or its Host is lost';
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
