import { identityStorageOperations } from '../auth/identity-storage.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Identity registers in the storage worker. */
export const identityStorageBundles: readonly SealedStorageOperationBundle[] = [
  identityStorageOperations,
];
