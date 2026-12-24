import type { AppSearchResult } from '@openkit/app-api-schemas';
import type { Item } from '@openkit/protocol';
import type { SearchSource } from './app-search.js';
import { listArtifacts } from './artifacts.js';
import {
  historySearchOperations,
  isMatchingMessage,
  type MessagePage,
} from './runtime/history-message-search.js';
import { connectHistory, listThreads, loadItem, workspaceHistory } from './runtime/work-history.js';
import { containsQuery, matchExcerpt } from './search-text.js';

/** Finds Threads by name or first words, messages and continuation summaries by their text, and Artifacts by title or summary. */
export function searchHistory(dataRoot: string): SearchSource {
  return async ({ workspaceId, query, context }): Promise<AppSearchResult[]> => {
    const history = {
      ...workspaceHistory(dataRoot, workspaceId, context.caller),
      signal: context.signal,
    };
    const [artifacts, threads] = await Promise.all([listArtifacts(history), listThreads(history)]);
    return [
      ...artifacts
        .filter(
          ({ title, summary }) => containsQuery(title, query) || containsQuery(summary, query)
        )
        .map(({ id, title, threadId }) => ({
          kind: 'artifact' as const,
          id,
          title,
          workspaceId,
          ...(threadId ? { threadId } : {}),
        })),
      ...threads
        .filter(({ name, preview }) => containsQuery(name, query) || containsQuery(preview, query))
        .map(({ id, name }) => ({ kind: 'thread' as const, id, title: name || id, workspaceId })),
      ...(await searchMessages(history, query)).map(({ id, text, threadId }) => ({
        kind: 'item' as const,
        id,
        title: matchExcerpt(text, query),
        workspaceId,
        threadId,
      })),
    ];
  };
}

async function searchMessages(history: ReturnType<typeof workspaceHistory>, query: string) {
  const { client, target, request, options } = await connectHistory(history);
  const messages: Extract<Item, { text: string }>[] = [];
  for (let after: number | null = 0; after !== null; ) {
    const page: MessagePage = await client.read(
      target,
      historySearchOperations.ops.messages,
      { ...request, query, after },
      options
    );
    for (const entry of page.found) {
      const item = await loadItem(history, entry);
      if (isMatchingMessage(item, query)) messages.push(item);
    }
    after = page.next;
  }
  return messages;
}
