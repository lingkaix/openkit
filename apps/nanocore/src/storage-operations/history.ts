import { gateStorageOperations } from '../runtime/gate.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that History registers in the storage worker. */
export const historyStorageBundles: readonly SealedStorageOperationBundle[] = [
  gateStorageOperations,
];
