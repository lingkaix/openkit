import {
  projected,
  type WorkspaceRecords,
  type WorkspaceRestore,
} from '../storage/workspace-copy.js';
import {
  mapVaultGrantRow,
  mapVaultReferenceRow,
  mapVaultUseRow,
  type VaultGrantRow,
  type VaultReferenceRow,
  type VaultSessionRow,
  type VaultUseRow,
} from './vault-native-codecs.js';
import { keepCurrentVault, workspaceVaultRestoreId } from './vault-restore-merge.js';
import {
  readVaultSession,
  SESSION_COLUMNS,
  VALID_SEALED_VALUE,
  verifySessionFieldOwners,
} from './vault-value-rows.js';

/** The columns of a grant that say who could use which secret for what. */
const EXPORTED_GRANT = `grant_id, issuance, vault_reference_id, reference_scope, reference_owner_id,
  reference_generation, subject_summary, target_agent_id, target_launch_id, target_capability_id,
  allowed_injection_paths, lifetime, policy_decision_id, approval_id, status, created_at, expires_at,
  schema_version`;

function restoreVault(restore: WorkspaceRestore) {
  const { copy, replaced, restoredBy, now } = restore;
  const current = replaced?.isReadable(vault.name) ? replaced.tx : null;
  const restoreId = workspaceVaultRestoreId(
    copy.workspaceId,
    restoredBy.userId,
    restoredBy.requestId
  );
  restore.unboundReferences = keepCurrentVault(copy.tx, current, { restoreId, now });
}

const vault: WorkspaceRecords = {
  name: 'Vault history',
  tables: [
    'vault_references',
    'vault_grants',
    'vault_use_records',
    'vault_material',
    'vault_session_fields',
  ],
  paths: [],
  restore: restoreVault,
  verify: (copy) => {
    if (
      copy.tx.get(`SELECT 1 FROM vault_material AS m LEFT JOIN vault_references AS item
      ON item.reference_id=m.reference_id WHERE item.reference_id IS NULL
      OR m.material_version<>item.current_version OR NOT (${VALID_SEALED_VALUE}) LIMIT 1`)
    )
      throw new Error('The Vault has an unreadable stored value.');
    verifySessionFieldOwners(copy.tx);
    for (const row of copy.rows<VaultSessionRow & { reference_id: string }>(
      'vault_material m',
      `reference_id, material_version, ${SESSION_COLUMNS}`
    ))
      readVaultSession(copy.tx, row.reference_id, row);
    for (const row of copy.rows<VaultReferenceRow>('vault_references')) mapVaultReferenceRow(row);
    for (const row of copy.rows<VaultGrantRow>(
      'vault_grants',
      '*, schema_version AS schemaVersion'
    ))
      mapVaultGrantRow(row);
    for (const row of copy.rows<VaultUseRow>('vault_use_records')) mapVaultUseRow(row);
  },
  // The names and the use of secrets, never their values, Host places, or stop wishes.
  exports: {
    leftOut: {
      vault_material: 'A Workspace export holds no secret values.',
      vault_session_fields: 'Login deadlines belong only to the omitted material.',
    },
    written: ['vault_references', 'vault_grants', 'vault_use_records'],
    write: async (copy, out) => {
      await out.lines(
        'records/vault-references.jsonl',
        projected(copy.rows<VaultReferenceRow>('vault_references'), (row) => ({
          referenceId: row.reference_id,
          displayName: row.display_name,
          secretKind: row.secret_kind,
          status: row.status,
          currentVersion: row.current_version,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }))
      );
      await out.lines(
        'records/vault-grants.jsonl',
        projected(
          copy.rows<{ readonly copy_rowid?: number }>('vault_grants', EXPORTED_GRANT),
          ({ copy_rowid: _position, ...grant }) => grant
        )
      );
      await out.lines(
        'records/tables/vault_use_records.jsonl',
        projected(
          copy.rows<VaultUseRow & { readonly copy_rowid?: number }>('vault_use_records'),
          ({
            copy_rowid: _position,
            holder_place_json: _place,
            stop_requested_at: _stopWish,
            ...row
          }) => ({
            ...row,
            ...(row.holder_kind !== null &&
            row.holder_kind !== undefined &&
            (row.holder_ended_at === null || row.holder_ended_at === undefined)
              ? { holder_end_proof: 'not-followed' }
              : {}),
          })
        )
      );
    },
  },
};

export const vaultCopy: readonly WorkspaceRecords[] = [vault];
