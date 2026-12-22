import { supplyStorageOperations } from '../catalog/supply-storage.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Supply registers in the storage worker. */
export const supplyStorageBundles: readonly SealedStorageOperationBundle[] = [
  supplyStorageOperations,
];
