import { gatewayStorageOperations } from '../capability/gateway-storage.js';
import { providerSubscriptionStorageOperations } from '../llm/provider-subscription-sql.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Gateway registers in the storage worker. */
export const gatewayStorageBundles: readonly SealedStorageOperationBundle[] = [
  gatewayStorageOperations,
  providerSubscriptionStorageOperations,
];
