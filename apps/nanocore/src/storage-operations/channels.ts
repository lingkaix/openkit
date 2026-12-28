import { channelMessageSourceOperations } from '../composition/channel-message-sources.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Channels registers in the storage worker. */
export const channelsStorageBundles: readonly SealedStorageOperationBundle[] = [
  channelMessageSourceOperations,
];
