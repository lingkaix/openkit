import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { vaultStorageOperations } from '../vault/vault-storage.js';

/** Storage operation bundles that Vault registers in the storage worker. */
export const vaultStorageBundles: readonly SealedStorageOperationBundle[] = [
  vaultStorageOperations,
];
