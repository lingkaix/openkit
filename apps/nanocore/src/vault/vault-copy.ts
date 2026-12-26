import {
  mapVaultGrantRow,
  mapVaultReferenceRow,
  mapVaultUseRow,
  type VaultGrantRow,
  type VaultReferenceRow,
  type VaultUseRow,
} from '../storage/vault-native-codecs.js';
import {
  projected,
  type WorkspaceRecords,
  type WorkspaceRestore,
} from '../storage/workspace-copy.js';
import { carryOverOpenStopWishesInTx } from './vault-storage.js';

/** The columns of a grant that say who could use which secret for what. */
const EXPORTED_GRANT = `grant_id, issuance, vault_reference_id, reference_scope, reference_owner_id,
  reference_generation, subject_summary, target_agent_id, target_launch_id, target_capability_id,
  allowed_injection_paths, lifetime, policy_decision_id, approval_id, status, created_at, expires_at,
  schema_version`;

/**
 * Carries over open emergency stop wishes from the live Workspace database into a restored
 * generation so a restore from an older backup never forgets an unproved holder stop.
 */
function keepOpenStopWishes({ copy, replaced }: WorkspaceRestore): void {
  if (!replaced?.isReadable(vault.name)) return;
  carryOverOpenStopWishesInTx(copy.tx, replaced.tx);
}

/** Which secrets the Workspace had and who used them. A copy never holds a secret. */
const vault: WorkspaceRecords = {
  name: 'Vault history',
  tables: ['vault_references', 'vault_grants', 'vault_use_records', 'vault_material'],
  paths: [],
  restore: keepOpenStopWishes,
  verify: (copy) => {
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
    leftOut: { vault_material: 'A Workspace export holds no secret values.' },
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
