import { defineOwnerFileOperations } from '../storage/file-worker-protocol.js';
import type { runtimeFileHandlers } from './file-handlers.js';

export const runtimeFiles = defineOwnerFileOperations<typeof runtimeFileHandlers>({
  'record-aep-snapshot': true,
  'find-aep-snapshot': false,
  'list-aep-snapshots': false,
  'read-aep-snapshot-by-id': false,
  'read-worker-transcript': false,
});
