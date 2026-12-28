import { appUpdateStorageOperations } from '../app-update/app-update-storage.js';
import { auditStorageOperations } from '../audit-events.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { configStorageOperations } from './config.js';

/** Storage operation bundles that Entry registers in the storage worker. */
export const entryStorageBundles: readonly SealedStorageOperationBundle[] = [
  auditStorageOperations,
  appUpdateStorageOperations,
  configStorageOperations,
];
