import { discordStorage } from '../channels/discord-storage.js';
import { attentionStorage } from '../notifications/attention.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Channels registers in the storage worker. */
export const channelsStorageBundles: readonly SealedStorageOperationBundle[] = [
  discordStorage,
  attentionStorage,
];
