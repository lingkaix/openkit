import { defineOwnerFileOperations } from '../storage/file-worker-protocol.js';
import type { historyFileHandlers } from './file-handlers.js';
import type { MatchedExcerptMessage, MatchedToolMessage } from './history-message-search.js';

/** One file-backed message matched and projected inside the file worker. */
export type FileWorkerMatchedHistoryItem =
  | {
      readonly index: number;
      readonly kind: 'excerpt';
      readonly match: MatchedExcerptMessage;
    }
  | {
      readonly index: number;
      readonly kind: 'tool';
      readonly match: MatchedToolMessage;
    };

export const historyFiles = defineOwnerFileOperations<typeof historyFileHandlers>({
  'match-history-items': false,
});
