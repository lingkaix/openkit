import {
  mapVaultGrantRow,
  mapVaultReferenceRow,
  mapVaultUseRow,
  type VaultGrantRow,
  type VaultReferenceRow,
  type VaultUseRow,
} from '../storage/vault-native-codecs.js';
import type { WorkspaceRecords } from '../storage/workspace-copy.js';

/** Which secrets the Workspace had and who used them. A copy never holds a secret. */
const vault: WorkspaceRecords = {
  name: 'Vault history',
  tables: ['vault_references', 'vault_grants', 'vault_use_records'],
  paths: [],
  verify: (copy) => {
    for (const row of copy.rows<VaultReferenceRow>('vault_references')) mapVaultReferenceRow(row);
    for (const row of copy.rows<VaultGrantRow>(
      'vault_grants',
      '*, schema_version AS schemaVersion'
    ))
      mapVaultGrantRow(row);
    for (const row of copy.rows<VaultUseRow>('vault_use_records')) mapVaultUseRow(row);
  },
};

export const vaultCopy: readonly WorkspaceRecords[] = [vault];
