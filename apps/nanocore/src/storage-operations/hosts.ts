import { hostsRuntimeTargetStorageOperations } from '../runtime/nanohost-runtime-target-records.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { hostsTransportStorageOperations } from '../storage/nanohost-transport-storage-ops.js';

/** Storage operation bundles that Hosts registers in the storage worker. */
export const hostsStorageBundles: readonly SealedStorageOperationBundle[] = [
  hostsTransportStorageOperations,
  hostsRuntimeTargetStorageOperations,
];
