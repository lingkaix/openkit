import { automationStorageOperations } from '../storage/automation-storage-ops.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { schedulerStorageOperations } from '../storage/scheduler-storage-ops.js';

/** Storage operation bundles that Execution registers in the storage worker. */
export const executionStorageBundles: readonly SealedStorageOperationBundle[] = [
  automationStorageOperations,
  schedulerStorageOperations,
];
