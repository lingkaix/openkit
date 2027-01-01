import { defineOwnerFileOperations } from '../storage/file-worker-protocol.js';
import type { configFileHandlers } from './file-handlers.js';

export const configFiles = defineOwnerFileOperations<typeof configFileHandlers>({
  'ensure-workspace-kb-config': true,
  'assert-knowledge-mount-namespaces': false,
  'inspect-boot-drift': false,
});
