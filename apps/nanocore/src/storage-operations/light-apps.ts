import { appInventoryOperations, kernelOperations } from '../generative-kernel/app-operations.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Light Apps registers in the storage worker. */
export const lightAppsStorageBundles: readonly SealedStorageOperationBundle[] = [
  appInventoryOperations,
  kernelOperations,
];
