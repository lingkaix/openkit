import type { Item } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error.js';
import {
  historySearchOperations,
  isForAudience,
  isMatchingMessage,
  type MessageAudience,
  type MessagePage,
} from '../runtime/history-message-search.js';
import { readOpenSources } from '../runtime/source-lineage-read.js';
import {
  connectHistory,
  getThread,
  getTurnMetadata,
  loadItem,
  type WorkspaceHistoryScope,
} from '../runtime/work-history.js';
import { recordTurn } from '../runtime/work-history-writes.js';
import { contextIsExternallyInfluenced } from '../security/context-influence.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { decodeCursor, encodeCursor, takeBounded } from './bounded-text.js';
import type { AgentTool, AgentToolResult } from './internal-agent-loop.js';
import { failed } from './operation-tool.js';
import { redactInternalAgentText } from './redaction.js';
import { internalContextItems, readConversationTurns } from './rolling-context.js';

/** Most text of one page, in its JSON form. The whole result stays below what a Tool may show. */
const PAGE_BYTES = 32 * 1024;
/** Most found messages of one page. */
const MAX_FOUND = 20;
/** Most text of one found message, so that a full page of them stays within the page. */
const FOUND_BYTES = Math.floor(PAGE_BYTES / MAX_FOUND);
/** Most pages of the stored search that one call looks at, so that a call stays short. */
const SEARCH_PAGES = 8;

const input = z
  .object({
    query: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe('Words to find in earlier messages. Give this or range.'),
    range: z
      .object({
        threadId: z.string().min(1),
        firstItemId: z.string().min(1),
        lastItemId: z.string().min(1),
      })
      .strict()
      .optional()
      .describe(
        'The Items from firstItemId to lastItemId of one Thread, as a context summary names them.'
      ),
    cursor: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('The next value of the page before, to read on with the same query or range.'),
    limit: z
      .number()
      .int()
      .positive()
      .max(MAX_FOUND)
      .optional()
      .describe('Most Items of one page.'),
  })
  .strict();

/** What binds each read. The model chooses none of it. */
export interface HistoryToolScope {
  /** The running Turn. What it holds is in the context of the model already. */
  readonly turnId: string;
  /** The conversation that receives the answer. Everybody who reads it may read what it shows. */
  readonly outputThreadId: string;
  /** Who reads the answer of the run: in a private conversation its person alone. */
  readonly audience: MessageAudience;
  /** Runs `use` with the history of this Workspace as the person may read it now. */
  readonly readAs: <T>(
    use: (history: WorkspaceHistoryScope) => Promise<T>,
    signal: AbortSignal
  ) => Promise<T>;
}

/** One Item as the model reads it. Text that does not fit in the page goes on at `next`. */
interface ShownItem {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly type: string;
  readonly createdAt: string;
  readonly text: string;
  readonly truncated?: true;
}

const textOf = (item: Item): string =>
  redactInternalAgentText(
    item.type === 'user-message' || item.type === 'assistant-message'
      ? item.text
      : JSON.stringify(item)
  );

const shown = (item: Item, text: string, truncated: boolean): ShownItem => ({
  threadId: item.threadId,
  turnId: item.turnId,
  itemId: item.id,
  type: item.type,
  createdAt: item.createdAt,
  text,
  ...(truncated ? { truncated: true } : {}),
});

const unavailable = () =>
  failed({
    code: 'history_unavailable',
    message: 'This history is not available to the person of this conversation now.',
  });

const result = (items: readonly ShownItem[], next: string | null): AgentToolResult => ({
  isError: false,
  content: [{ type: 'text', text: JSON.stringify({ items, next }) }],
});

/**
 * The Tool `thread.history.read`: earlier messages of the conversations of this Workspace.
 *
 * It finds messages by their words, or reads the exact part of a Thread that a context summary
 * names. Each call admits the person again, and shows only Threads that the person may read now and
 * that the readers of this conversation may be shown. Pages are bounded; a cursor goes on.
 */
export function createHistoryReadTool(scope: HistoryToolScope): AgentTool {
  const { turnId, outputThreadId, audience, readAs } = scope;

  /**
   * The Threads of these Items whose text this answer may use: the person may read them, and so may
   * everybody who reads the conversation (`readOpenSources`).
   */
  async function openThreads(
    history: WorkspaceHistoryScope,
    items: readonly Item[]
  ): Promise<ReadonlySet<string>> {
    const threadIds = [...new Set(items.map((item) => item.threadId))];
    if (threadIds.length === 0) return new Set();
    const open = await readOpenSources(history, outputThreadId, {
      threadIds,
      turnIds: [],
      itemIds: [],
    });
    return new Set(open.threadIds);
  }
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(input, { io: 'input' });

  /**
   * Marks the running Turn when what it is shown came from external content, as its context would.
   * It is stored before the model can use what it reads.
   */
  async function passOnInfluence(
    history: WorkspaceHistoryScope,
    turns: Iterable<{ readonly externallyInfluenced?: unknown }>
  ): Promise<void> {
    if (![...turns].some(contextIsExternallyInfluenced)) return;
    await recordTurn({ ...history, caller: CORE_CALLER }, turnId, {
      facts: { externallyInfluenced: true },
    });
  }

  async function search(
    history: WorkspaceHistoryScope,
    query: string,
    after: number,
    limit: number
  ): Promise<AgentToolResult> {
    const { client, target, request, options } = await connectHistory(history);
    const found: ShownItem[] = [];
    const sources: Item[] = [];
    let next: number | null = after;
    for (let pages = 0; pages < SEARCH_PAGES && next !== null && found.length < limit; pages++) {
      const page: MessagePage = await client.read(
        target,
        historySearchOperations.ops.messages,
        { ...request, query, after: next, limit: limit - found.length, audience },
        options
      );
      const matching: Item[] = [];
      for (const entry of page.found) {
        const item = await loadItem(history, entry);
        if (item.turnId !== turnId && isMatchingMessage(item, query)) matching.push(item);
      }
      const open = await openThreads(history, matching);
      for (const item of matching) {
        if (!open.has(item.threadId)) continue;
        const { part, next: rest } = takeBounded(textOf(item), 0, FOUND_BYTES);
        found.push(shown(item, part, rest !== null));
        sources.push(item);
      }
      next = page.next;
    }
    const turnIds = new Set(sources.map((item) => item.turnId));
    await passOnInfluence(
      history,
      await Promise.all([...turnIds].map((id) => getTurnMetadata(history, id)))
    );
    return result(found, next === null ? null : encodeCursor({ after: next }));
  }

  async function range(
    history: WorkspaceHistoryScope,
    {
      threadId,
      firstItemId,
      lastItemId,
    }: { threadId: string; firstItemId: string; lastItemId: string },
    from: { index: number; offset: number },
    limit: number
  ): Promise<AgentToolResult> {
    if (!isForAudience(await getThread(history, threadId), audience)) return unavailable();
    const turns = await readConversationTurns(history, threadId);
    const all = internalContextItems(turns, turnId);
    const open = await openThreads(history, all);
    if (!open.has(threadId)) return unavailable();
    const items = all.filter((item) => open.has(item.threadId));
    const first = items.findIndex(({ id }) => id === firstItemId);
    const last = items.findIndex(({ id }) => id === lastItemId);
    if (first < 0 || last < first)
      return failed({
        code: 'history_range_unavailable',
        message: 'The Thread has no such range of Items that can be shown.',
      });
    const part = items.slice(first, last + 1);
    const sources = new Set(part.map((item) => item.turnId));
    await passOnInfluence(
      history,
      turns.filter(({ id }) => sources.has(id))
    );
    const shownItems: ShownItem[] = [];
    let budget = PAGE_BYTES;
    let { index, offset } = from;
    while (index < part.length && shownItems.length < limit) {
      const item = part[index] as Item;
      const taken = takeBounded(textOf(item), offset, budget);
      // Each page shows something, so that a reader always moves on.
      if (taken.part === '' && shownItems.length > 0) break;
      shownItems.push(shown(item, taken.part, taken.next !== null || offset > 0));
      budget -= Buffer.byteLength(JSON.stringify(taken.part));
      if (taken.next !== null) {
        offset = taken.next;
        return result(shownItems, encodeCursor({ index, offset }));
      }
      index += 1;
      offset = 0;
    }
    return result(shownItems, index < part.length ? encodeCursor({ index, offset }) : null);
  }

  return {
    name: 'thread.history.read',
    description:
      'Read earlier messages of the conversations in this Workspace that the person may read now. Give query to find messages with these words, or range to read the original Items of the part that a context summary covers, in order. A result with next has more: call again with the same input and cursor set to next.',
    inputSchema,
    async execute(value, { signal }) {
      signal.throwIfAborted();
      const parsed = input.safeParse(value);
      if (
        !parsed.success ||
        (parsed.data.query === undefined) === (parsed.data.range === undefined)
      )
        return failed({ code: 'invalid_tool_input' });
      const { query, cursor, limit = 5 } = parsed.data;
      const searchFrom = cursor === undefined ? { after: 0 } : decodeCursor(cursor, ['after']);
      const rangeFrom =
        cursor === undefined ? { index: 0, offset: 0 } : decodeCursor(cursor, ['index', 'offset']);
      if (query !== undefined ? !searchFrom : !rangeFrom)
        return failed({
          code: 'invalid_tool_input',
          message: 'The cursor is not one of this read.',
        });
      try {
        return await readAs(
          (history) =>
            query !== undefined
              ? search(history, query, searchFrom!.after, limit)
              : range(history, parsed.data.range!, rangeFrom!, limit),
          signal
        );
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof StoreRecordNotFoundError) return unavailable();
        logRedactedErrorCause('assistant_history_not_read', error);
        return error instanceof OperationError
          ? failed({ code: error.code, message: error.message })
          : failed({ code: 'tool_unavailable', message: 'The history gave no result.' });
      }
    },
  };
}
