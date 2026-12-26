import { isEntityId, type LifecycleEdgeId, LifecycleGateError } from '@openkit/protocol';
import type { StorageReadTx } from './control-store.js';
import {
  type DeclarativeLifecycleBinding,
  type EdgeGuard,
  requireNonEmptyId,
} from './lifecycle-binding.js';

export type HostLifecycleState = 'Online' | 'Unreachable' | 'Fenced';

/** Canonical stored `nanohost_runtime_targets` row loaded privately by the runner. */
export interface StoredHostRow {
  readonly target_id: string;
  readonly identity_id: string;
  readonly deployment_id: string;
  readonly connection_generation: number;
  readonly predecessor_fenced: 0 | 1;
  readonly ready: 0 | 1;
  readonly fresh_empty: 0 | 1;
  readonly physical_epoch: string | null;
  readonly receipt_store_id: string | null;
  readonly observed_at: string;
  readonly slot_count: number;
  readonly last_fresh_ready_at: string | null;
  readonly vault_epoch_fence_json: string | null;
  readonly lifecycle_state: HostLifecycleState;
  readonly reattach_pending: 0 | 1;
}

export interface HostCreateData {
  readonly identityId: string;
  readonly deploymentId: string;
  readonly observedAt: string;
  readonly slotCount: number;
}

export interface HostTransitionPatch {
  readonly connectionGeneration?: number | undefined;
  readonly predecessorFenced: boolean;
  readonly ready: boolean;
  readonly freshEmpty: boolean;
  readonly physicalEpoch: string | null;
  readonly receiptStoreId?: string | null | undefined;
  readonly observedAt: string;
  readonly slotCount?: number | undefined;
  readonly lastFreshReadyAt?: string | null | undefined;
  readonly vaultEpochFenceJson?: string | null | undefined;
  readonly reattachPending: boolean;
}

/** Authenticated or attested evidence required by each Host lifecycle edge (CR-HOST-GUARD-1222). */
export type HostEdgeEvidence =
  | {
      readonly kind: 'host-loss';
      readonly cause: 'lease-expired' | 'boot-changed' | 'self-fence' | 'store-loss';
      readonly expectedPhysicalEpoch: string;
    }
  | {
      readonly kind: 'host-ready';
      readonly connectionGeneration: number;
      readonly physicalEpoch: string;
      readonly receiptStoreId: string;
      readonly hostSequence: number;
      readonly freshEmpty: boolean;
      readonly liveSandboxes: readonly string[];
      readonly liveMounts: readonly string[];
    }
  | {
      readonly kind: 'host-fence';
      readonly physicalIsolationAttested: true;
      readonly credentialRotationAttested: true;
    };

export interface HostFactPatch {
  readonly connectionGeneration?: number | undefined;
  readonly predecessorFenced?: boolean | undefined;
  readonly ready?: boolean | undefined;
  readonly freshEmpty?: boolean | undefined;
  readonly physicalEpoch?: string | null | undefined;
  readonly receiptStoreId?: string | null | undefined;
  readonly hostSequence?: number | undefined;
  readonly observedAt?: string | undefined;
  readonly slotCount?: number | undefined;
  readonly lastFreshReadyAt?: string | null | undefined;
  readonly vaultEpochFenceJson?: string | null | undefined;
  readonly reattachPending?: boolean | undefined;
}

const SELECT_STORED_HOST_COLUMNS = `
  target_id, identity_id, deployment_id, connection_generation,
  predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
  observed_at, slot_count, last_fresh_ready_at, vault_epoch_fence_json,
  lifecycle_state, reattach_pending
`;

const VALID_HOST_STATES = new Set<HostLifecycleState>(['Online', 'Unreachable', 'Fenced']);

export function hostVersionToken(state: HostLifecycleState, connectionGeneration: number): string {
  return `${state}:${connectionGeneration}`;
}

function decodeHostStateStrict(row: StoredHostRow, edgeId?: LifecycleEdgeId): HostLifecycleState {
  if (!VALID_HOST_STATES.has(row.lifecycle_state)) {
    throw new LifecycleGateError(
      'Hosts',
      'Host',
      'state_mismatch',
      `Host row has invalid lifecycle_state "${String(row.lifecycle_state)}".`,
      edgeId
    );
  }
  if (row.ready === 1 && row.lifecycle_state !== 'Online') {
    throw new LifecycleGateError(
      'Hosts',
      'Host',
      'state_mismatch',
      'Non-Online Host row cannot report ready=1.',
      edgeId
    );
  }
  if (row.lifecycle_state === 'Fenced' && (row.ready === 1 || row.physical_epoch !== null)) {
    throw new LifecycleGateError(
      'Hosts',
      'Host',
      'state_mismatch',
      'Fenced Host row must not carry readiness or a live physical epoch.',
      edgeId
    );
  }
  return row.lifecycle_state;
}

const RECEIPT_STORE_ID_RE = /^[0-9a-f]{64}$/;

/** Canonical original-commit key scoping Host readiness sequence per target, store, and boot Epoch. */
export function hostReadinessSequenceKey(
  targetId: string,
  receiptStoreId: string,
  physicalEpoch: string,
  hostSequence: number
): string {
  return `host-readiness-seq:${targetId}:${receiptStoreId}:${physicalEpoch}:${hostSequence}`;
}

function maxSequenceForPrefix(tx: StorageReadTx, prefix: string): number {
  const row = tx.get<{ readonly originalKey: string }>(
    `SELECT original_key AS originalKey
     FROM lifecycle_original_commits
     WHERE original_key BETWEEN ? AND ?
     ORDER BY length(original_key) DESC, original_key DESC
     LIMIT 1`,
    `${prefix}1`,
    `${prefix}:`
  );
  if (!row) return 0;
  const parsed = Number(row.originalKey.slice(prefix.length));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.MAX_SAFE_INTEGER;
}

/** Highest accepted Host readiness sequence for this target, receipt store, and boot Epoch. */
export function maxHostReadinessSequence(
  tx: StorageReadTx,
  targetId: string,
  receiptStoreId: string,
  physicalEpoch: string
): number {
  const scoped = maxSequenceForPrefix(
    tx,
    `host-readiness-seq:${targetId}:${receiptStoreId}:${physicalEpoch}:`
  );
  const legacy = maxSequenceForPrefix(tx, `host-readiness-seq:${targetId}:${physicalEpoch}:`);
  return Math.max(scoped, legacy);
}

/** True when `physicalEpoch` was previously admitted on this target and has not been fenced. */
export function isKnownUnfencedPhysicalEpoch(
  tx: StorageReadTx,
  deploymentId: string,
  targetId: string,
  physicalEpoch: string
): boolean {
  return (
    tx.get(
      `SELECT 1 FROM nanohost_physical_epochs
       WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?
         AND fenced_by_epoch IS NULL
       LIMIT 1`,
      deploymentId,
      targetId,
      physicalEpoch
    ) !== undefined
  );
}

/** True when Core admitted `physicalEpoch` for this target, even after a newer Host process replaced it. */
export function isAdmittedPhysicalEpoch(
  tx: StorageReadTx,
  deploymentId: string,
  targetId: string,
  physicalEpoch: string
): boolean {
  return (
    tx.get(
      `SELECT 1 FROM nanohost_physical_epochs
       WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?
       LIMIT 1`,
      deploymentId,
      targetId,
      physicalEpoch
    ) !== undefined
  );
}

function maxClosedGeneration(tx: StorageReadTx, deploymentId: string, targetId: string): number {
  return (
    tx.get<{ readonly closedUpToGeneration: number | null }>(
      `SELECT MAX(closed_up_to_generation) AS closedUpToGeneration
       FROM nanohost_physical_epochs
       WHERE deployment_id = ? AND runtime_target_id = ?`,
      deploymentId,
      targetId
    )?.closedUpToGeneration ?? 0
  );
}

function isPhysicalEpochFenced(
  tx: StorageReadTx,
  deploymentId: string,
  targetId: string,
  physicalEpoch: string
): boolean {
  return (
    tx.get(
      `SELECT 1 FROM nanohost_physical_epochs
       WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?
         AND fenced_by_epoch IS NOT NULL
       LIMIT 1`,
      deploymentId,
      targetId,
      physicalEpoch
    ) !== undefined
  );
}

function unquarantinedHostWorkReason(
  tx: StorageReadTx,
  targetId: string,
  includeFenceVolumes: boolean
): string | null {
  if (
    tx.get(
      `SELECT 1 FROM sandbox_runtime_records
       WHERE runtime_target_id = ?
         AND lifecycle_state IN ('allocating', 'open', 'closing')
       LIMIT 1`,
      targetId
    ) !== undefined
  ) {
    return 'all live Sandboxes on this Host to be quarantined as Lost in the same transaction';
  }
  if (
    tx.get(
      `SELECT 1 FROM sandbox_participants p
       JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = p.sandbox_incarnation
       WHERE s.runtime_target_id = ? AND p.state = 'claimed'
       LIMIT 1`,
      targetId
    ) !== undefined
  ) {
    return 'all Claimed participants on this Host to be moved to Closing in the same transaction';
  }
  if (
    includeFenceVolumes &&
    tx.get(
      `SELECT 1 FROM worker_storage_bindings
       WHERE runtime_target_id = ?
         AND (state = 'purge-pending' OR (state = 'idle' AND host_store_id IS NOT NULL))
       LIMIT 1`,
      targetId
    ) !== undefined
  ) {
    return 'all pinned idle or deleting Volumes on this Host to be marked Lost in the same transaction';
  }
  return null;
}

const hostLossQuarantinesLiveWork: EdgeGuard<'Host'> = ({ tx, current, patch, evidence }) => {
  if (evidence?.kind !== 'host-loss') {
    return 'an authenticated Host loss cause bound to the current physical Epoch';
  }
  if (
    current.physical_epoch === null ||
    evidence.expectedPhysicalEpoch !== current.physical_epoch
  ) {
    return 'the current admitted physical Epoch of the Online Host';
  }
  if (patch.ready || patch.physicalEpoch !== null || patch.reattachPending) {
    return 'Host loss patch clearing readiness, physical Epoch, and reattach state';
  }
  return unquarantinedHostWorkReason(tx, current.target_id, false);
};

const isolationIsAttested: EdgeGuard<'Host'> = ({ tx, current, patch, evidence }) => {
  if (
    evidence?.kind !== 'host-fence' ||
    evidence.physicalIsolationAttested !== true ||
    evidence.credentialRotationAttested !== true
  ) {
    return 'an attestation that the Host is isolated and its credentials are rotated';
  }
  if (
    patch.ready ||
    patch.physicalEpoch !== null ||
    !patch.predecessorFenced ||
    patch.reattachPending
  ) {
    return 'Host fence patch clearing readiness and physical Epoch with predecessor fenced';
  }
  return unquarantinedHostWorkReason(tx, current.target_id, true);
};

const reportsReadyFromItsOwnStore: EdgeGuard<'Host'> = ({ tx, current, patch, evidence }) => {
  if (evidence?.kind !== 'host-ready') {
    return 'an authenticated Host ready report with sequence, store, and inventory';
  }
  if (!patch.ready || !patch.predecessorFenced || !patch.physicalEpoch) {
    return 'a ready report with fenced predecessor and one physical Epoch';
  }
  if (
    !isEntityId('hepoch', evidence.physicalEpoch) ||
    evidence.physicalEpoch !== patch.physicalEpoch
  ) {
    return 'a valid physical Epoch matching the ready patch';
  }
  if (
    typeof evidence.receiptStoreId !== 'string' ||
    !RECEIPT_STORE_ID_RE.test(evidence.receiptStoreId) ||
    patch.receiptStoreId !== evidence.receiptStoreId
  ) {
    return 'a valid receipt store identifier matching the ready patch';
  }
  if (current.receipt_store_id !== null && evidence.receiptStoreId !== current.receipt_store_id) {
    return 'the receipt store that this Host registered';
  }
  const nextGeneration = patch.connectionGeneration ?? current.connection_generation;
  if (
    nextGeneration !== current.connection_generation ||
    evidence.connectionGeneration !== current.connection_generation
  ) {
    return 'the current allocated connection generation';
  }
  if (nextGeneration <= maxClosedGeneration(tx, current.deployment_id, current.target_id)) {
    return 'an open connection generation newer than the recorded closure floor';
  }
  if (isPhysicalEpochFenced(tx, current.deployment_id, current.target_id, evidence.physicalEpoch)) {
    return 'an unfenced physical Epoch';
  }
  if (
    !Number.isSafeInteger(evidence.hostSequence) ||
    evidence.hostSequence < 1 ||
    evidence.hostSequence <=
      maxHostReadinessSequence(
        tx,
        current.target_id,
        evidence.receiptStoreId,
        evidence.physicalEpoch
      )
  ) {
    return 'a strictly newer Host readiness sequence for this store and boot Epoch';
  }
  if (!evidence.liveSandboxes.every((id) => isEntityId('sbxi', id))) {
    return 'valid Sandbox incarnation identifiers in the Host inventory';
  }
  const emptyInventory = evidence.liveSandboxes.length === 0 && evidence.liveMounts.length === 0;
  if (evidence.freshEmpty !== patch.freshEmpty || evidence.freshEmpty !== emptyInventory) {
    return 'a consistent freshEmpty flag matching the reported Host inventory';
  }
  if (
    !emptyInventory &&
    !isKnownUnfencedPhysicalEpoch(
      tx,
      current.deployment_id,
      current.target_id,
      evidence.physicalEpoch
    )
  ) {
    return 'an empty inventory for a new physical boot Epoch';
  }
  return null;
};

export const HOST_BINDING: DeclarativeLifecycleBinding<'Host'> = {
  object: 'Host',
  table: 'nanohost_runtime_targets',
  scopes: ['nanohost'],
  initialStates: ['Unreachable'],
  mode: 'in-place',
  versionKind: 'generation',
  subjectIdOf: (key) => requireNonEmptyId(key?.targetId, 'Hosts', 'Host', 'targetId'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(
      `SELECT 1 FROM nanohost_runtime_targets WHERE target_id = ? LIMIT 1`,
      key.targetId
    ) !== undefined,
  loadCurrent: (readTx, key, edgeId) => {
    const row = readTx.get<StoredHostRow>(
      `SELECT ${SELECT_STORED_HOST_COLUMNS} FROM nanohost_runtime_targets WHERE target_id = ?`,
      key.targetId
    );
    if (!row) return null;
    decodeHostStateStrict(row, edgeId);
    return row;
  },
  decodeState: (row, edgeId) => decodeHostStateStrict(row, edgeId),
  decodeVersion: (row) => hostVersionToken(decodeHostStateStrict(row), row.connection_generation),
  guards: {
    H1: hostLossQuarantinesLiveWork,
    H2: reportsReadyFromItsOwnStore,
    H3: isolationIsAttested,
    H4: isolationIsAttested,
  },
  buildCreateStatement: (_readTx, key, initialState, data) => {
    if (initialState !== 'Unreachable') {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'state_mismatch',
        `Host can only be created in Unreachable state, not ${initialState}.`
      );
    }
    if (!Number.isSafeInteger(data.slotCount) || data.slotCount < 1) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'state_mismatch',
        'Host creation requires a positive integer slotCount.'
      );
    }
    return {
      permits: [{ table: 'nanohost_runtime_targets', action: 'INSERT' }],
      sql: `INSERT OR ABORT INTO nanohost_runtime_targets (
              target_id, identity_id, deployment_id, connection_generation,
              predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
              observed_at, slot_count, last_fresh_ready_at, vault_epoch_fence_json,
              lifecycle_state, reattach_pending
            ) VALUES (?, ?, ?, 1, 0, 0, 0, NULL, NULL, ?, ?, NULL, NULL, 'Unreachable', 0)`,
      params: [key.targetId, data.identityId, data.deploymentId, data.observedAt, data.slotCount],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const row = HOST_BINDING.loadCurrent(readTx, key);
    if (
      !row ||
      decodeHostStateStrict(row) !== initialState ||
      row.identity_id !== data.identityId ||
      row.deployment_id !== data.deploymentId ||
      row.connection_generation !== 1 ||
      row.ready !== 0 ||
      row.physical_epoch !== null
    ) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'state_mismatch',
        'Created Host row failed post-insert verification.'
      );
    }
    return row;
  },
  buildTransitionStatement: (_readTx, key, current, currentState, nextState, patch, edgeId) => {
    if (currentState === 'Fenced') {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'terminal_state_immutable',
        'Fenced Host is terminal and immutable.',
        edgeId
      );
    }
    const nextGeneration = patch.connectionGeneration ?? current.connection_generation;
    if (!Number.isSafeInteger(nextGeneration) || nextGeneration < current.connection_generation) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'generation_conflict',
        'Host transition cannot lower connection_generation.',
        edgeId
      );
    }
    if (nextState !== 'Online' && patch.ready) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'state_mismatch',
        `Host transitioning to ${nextState} cannot set ready=true.`,
        edgeId
      );
    }
    if (nextState === 'Fenced' && patch.physicalEpoch !== null) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'state_mismatch',
        'Fenced Host must clear physical_epoch.',
        edgeId
      );
    }
    return {
      permits: [{ table: 'nanohost_runtime_targets', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT nanohost_runtime_targets
            SET connection_generation = ?,
                predecessor_fenced = ?,
                ready = ?,
                fresh_empty = ?,
                physical_epoch = ?,
                receipt_store_id = ?,
                observed_at = ?,
                slot_count = ?,
                last_fresh_ready_at = ?,
                vault_epoch_fence_json = ?,
                lifecycle_state = ?,
                reattach_pending = ?
            WHERE target_id = ?
              AND lifecycle_state = ?
              AND connection_generation = ?`,
      params: [
        nextGeneration,
        patch.predecessorFenced ? 1 : 0,
        patch.ready ? 1 : 0,
        patch.freshEmpty ? 1 : 0,
        patch.physicalEpoch,
        patch.receiptStoreId !== undefined ? patch.receiptStoreId : current.receipt_store_id,
        patch.observedAt,
        patch.slotCount ?? current.slot_count,
        patch.lastFreshReadyAt !== undefined ? patch.lastFreshReadyAt : current.last_fresh_ready_at,
        patch.vaultEpochFenceJson !== undefined
          ? patch.vaultEpochFenceJson
          : current.vault_epoch_fence_json,
        nextState,
        patch.reattachPending ? 1 : 0,
        key.targetId,
        currentState,
        current.connection_generation,
      ],
    };
  },
  verifyAfterTransition: (readTx, key, before, nextState, patch, edgeId) => {
    const after = HOST_BINDING.loadCurrent(readTx, key, edgeId);
    const expectedGen = patch.connectionGeneration ?? before.connection_generation;
    if (
      !after ||
      decodeHostStateStrict(after, edgeId) !== nextState ||
      after.connection_generation < before.connection_generation ||
      after.connection_generation !== expectedGen ||
      after.identity_id !== before.identity_id ||
      after.deployment_id !== before.deployment_id
    ) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'state_mismatch',
        'Host post-transition verification failed.',
        edgeId
      );
    }
    return after;
  },
  buildFactStatement: (readTx, key, current, currentState, patch) => {
    if (currentState === 'Fenced') {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'terminal_state_immutable',
        'Fenced Host is terminal and cannot accept fact updates.'
      );
    }
    const nextGeneration = patch.connectionGeneration ?? current.connection_generation;
    if (!Number.isSafeInteger(nextGeneration) || nextGeneration < current.connection_generation) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'generation_conflict',
        'Host fact update cannot lower connection_generation.'
      );
    }
    const nextReady = patch.ready !== undefined ? (patch.ready ? 1 : 0) : current.ready;
    if (currentState !== 'Online' && nextReady === 1) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'state_mismatch',
        `Host in ${currentState} state cannot set ready=1 via fact update.`
      );
    }
    const nextPredecessorFenced =
      patch.predecessorFenced !== undefined
        ? patch.predecessorFenced
          ? 1
          : 0
        : current.predecessor_fenced;
    const nextPhysicalEpoch =
      patch.physicalEpoch !== undefined ? patch.physicalEpoch : current.physical_epoch;
    const nextReceiptStoreId =
      patch.receiptStoreId !== undefined ? patch.receiptStoreId : current.receipt_store_id;
    if (current.receipt_store_id !== null && nextReceiptStoreId !== current.receipt_store_id) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'state_mismatch',
        'Host receipt_store_id pin is immutable.'
      );
    }
    if (patch.ready === true) {
      if (nextGeneration <= maxClosedGeneration(readTx, current.deployment_id, current.target_id)) {
        throw new LifecycleGateError(
          'Hosts',
          'Host',
          'generation_conflict',
          'Closed Host connection generation cannot accept a ready fact update.'
        );
      }
      if (
        nextPredecessorFenced !== 1 ||
        !nextPhysicalEpoch ||
        !nextReceiptStoreId ||
        !RECEIPT_STORE_ID_RE.test(nextReceiptStoreId) ||
        isPhysicalEpochFenced(readTx, current.deployment_id, current.target_id, nextPhysicalEpoch)
      ) {
        throw new LifecycleGateError(
          'Hosts',
          'Host',
          'state_mismatch',
          'Ready Host fact update requires fenced predecessor, receipt store, and an unfenced physical Epoch.'
        );
      }
      if (
        typeof patch.hostSequence !== 'number' ||
        !Number.isSafeInteger(patch.hostSequence) ||
        patch.hostSequence < 1 ||
        patch.hostSequence <=
          maxHostReadinessSequence(readTx, current.target_id, nextReceiptStoreId, nextPhysicalEpoch)
      ) {
        throw new LifecycleGateError(
          'Hosts',
          'Host',
          'generation_conflict',
          'Ready Host fact update requires a strictly newer Host readiness sequence.'
        );
      }
    }
    return {
      permits: [{ table: 'nanohost_runtime_targets', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT nanohost_runtime_targets
            SET connection_generation = ?,
                predecessor_fenced = ?,
                ready = ?,
                fresh_empty = ?,
                physical_epoch = ?,
                receipt_store_id = ?,
                observed_at = ?,
                slot_count = ?,
                last_fresh_ready_at = ?,
                vault_epoch_fence_json = ?,
                reattach_pending = ?
            WHERE target_id = ?
              AND lifecycle_state = ?
              AND connection_generation = ?`,
      params: [
        nextGeneration,
        patch.predecessorFenced !== undefined
          ? patch.predecessorFenced
            ? 1
            : 0
          : current.predecessor_fenced,
        nextReady,
        patch.freshEmpty !== undefined ? (patch.freshEmpty ? 1 : 0) : current.fresh_empty,
        patch.physicalEpoch !== undefined ? patch.physicalEpoch : current.physical_epoch,
        patch.receiptStoreId !== undefined ? patch.receiptStoreId : current.receipt_store_id,
        patch.observedAt ?? current.observed_at,
        patch.slotCount ?? current.slot_count,
        patch.lastFreshReadyAt !== undefined ? patch.lastFreshReadyAt : current.last_fresh_ready_at,
        patch.vaultEpochFenceJson !== undefined
          ? patch.vaultEpochFenceJson
          : current.vault_epoch_fence_json,
        patch.reattachPending !== undefined
          ? patch.reattachPending
            ? 1
            : 0
          : current.reattach_pending,
        key.targetId,
        currentState,
        current.connection_generation,
      ],
    };
  },
  verifyAfterFact: (readTx, key, before, currentState, patch) => {
    const after = HOST_BINDING.loadCurrent(readTx, key);
    const expectedGen = patch.connectionGeneration ?? before.connection_generation;
    if (
      !after ||
      decodeHostStateStrict(after) !== currentState ||
      after.connection_generation < before.connection_generation ||
      after.connection_generation !== expectedGen ||
      after.identity_id !== before.identity_id ||
      after.deployment_id !== before.deployment_id
    ) {
      throw new LifecycleGateError(
        'Hosts',
        'Host',
        'state_mismatch',
        'Host post-fact verification failed.'
      );
    }
    return after;
  },
};
