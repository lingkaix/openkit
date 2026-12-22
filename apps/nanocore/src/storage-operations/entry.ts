import { auditStorageOperations } from '../audit-events.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Entry registers in the storage worker. */
export const entryStorageBundles: readonly SealedStorageOperationBundle[] = [
  auditStorageOperations,
];
