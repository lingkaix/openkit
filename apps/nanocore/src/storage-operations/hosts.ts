import { hostFenceStorageOperations } from '../runtime/host-fence-storage.js';
import { hostsRuntimeTargetStorageOperations } from '../runtime/nanohost-lifecycle.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { hostsDesiredObjectsStorageOperations } from '../storage/nanohost-desired-objects-storage-ops.js';
import { hostsTransportStorageOperations } from '../storage/nanohost-transport-storage-ops.js';

/** Storage operation bundles that Hosts registers in the storage worker. */
export const hostsStorageBundles: readonly SealedStorageOperationBundle[] = [
  hostsTransportStorageOperations,
  hostsRuntimeTargetStorageOperations,
  hostFenceStorageOperations,
  hostsDesiredObjectsStorageOperations,
];
