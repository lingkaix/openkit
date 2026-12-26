import type { AppSearchResult } from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { APP_SEARCH_RESULT_LIMIT, type SearchSource } from './app-search.js';
import { searchArtifacts } from './artifacts.js';
import {
  historySearchOperations,
  type MatchedExcerptMessage,
  type MatchedThreadSummary,
  type MessagePage,
  type ThreadSearchResult,
} from './runtime/history-message-search.js';
import type { FileBackedEntry } from './runtime/history-records.js';
import { connectHistory, workspaceHistory } from './runtime/work-history.js';
import { parseSearchQuery } from './search-text.js';
import { fileWorkerMatchHistoryItems } from './storage/file-worker-client.js';

/**
 * Readable message-byte ceiling per Workspace in `app.search` (derived from ~175 MiB/s off-Main
 * file-worker scan throughput so a worst-case Workspace stays bounded near ~1.5 s without cutting
 * off normal Workspaces or counting unreadable private messages).
 */
const APP_SEARCH_MAX_READABLE_BYTES = 256 * 1024 * 1024;

/**
 * Finds Threads by name or first words, messages and continuation summaries by their text, and
 * Artifacts by title or summary, newest first. Every match runs off the main loop on the storage
 * or file worker.
 */
export function searchHistory(dataRoot: string): SearchSource {
  return async ({ workspaceId, query, context }) => {
    const parsed = parseSearchQuery(query);
    if (!parsed.ok || parsed.query.terms.length === 0) return { items: [], truncated: false };
    const history = {
      ...workspaceHistory(dataRoot, workspaceId, context.caller),
      signal: context.signal,
    };
    const [artifacts, threads, messages] = await Promise.all([
      searchArtifacts(history, query, APP_SEARCH_RESULT_LIMIT),
      searchThreads(history, query),
      searchMessages(history, query),
    ]);
    const items: AppSearchResult[] = [
      ...artifacts.items.map(({ id, title, threadId }) => ({
        kind: 'artifact' as const,
        id,
        title,
        workspaceId,
        ...(threadId ? { threadId } : {}),
      })),
      ...threads.items.map(({ id, title }) => ({
        kind: 'thread' as const,
        id,
        title,
        workspaceId,
      })),
      ...messages.items.map(({ id, title, threadId }) => ({
        kind: 'item' as const,
        id,
        title,
        workspaceId,
        threadId,
      })),
    ];
    return {
      items,
      truncated: artifacts.truncated || threads.truncated || messages.truncated,
    };
  };
}

async function searchThreads(
  history: ReturnType<typeof workspaceHistory>,
  query: string
): Promise<{
  readonly items: readonly { readonly id: string; readonly title: string }[];
  readonly truncated: boolean;
}> {
  const { client, target, request, options } = await connectHistory(history);
  let top: MatchedThreadSummary[] = [];
  let truncated = false;
  let afterRowid: number | null = 0;

  while (afterRowid !== null) {
    history.signal?.throwIfAborted();
    const page: ThreadSearchResult = await client.read(
      target,
      historySearchOperations.ops.threads,
      { ...request, query, afterRowid, limit: APP_SEARCH_RESULT_LIMIT },
      options
    );
    if (page.truncated) truncated = true;
    if (page.items.length > 0) {
      top = [...top, ...page.items].sort(
        (left, right) =>
          compareCodeUnits(right.updatedAt, left.updatedAt) || right.rowid - left.rowid
      );
      if (top.length > APP_SEARCH_RESULT_LIMIT) {
        truncated = true;
        top = top.slice(0, APP_SEARCH_RESULT_LIMIT);
      }
    }
    afterRowid = page.nextRowid;
  }

  return {
    items: top.map(({ id, title }) => ({ id, title })),
    truncated,
  };
}

async function searchMessages(
  history: ReturnType<typeof workspaceHistory>,
  query: string
): Promise<{ readonly items: readonly MatchedExcerptMessage[]; readonly truncated: boolean }> {
  const { client, target, request, options } = await connectHistory(history);
  const items: MatchedExcerptMessage[] = [];
  const targetWithProbe = APP_SEARCH_RESULT_LIMIT + 1;
  let before: number | null = null;
  let readableRows = 0;
  let readableBytes = 0;

  while (items.length < targetWithProbe) {
    history.signal?.throwIfAborted();
    const remaining = targetWithProbe - items.length;
    const remainingBytes = Math.max(0, APP_SEARCH_MAX_READABLE_BYTES - readableBytes);
    const page: MessagePage = await client.read(
      target,
      historySearchOperations.ops.messages,
      {
        ...request,
        query,
        before,
        projection: 'excerpt',
        limit: remaining,
        maxTotalBytes: remainingBytes,
        allowFirstOversize: readableRows === 0,
      },
      options
    );
    readableRows += page.readableRows;
    readableBytes += page.readableBytes;
    const fileEntries: FileBackedEntry[] = [];
    for (const hit of page.found) {
      if (hit.kind === 'file') fileEntries.push(hit.file);
    }
    const fileMatches = new Map<number, MatchedExcerptMessage>();
    if (fileEntries.length > 0) {
      const { matches } = await fileWorkerMatchHistoryItems(
        {
          dataRoot: history.dataRoot,
          owner: history.owner,
          query,
          entries: fileEntries,
          projection: 'excerpt',
          limit: remaining,
        },
        history.signal
      );
      for (const entry of matches) {
        if (entry.kind === 'excerpt') fileMatches.set(entry.index, entry.match);
      }
    }
    let fileIndex = 0;
    for (const hit of page.found) {
      if (items.length >= targetWithProbe) break;
      if (hit.kind === 'excerpt') {
        items.push(hit.match);
      } else if (hit.kind === 'file') {
        const matched = fileMatches.get(fileIndex);
        fileIndex += 1;
        if (matched) items.push(matched);
      }
    }
    before = page.next;
    if (before === null) break;
    if (page.hitTotalByteLimit || readableBytes >= APP_SEARCH_MAX_READABLE_BYTES) break;
  }

  const truncated = items.length > APP_SEARCH_RESULT_LIMIT || before !== null;
  return {
    items: items.slice(0, APP_SEARCH_RESULT_LIMIT),
    truncated,
  };
}
