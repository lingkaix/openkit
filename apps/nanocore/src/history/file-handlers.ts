import { parseSearchQuery } from '../search-text.js';
import { CONTENT_BODY_LIMITS, type ContentOwner, contentMount } from '../storage/content-body.js';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import { readImmutableContentBytes } from '../storage/immutable-content-read.js';
import type { FileWorkerMatchedHistoryItem } from './file-operations.js';
import { projectExcerptMessage, projectToolMessage } from './history-message-search.js';
import { decodeItemBody, type FileBackedEntry } from './history-records.js';

export const historyFileHandlers = {
  'match-history-items'(request: {
    readonly dataRoot: string;
    readonly owner: ContentOwner;
    readonly query: string;
    readonly entries: readonly FileBackedEntry[];
    readonly projection: 'excerpt' | 'tool';
    readonly excludeTurnId?: string | undefined;
    readonly maxTextBytes?: number | undefined;
    readonly limit?: number | undefined;
  }) {
    const parsed = parseSearchQuery(request.query);
    if (!parsed.ok || parsed.query.terms.length === 0) {
      return { matches: [] satisfies readonly FileWorkerMatchedHistoryItem[] };
    }
    const mount = contentMount(request.dataRoot, request.owner);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const matches: FileWorkerMatchedHistoryItem[] = [];
    for (let index = 0; index < request.entries.length; index += 1) {
      const file = request.entries[index]!;
      if (request.excludeTurnId && file.turnId === request.excludeTurnId) continue;
      let rawText: string;
      try {
        const bytes = readImmutableContentBytes(
          mount,
          request.owner,
          file.content,
          CONTENT_BODY_LIMITS.fileBytes
        );
        rawText = decoder.decode(bytes);
      } catch (error) {
        throw new WorkerTaskError(
          'recovery_required',
          'Control product immutable file cannot be verified.',
          { cause: error }
        );
      }
      const item = decodeItemBody(request.owner, rawText, file);
      if (request.projection === 'excerpt') {
        const match = projectExcerptMessage(item, parsed.query);
        if (match) matches.push({ index, kind: 'excerpt', match });
      } else {
        const match = projectToolMessage(item, parsed.query, request.maxTextBytes);
        if (match) matches.push({ index, kind: 'tool', match });
      }
      if (request.limit !== undefined && matches.length >= request.limit) break;
    }
    return { matches };
  },
};
