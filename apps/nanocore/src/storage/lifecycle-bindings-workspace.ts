import { deriveEntityId, type LifecycleEdgeId, LifecycleGateError } from '@openkit/protocol';
import type { StorageReadTx } from './control-store.js';
import {
  type DeclarativeLifecycleBinding,
  type EdgeGuard,
  requireNonEmptyId,
} from './lifecycle-binding.js';

export type WorkspaceLifecycleState = 'Restoring' | 'Active' | 'Archiving' | 'Archived' | 'Deleted';
export type WorkspaceKind =
  | 'code'
  | 'content'
  | 'personal-ops'
  | 'research'
  | 'operations'
  | 'general'
  | 'personal';
export type StoredWorkspaceLifecycleColumn =
  | 'restoring'
  | 'active'
  | 'archiving'
  | 'archived'
  | 'deleted';
export type StoredWorkspaceStatusColumn = 'active' | 'deleting' | 'deleted' | 'retired';

/** Canonical stored `workspace_registry` row loaded privately by the lifecycle runner. */
export interface StoredWorkspaceRow {
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly status: StoredWorkspaceStatusColumn;
  readonly lifecycle_state: StoredWorkspaceLifecycleColumn;
  readonly active_db_generation: number | null;
  readonly delete_after: 0 | 1;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface WorkspaceCreateData {
  readonly ownerUserId: string;
  readonly createdAt: string;
}

export interface WorkspaceTransitionPatch {
  readonly activeDbGeneration?: number | undefined;
  readonly deleteAfter?: boolean | undefined;
  readonly updatedAt: string;
}

/**
 * What was established about a Workspace database, which the registry cannot see.
 *
 * It names the Workspace and the registry revision that were examined, and `generation` is the examined file. Generation numbers repeat across Workspaces, so the guard compares all three with the registry row.
 */
export type WorkspaceEdgeEvidence = {
  readonly workspaceId: string;
  readonly registryRevision: number;
  readonly generation: number;
} & (
  | {
      /** A complete file is ready to be selected. `replaces` is the generation that it was made to follow. */
      readonly kind: 'staged';
      readonly replaces: number | null;
      readonly workspaceKind: WorkspaceKind;
      readonly ownerActive?: boolean | undefined;
      readonly legalHoldsCheckedZero?: boolean | undefined;
      readonly restoreVerified?: boolean | undefined;
    }
  | {
      /** The worker holds exclusive admission after draining ordinary writers and dispatches. */
      readonly kind: 'frozen';
    }
  | {
      readonly kind: 'blocked';
      readonly physicalBlockers: number;
      readonly humanCancellation: true;
    }
  | {
      /** New work is refused, everything has ended, and the database is closed. */
      readonly kind: 'drained';
      /** Goals, Tasks, Turns, Items, Gates and Agents that had not ended. */
      readonly unfinishedWork: number;
      /** Sandboxes that are not stopped, Volumes being deleted, and open participant claims. */
      readonly unfinishedHosting: number;
      readonly databaseClosed: boolean;
    }
  /**
   * The selected file was opened read-only and is sound. Or it is proved to be damaged, a person
   * accepted that, and a sealed copy keeps the Workspace as it was found.
   */
  | {
      readonly kind: 'readable' | 'kept-as-found';
      readonly legalHoldsCheckedZero?: boolean | undefined;
      readonly sourceVerified?: boolean | undefined;
    }
  /** Every writable handle is closed and none can open, with final deletion proofs verified. */
  | {
      readonly kind: 'closed';
      readonly legalHoldsCheckedZero: true;
      readonly backupVerified: true;
      readonly closureVerified: true;
    }
);

export interface WorkspaceFactPatch {
  readonly ownerUserId?: string | undefined;
  /** Sets an Active Workspace aside for good. Its data stays, and nothing changes this row again. */
  readonly retired?: true | undefined;
  readonly updatedAt: string;
}

const SELECT_STORED_WORKSPACE_COLUMNS = `
  workspace_id, owner_user_id, status, lifecycle_state,
  active_db_generation, delete_after, revision, created_at, updated_at
`;

const STATE_FROM_COLUMN: Readonly<Record<StoredWorkspaceLifecycleColumn, WorkspaceLifecycleState>> =
  Object.freeze({
    restoring: 'Restoring',
    active: 'Active',
    archiving: 'Archiving',
    archived: 'Archived',
    deleted: 'Deleted',
  });

const COLUMN_FROM_STATE: Readonly<Record<WorkspaceLifecycleState, StoredWorkspaceLifecycleColumn>> =
  Object.freeze({
    Restoring: 'restoring',
    Active: 'active',
    Archiving: 'archiving',
    Archived: 'archived',
    Deleted: 'deleted',
  });

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function deriveStatusColumn(
  state: WorkspaceLifecycleState,
  deleteAfter: 0 | 1
): StoredWorkspaceStatusColumn {
  if (state === 'Deleted') return 'deleted';
  if ((state === 'Archiving' || state === 'Archived') && deleteAfter === 1) return 'deleting';
  return 'active';
}

function decodeWorkspaceStateStrict(
  row: StoredWorkspaceRow,
  edgeId?: LifecycleEdgeId
): WorkspaceLifecycleState {
  const mapped = STATE_FROM_COLUMN[row.lifecycle_state];
  if (!mapped) {
    throw new LifecycleGateError(
      'Workspace',
      'Workspace',
      'state_mismatch',
      `Workspace row has invalid lifecycle_state "${String(row.lifecycle_state)}".`,
      edgeId
    );
  }
  if (!isPositiveSafeInt(row.revision)) {
    throw new LifecycleGateError(
      'Workspace',
      'Workspace',
      'state_mismatch',
      'Workspace row has invalid revision.',
      edgeId
    );
  }
  if (row.delete_after !== 0 && row.delete_after !== 1) {
    throw new LifecycleGateError(
      'Workspace',
      'Workspace',
      'state_mismatch',
      'Workspace row has invalid delete_after flag.',
      edgeId
    );
  }
  if (mapped === 'Active') {
    if (!isPositiveSafeInt(row.active_db_generation) || row.delete_after !== 0) {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'state_mismatch',
        'Active Workspace row must hold a positive generation and delete_after=0.',
        edgeId
      );
    }
    if (row.status !== 'active' && row.status !== 'retired') {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'state_mismatch',
        'Active Workspace row has contradictory status.',
        edgeId
      );
    }
  } else if (mapped === 'Archiving' || mapped === 'Archived') {
    if (!isPositiveSafeInt(row.active_db_generation)) {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'state_mismatch',
        `${mapped} Workspace row must hold a positive generation.`,
        edgeId
      );
    }
  } else if (mapped === 'Deleted' && row.status !== 'deleted') {
    throw new LifecycleGateError(
      'Workspace',
      'Workspace',
      'state_mismatch',
      'Deleted Workspace row must hold status=deleted.',
      edgeId
    );
  }
  return mapped;
}

/**
 * Determines from stored Core rows whether a `workspace_registry` row belongs to a user's
 * personal Workspace reservation rather than an ordinary general/shared Workspace (RG-A2, A-STO-57).
 */
export function isReservedPersonalWorkspaceInTx(
  tx: StorageReadTx,
  row: Pick<StoredWorkspaceRow, 'workspace_id' | 'owner_user_id'>
): boolean {
  const personalOriginal = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok
     FROM lifecycle_original_commits
     WHERE original_key = ?
       AND object_name = 'Workspace'
     LIMIT 1`,
    `workspace-create:personal:${row.owner_user_id}:${row.workspace_id}`
  );
  if (personalOriginal) {
    return true;
  }
  const generalReceipt = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok
     FROM idempotency_requests
     WHERE command_name = 'workspace.create'
       AND response_id = ?
     LIMIT 1`,
    row.workspace_id
  );
  if (generalReceipt) {
    return false;
  }
  if (deriveEntityId('ws', ['quick_chat', row.owner_user_id]) === row.workspace_id) {
    return true;
  }
  for (let attempt = 1; attempt <= 64; attempt += 1) {
    if (
      deriveEntityId('ws', ['quick_chat', row.owner_user_id, `attempt:${attempt}`]) ===
      row.workspace_id
    ) {
      return true;
    }
  }
  const boundUser = tx.get<{ readonly id: string }>(
    'SELECT id FROM users WHERE personal_workspace_id = ? LIMIT 1',
    row.workspace_id
  );
  return boundUser !== undefined;
}

function isWorkspaceVaultSealedInTx(tx: StorageReadTx, workspaceId: string): boolean {
  const activePlan = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok
     FROM vault_injection_plans
     WHERE grant_scope = 'workspace' AND grant_owner_id = ? AND status = 'active'
     LIMIT 1`,
    workspaceId
  );
  if (activePlan) return false;
  const activeReceipt = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok
     FROM vault_injection_receipts
     WHERE grant_scope = 'workspace' AND grant_owner_id = ? AND revocation_status = 'active'
     LIMIT 1`,
    workspaceId
  );
  if (activeReceipt) return false;
  const activeToken = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok
     FROM openkit_access_tokens t
     JOIN vault_injection_plans p
       ON p.plan_id = json_extract(t.run_subject_json, '$.planId')
      AND p.grant_id = json_extract(t.run_subject_json, '$.grantId')
     WHERE t.run_subject_json IS NOT NULL
       AND t.revoked_at IS NULL
       AND p.grant_scope = 'workspace'
       AND p.grant_owner_id = ?
     LIMIT 1`,
    workspaceId
  );
  return activeToken === undefined;
}

/** Refuses what was established about another Workspace, or before the last change of this one. */
const examined =
  (guard: EdgeGuard<'Workspace'>): EdgeGuard<'Workspace'> =>
  (input) =>
    input.evidence?.workspaceId !== input.current.workspace_id ||
    input.evidence.registryRevision !== input.current.revision
      ? 'an examination of this Workspace at its current registry revision'
      : guard(input);

/** A new file takes over only from the generation it was made to follow and must match reservation kind. */
const stagedFileMatchesReservationAndGeneration: EdgeGuard<'Workspace'> = ({
  tx,
  current,
  patch,
  evidence,
}) => {
  if (
    evidence?.kind !== 'staged' ||
    !isPositiveSafeInt(patch.activeDbGeneration) ||
    evidence.generation !== patch.activeDbGeneration
  ) {
    return 'a complete staged database of the generation to select';
  }
  if (evidence.replaces !== current.active_db_generation) {
    return 'a staged database made to follow the selected generation';
  }
  if (current.active_db_generation === null) {
    if (patch.activeDbGeneration !== 1) {
      return 'initial generation 1 for a brand-new Workspace';
    }
    if (evidence.ownerActive !== true) {
      return 'active owner membership in the staged database';
    }
  } else {
    if (patch.activeDbGeneration !== current.active_db_generation + 1) {
      return 'the exact next generation (n + 1) for an overwrite-restore';
    }
    if (evidence.legalHoldsCheckedZero !== true) {
      return 'verified absence of active legal holds before overwrite-restore activation';
    }
    if (evidence.restoreVerified !== true) {
      return 'verified W7 original, intact predecessor at P, preservation backup, and sanitized candidate at L';
    }
  }
  const reservedPersonal = isReservedPersonalWorkspaceInTx(tx, current);
  if (reservedPersonal) {
    if (evidence.workspaceKind !== 'personal') {
      return 'a staged personal Workspace database for a personal Workspace reservation';
    }
    const ownerRow = tx.get<{ readonly personal_workspace_id: string | null }>(
      'SELECT personal_workspace_id FROM users WHERE id = ?',
      current.owner_user_id
    );
    if (ownerRow?.personal_workspace_id !== current.workspace_id) {
      return 'the owner personal_workspace_id binding committed in the same transaction';
    }
  } else {
    if (evidence.workspaceKind === 'personal') {
      return 'a non-personal Workspace database for a non-personal Workspace reservation';
    }
    const wrongBinding = tx.get<{ readonly id: string }>(
      'SELECT id FROM users WHERE personal_workspace_id = ? LIMIT 1',
      current.workspace_id
    );
    if (wrongBinding) {
      return 'no user personal_workspace_id bound to a non-personal Workspace';
    }
  }
  return null;
};

/** Whether a restore can replace the selected database, or put it back. */
const isReplaceable = (
  evidence: Parameters<EdgeGuard<'Workspace'>>[0]['evidence'],
  generation: number | null
) =>
  (evidence?.kind === 'readable' || evidence?.kind === 'kept-as-found') &&
  evidence.generation === generation;

const rollbackToPredecessor: EdgeGuard<'Workspace'> = ({ current, patch, evidence }) =>
  !isPositiveSafeInt(current.active_db_generation)
    ? 'an existing Archived predecessor generation'
    : patch.activeDbGeneration !== undefined
      ? 'preservation of the predecessor generation without selecting a new one'
      : isReplaceable(evidence, current.active_db_generation)
        ? null
        : 'the predecessor database to be readable, or kept as it was found';

const abortWithoutPredecessor: EdgeGuard<'Workspace'> = ({ tx, current }) => {
  if (current.active_db_generation !== null) {
    return 'a Workspace that never had a database';
  }
  const boundUser = tx.get<{ readonly id: string }>(
    'SELECT id FROM users WHERE personal_workspace_id = ? LIMIT 1',
    current.workspace_id
  );
  if (boundUser) {
    return 'an unbound Workspace before aborting creation';
  }
  return null;
};

const canBeginArchiving: EdgeGuard<'Workspace'> = ({ tx, current, evidence }) => {
  if (evidence?.kind !== 'frozen' || evidence.generation !== current.active_db_generation)
    return 'exclusive drained admission on the selected generation';
  if (!isPositiveSafeInt(current.active_db_generation)) {
    return 'an active database generation before archiving';
  }
  if (current.delete_after !== 0) {
    return 'delete_after=0 on an Active Workspace';
  }
  if (isReservedPersonalWorkspaceInTx(tx, current)) {
    return 'a non-personal Workspace (personal Workspaces cannot be archived)';
  }
  return null;
};

const allWorkHasEnded: EdgeGuard<'Workspace'> = ({ current, evidence }) =>
  !isPositiveSafeInt(current.active_db_generation) ||
  evidence?.kind !== 'drained' ||
  evidence.generation !== current.active_db_generation
    ? 'an examination of the selected database after new work was refused'
    : evidence.unfinishedWork !== 0 || evidence.unfinishedHosting !== 0
      ? 'no unfinished work and no running Sandbox'
      : evidence.databaseClosed
        ? null
        : 'a closed database';

const canUnarchiveArchived: EdgeGuard<'Workspace'> = ({ current, evidence }) =>
  !isPositiveSafeInt(current.active_db_generation)
    ? 'a selected database generation'
    : current.delete_after !== 0
      ? 'delete_after=0 before unarchiving an Archived Workspace'
      : evidence?.kind === 'readable' && evidence.generation === current.active_db_generation
        ? null
        : 'the selected database to be readable';

const canStartOverwriteRestore: EdgeGuard<'Workspace'> = ({ current, evidence }) =>
  !isPositiveSafeInt(current.active_db_generation)
    ? 'a selected database generation'
    : current.delete_after !== 0
      ? 'delete_after=0 before starting an overwrite-restore'
      : !isReplaceable(evidence, current.active_db_generation) || !('sourceVerified' in evidence!)
        ? 'the selected predecessor database to be readable, or kept as it was found'
        : evidence.legalHoldsCheckedZero !== true
          ? 'verified absence of active legal holds before overwrite-restore'
          : evidence.sourceVerified === true
            ? null
            : 'verified source backup identity and seal before overwrite-restore';

const canCommitPermanentDelete: EdgeGuard<'Workspace'> = ({ tx, current, evidence }) => {
  if (!isPositiveSafeInt(current.active_db_generation)) {
    return 'a selected database generation before deletion';
  }
  if (isReservedPersonalWorkspaceInTx(tx, current)) {
    return 'a non-personal Workspace (personal Workspaces cannot be deleted)';
  }
  if (evidence?.kind !== 'closed' || evidence.generation !== current.active_db_generation) {
    return 'the selected database to be closed';
  }
  if (
    evidence.legalHoldsCheckedZero !== true ||
    evidence.backupVerified !== true ||
    evidence.closureVerified !== true
  ) {
    return 'verified absence of legal holds, a sealed backup, and a verified retention closure';
  }
  if (!isWorkspaceVaultSealedInTx(tx, current.workspace_id)) {
    return 'an atomic Vault seal (RG-B5) committed in the same transaction';
  }
  return null;
};

const canCancelBlockedDrain: EdgeGuard<'Workspace'> = ({ current, evidence }) =>
  isPositiveSafeInt(current.active_db_generation) &&
  evidence?.kind === 'blocked' &&
  evidence.humanCancellation === true &&
  isPositiveSafeInt(evidence.physicalBlockers) &&
  evidence.generation === current.active_db_generation
    ? null
    : 'a human cancellation, a readable selected database and unproved physical cleanup';

function requireNotRetired(row: StoredWorkspaceRow, edgeId?: LifecycleEdgeId): void {
  if (row.status === 'retired')
    throw new LifecycleGateError(
      'Workspace',
      'Workspace',
      'terminal_state_immutable',
      'This Workspace was retired. Its data is kept, and nothing can change it.',
      edgeId
    );
}

export const WORKSPACE_BINDING: DeclarativeLifecycleBinding<'Workspace'> = {
  object: 'Workspace',
  table: 'workspace_registry',
  scopes: ['core'],
  initialStates: ['Restoring'],
  mode: 'in-place',
  versionKind: 'revision',
  subjectIdOf: (key) =>
    requireNonEmptyId(key?.workspaceId, 'Workspace', 'Workspace', 'workspaceId'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(
      'SELECT 1 FROM workspace_registry WHERE workspace_id = ? LIMIT 1',
      key.workspaceId
    ) !== undefined,
  loadCurrent: (readTx, key, edgeId) => {
    const row = readTx.get<StoredWorkspaceRow>(
      `SELECT ${SELECT_STORED_WORKSPACE_COLUMNS} FROM workspace_registry WHERE workspace_id = ?`,
      key.workspaceId
    );
    if (!row) return null;
    decodeWorkspaceStateStrict(row, edgeId);
    return row;
  },
  decodeState: (row, edgeId) => decodeWorkspaceStateStrict(row, edgeId),
  decodeVersion: (row) => {
    decodeWorkspaceStateStrict(row);
    return row.revision;
  },
  guards: {
    W1: examined(stagedFileMatchesReservationAndGeneration),
    W2: examined(rollbackToPredecessor),
    W3: abortWithoutPredecessor,
    W4: examined(canBeginArchiving),
    W5: examined(allWorkHasEnded),
    W6: examined(canUnarchiveArchived),
    W7: examined(canStartOverwriteRestore),
    W8: examined(canCommitPermanentDelete),
    W9: examined(canCancelBlockedDrain),
  },
  buildCreateStatement: (_readTx, key, initialState, data) => {
    if (initialState !== 'Restoring') {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'state_mismatch',
        `Workspace can only be created in Restoring state, not ${initialState}.`
      );
    }
    const ownerUserId = requireNonEmptyId(
      data?.ownerUserId,
      'Workspace',
      'Workspace',
      'ownerUserId'
    );
    const createdAt = requireNonEmptyId(data?.createdAt, 'Workspace', 'Workspace', 'createdAt');
    return {
      permits: [{ table: 'workspace_registry', action: 'INSERT' }],
      sql: `INSERT OR ABORT INTO workspace_registry (
              workspace_id, owner_user_id, status, lifecycle_state,
              active_db_generation, delete_after, revision, created_at, updated_at
            ) VALUES (?, ?, 'active', 'restoring', NULL, 0, 1, ?, ?)`,
      params: [key.workspaceId, ownerUserId, createdAt, createdAt],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const row = WORKSPACE_BINDING.loadCurrent(readTx, key);
    if (
      !row ||
      decodeWorkspaceStateStrict(row) !== initialState ||
      row.owner_user_id !== data.ownerUserId ||
      row.status !== 'active' ||
      row.lifecycle_state !== 'restoring' ||
      row.active_db_generation !== null ||
      row.delete_after !== 0 ||
      row.revision !== 1
    ) {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'state_mismatch',
        'Created Workspace row failed post-insert verification.'
      );
    }
    return row;
  },
  buildTransitionStatement: (_readTx, key, current, currentState, nextState, patch, edgeId) => {
    if (currentState === 'Deleted') {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'terminal_state_immutable',
        'Deleted Workspace is terminal and immutable.',
        edgeId
      );
    }
    requireNotRetired(current, edgeId);
    const targetState = nextState as WorkspaceLifecycleState;
    const nextColumn = COLUMN_FROM_STATE[targetState];
    if (!nextColumn) {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'state_mismatch',
        `Unknown Workspace target state "${nextState}".`,
        edgeId
      );
    }
    const updatedAt = requireNonEmptyId(
      patch?.updatedAt,
      'Workspace',
      'Workspace',
      'updatedAt',
      edgeId
    );

    let nextGeneration: number | null = current.active_db_generation;
    let nextDeleteAfter: 0 | 1 = current.delete_after;

    switch (edgeId) {
      case 'W1': {
        if (!isPositiveSafeInt(patch.activeDbGeneration)) {
          throw new LifecycleGateError(
            'Workspace',
            'Workspace',
            'state_mismatch',
            'W1 requires a positive activeDbGeneration.',
            edgeId
          );
        }
        if (
          current.active_db_generation !== null &&
          patch.activeDbGeneration !== current.active_db_generation + 1
        ) {
          throw new LifecycleGateError(
            'Workspace',
            'Workspace',
            'generation_conflict',
            'W1 overwrite-restore generation must advance to exactly n + 1.',
            edgeId
          );
        }
        nextGeneration = patch.activeDbGeneration;
        nextDeleteAfter = 0;
        break;
      }
      case 'W2': {
        if (!isPositiveSafeInt(current.active_db_generation)) {
          throw new LifecycleGateError(
            'Workspace',
            'Workspace',
            'state_mismatch',
            'W2 requires an existing Archived predecessor generation.',
            edgeId
          );
        }
        nextGeneration = current.active_db_generation;
        nextDeleteAfter = current.delete_after;
        break;
      }
      case 'W3': {
        if (current.active_db_generation !== null) {
          throw new LifecycleGateError(
            'Workspace',
            'Workspace',
            'state_mismatch',
            'W3 applies only when no predecessor generation exists.',
            edgeId
          );
        }
        nextGeneration = null;
        nextDeleteAfter = 0;
        break;
      }
      case 'W4': {
        nextGeneration = current.active_db_generation;
        nextDeleteAfter = patch.deleteAfter ? 1 : 0;
        break;
      }
      case 'W5': {
        nextGeneration = current.active_db_generation;
        nextDeleteAfter = current.delete_after;
        break;
      }
      case 'W6': {
        if (current.delete_after !== 0) {
          throw new LifecycleGateError(
            'Workspace',
            'Workspace',
            'state_mismatch',
            'W6 refuses to unarchive a Workspace marked for deletion.',
            edgeId
          );
        }
        nextGeneration = current.active_db_generation;
        nextDeleteAfter = 0;
        break;
      }
      case 'W7': {
        nextGeneration = current.active_db_generation;
        nextDeleteAfter = 0;
        break;
      }
      case 'W8': {
        nextGeneration = null;
        nextDeleteAfter = 0;
        break;
      }
      case 'W9': {
        nextGeneration = current.active_db_generation;
        nextDeleteAfter = 0;
        break;
      }
      default:
        throw new LifecycleGateError(
          'Workspace',
          'Workspace',
          'state_mismatch',
          `Unsupported Workspace lifecycle edge ${edgeId}.`,
          edgeId
        );
    }

    const nextStatus = deriveStatusColumn(targetState, nextDeleteAfter);
    return {
      permits: [{ table: 'workspace_registry', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT workspace_registry
            SET status = ?,
                lifecycle_state = ?,
                active_db_generation = ?,
                delete_after = ?,
                revision = revision + 1,
                updated_at = ?
            WHERE workspace_id = ?
              AND lifecycle_state = ?
              AND revision = ?`,
      params: [
        nextStatus,
        nextColumn,
        nextGeneration,
        nextDeleteAfter,
        updatedAt,
        key.workspaceId,
        current.lifecycle_state,
        current.revision,
      ],
    };
  },
  verifyAfterTransition: (readTx, key, before, nextState, _patch, edgeId) => {
    const after = WORKSPACE_BINDING.loadCurrent(readTx, key, edgeId);
    const targetState = nextState as WorkspaceLifecycleState;
    if (
      !after ||
      decodeWorkspaceStateStrict(after, edgeId) !== targetState ||
      after.revision !== before.revision + 1 ||
      after.owner_user_id !== before.owner_user_id ||
      after.status !== deriveStatusColumn(targetState, after.delete_after)
    ) {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'state_mismatch',
        'Workspace post-transition verification failed.',
        edgeId
      );
    }
    return after;
  },
  buildFactStatement: (_readTx, key, current, currentState, patch) => {
    if (currentState === 'Deleted') {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'terminal_state_immutable',
        'Deleted Workspace is terminal and cannot accept fact updates.'
      );
    }
    requireNotRetired(current);
    if (patch.retired && currentState !== 'Active') {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'state_mismatch',
        'Only an Active Workspace can be retired.'
      );
    }
    const nextOwner =
      patch.ownerUserId !== undefined
        ? requireNonEmptyId(patch.ownerUserId, 'Workspace', 'Workspace', 'ownerUserId')
        : current.owner_user_id;
    const updatedAt = requireNonEmptyId(patch?.updatedAt, 'Workspace', 'Workspace', 'updatedAt');
    return {
      permits: [{ table: 'workspace_registry', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT workspace_registry
            SET owner_user_id = ?,
                status = ?,
                revision = revision + 1,
                updated_at = ?
            WHERE workspace_id = ?
              AND lifecycle_state = ?
              AND revision = ?`,
      params: [
        nextOwner,
        patch.retired ? 'retired' : current.status,
        updatedAt,
        key.workspaceId,
        current.lifecycle_state,
        current.revision,
      ],
    };
  },
  verifyAfterFact: (readTx, key, before, currentState, patch) => {
    const after = WORKSPACE_BINDING.loadCurrent(readTx, key);
    const expectedOwner = patch.ownerUserId ?? before.owner_user_id;
    if (
      !after ||
      decodeWorkspaceStateStrict(after) !== currentState ||
      after.revision !== before.revision + 1 ||
      after.owner_user_id !== expectedOwner ||
      after.lifecycle_state !== before.lifecycle_state ||
      after.status !== (patch.retired ? 'retired' : before.status) ||
      after.active_db_generation !== before.active_db_generation ||
      after.delete_after !== before.delete_after
    ) {
      throw new LifecycleGateError(
        'Workspace',
        'Workspace',
        'state_mismatch',
        'Workspace post-fact verification failed.'
      );
    }
    return after;
  },
};
