import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { materialStorageOperations } from '../workspace-materials.js';

/** Storage operation bundles that Files registers in the storage worker. */
export const filesStorageBundles: readonly SealedStorageOperationBundle[] = [
  materialStorageOperations,
];
