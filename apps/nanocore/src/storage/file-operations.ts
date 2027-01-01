import type { storageFileHandlers } from './file-handlers.js';
import { defineOwnerFileOperations } from './file-worker-protocol.js';

export const storageFiles = defineOwnerFileOperations<typeof storageFileHandlers>({
  exists: false,
  'sync-tree': true,
  'read-text': false,
  'read-verified': false,
  'write-atomic': true,
  'write-content-verified': true,
  'read-jsonl-dir': false,
  'dir-is-empty': false,
  'assert-canonical-dirs': false,
  'measure-files': false,
});
