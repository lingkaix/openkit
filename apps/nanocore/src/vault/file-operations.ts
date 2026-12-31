import { defineOwnerFileOperations } from '../storage/file-worker-protocol.js';
import type { vaultFileHandlers } from './file-handlers.js';

export const vaultFiles = defineOwnerFileOperations<typeof vaultFileHandlers>({
  vault: false,
});
