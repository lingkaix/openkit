import { hostFenceStorageOperations } from '../hosts/host-fence-storage.js';
import { hostsDesiredObjectsStorageOperations } from '../hosts/nanohost-desired-objects-storage-ops.js';
import { hostsRuntimeTargetStorageOperations } from '../hosts/nanohost-lifecycle.js';
import { hostsTransportStorageOperations } from '../hosts/nanohost-transport-storage-ops.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Hosts registers in the storage worker. */
export const hostsStorageBundles: readonly SealedStorageOperationBundle[] = [
  hostsTransportStorageOperations,
  hostsRuntimeTargetStorageOperations,
  hostFenceStorageOperations,
  hostsDesiredObjectsStorageOperations,
];
