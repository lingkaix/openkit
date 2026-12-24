import type { Item, Turn } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import type { GivenKnowledge, GivenPage } from '../knowledge/knowledge-given.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error.js';
import { knowledgeWorkItemId } from '../runtime/core-run-turns.js';
import {
  historySearchOperations,
  isMatchingMessage,
  type MessagePage,
} from '../runtime/history-message-search.js';
import { readOpenSources } from '../runtime/source-lineage-read.js';
import {
  connectHistory,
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
import {
  internalContextItems,
  isFromPerson,
  isRestart,
  readConversationTurns,
} from './rolling-context.js';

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
  /** Runs `use` with the history of this Workspace as the person may read it now. */
  readonly readAs: <T>(
    use: (history: WorkspaceHistoryScope) => Promise<T>,
    signal: AbortSignal
  ) => Promise<T>;
  /** Opens the record of the Knowledge that earlier Turns were given, for one read. */
  readonly openGiven: (
    history: WorkspaceHistoryScope
  ) => Pick<GivenKnowledge, 'givenTo' | 'withdrawn'>;
  /** Records on the running Turn that its answer can rest on these pages from now on. */
  readonly recordGiven: (query: string, pages: readonly GivenPage[]) => Promise<void>;
}

/** The Tool of one run, and whether what it showed may still be used. */
export interface HistoryReader {
  readonly tool: AgentTool;
  /**
   * Whether the person and the readers of the conversation may still see every Item that this run
   * showed the model. Ask it before anything is published that the model wrote after it read. The
   * Knowledge behind those Items is on the record of the running Turn.
   */
  readonly mayStillUse: (signal: AbortSignal) => Promise<boolean>;
}

/** One Item as the model reads it. Text that does not fit in the page goes on at `next`. */
interface ShownItem {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly type: Item['type'];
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

/**
 * The Tool `thread.history.read`: earlier messages of the conversations of this Workspace.
 *
 * It finds messages by their words, or reads the exact part of a Thread that a context summary
 * names. Each call admits the person again, and shows only Items that the person may read now and
 * that the readers of this conversation may be shown. An answer that rests on withdrawn Knowledge is
 * not shown, because the original of that answer stays in its Thread. Pages are bounded; a cursor
 * goes on.
 */
export function createHistoryReader(scope: HistoryToolScope): HistoryReader {
  const { turnId, outputThreadId, readAs, openGiven, recordGiven } = scope;
  /** Every Item whose text the model got in this run. */
  const used = new Set<string>();
  /** Every page behind them that the running Turn has on record. */
  const recorded = new Set<string>();

  /**
   * Those of these Items that this answer may use: the person may read them, and so may everybody
   * who reads the conversation (`readOpenSources`).
   */
  async function openItems(
    history: WorkspaceHistoryScope,
    itemIds: readonly string[]
  ): Promise<ReadonlySet<string>> {
    if (itemIds.length === 0) return new Set();
    const sources = { threadIds: [], turnIds: [], itemIds };
    return new Set((await readOpenSources(history, outputThreadId, sources)).itemIds);
  }
  /**
   * Finds the pages that stand behind the answers of one Turn of a conversation, or null when those
   * answers are not shown. An answer can repeat what any earlier Turn was given since the last
   * restart, also when nobody knows what that was. The Knowledge Manager records what it read on the Turn that asked it, so its own answer
   * is never shown: the notebook has what is current.
   */
  function knowledgeBehind(
    history: WorkspaceHistoryScope,
    turns: readonly Turn[]
  ): (turnId: string) => Promise<readonly GivenPage[] | null> {
    const given = openGiven(history);
    const known = new Map<string, readonly GivenPage[] | null>();
    /** The first Turn after each restart from which on no answer holds. */
    const broken = new Map<number, number>();
    async function find(turnId: string): Promise<readonly GivenPage[] | null> {
      const index = turns.findIndex(({ id }) => id === turnId);
      const turn = turns[index];
      if (!turn || turn.items.some(({ id }) => id === knowledgeWorkItemId(turnId))) return null;
      const start = turns.findLastIndex((earlier, at) => at <= index && isRestart(earlier));
      if (index >= (broken.get(start) ?? turns.length)) return null;
      const pages: GivenPage[] = [];
      for (let at = Math.max(start, 0); at <= index; at += 1) {
        const { id, threadId } = turns[at] as Turn;
        const own = await given.givenTo({ threadId, turnId: id });
        if (!own) {
          broken.set(start, at);
          return null;
        }
        pages.push(...own);
      }
      if ((await given.withdrawn(pages)).size === 0) return pages;
      broken.set(start, index);
      return null;
    }
    return async (turnId) => {
      if (!known.has(turnId)) known.set(turnId, await find(turnId));
      return known.get(turnId) as readonly GivenPage[] | null;
    };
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
    const behind = new Map<string, readonly GivenPage[]>();
    const conversations = new Map<string, ReturnType<typeof knowledgeBehind>>();
    let next: number | null = after;
    for (let pages = 0; pages < SEARCH_PAGES && next !== null && found.length < limit; pages++) {
      const page: MessagePage = await client.read(
        target,
        historySearchOperations.ops.messages,
        { ...request, query, after: next, limit: limit - found.length },
        options
      );
      const matching: Item[] = [];
      for (const entry of page.found) {
        const item = await loadItem(history, entry);
        if (item.turnId !== turnId && isMatchingMessage(item, query)) matching.push(item);
      }
      const open = await openItems(
        history,
        matching.map(({ id }) => id)
      );
      for (const item of matching) {
        if (!open.has(item.id)) continue;
        if (!isFromPerson(item)) {
          const { threadId } = item;
          const pagesOf =
            conversations.get(threadId) ??
            knowledgeBehind(history, await readConversationTurns(history, threadId));
          conversations.set(threadId, pagesOf);
          const pages = await pagesOf(item.turnId);
          if (!pages) continue;
          behind.set(item.turnId, pages);
        }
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
    return show(found, behind, query, next === null ? null : encodeCursor({ after: next }));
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
    const turns = await readConversationTurns(history, threadId);
    const items = internalContextItems(turns, turnId);
    const open = await openItems(
      history,
      items.map(({ id }) => id)
    );
    if (open.size === 0) return unavailable();
    const first = items.findIndex(({ id }) => id === firstItemId);
    const last = items.findIndex(({ id }) => id === lastItemId);
    if (first < 0 || last < first)
      return failed({
        code: 'history_range_unavailable',
        message: 'The Thread has no such range of Items that can be shown.',
      });
    const part = items.slice(first, last + 1).filter((item) => open.has(item.id));
    const pagesOf = knowledgeBehind(history, turns);
    const behind = new Map<string, readonly GivenPage[]>();
    const query = `${firstItemId} ${lastItemId}`;
    const shownItems: ShownItem[] = [];
    let budget = PAGE_BYTES;
    let { index, offset } = from;
    const answer = async (next: string | null) => {
      const sources = new Set(shownItems.map((item) => item.turnId));
      await passOnInfluence(
        history,
        turns.filter(({ id }) => sources.has(id))
      );
      return show(shownItems, behind, query, next);
    };
    while (index < part.length && shownItems.length < limit) {
      const item = part[index] as Item;
      if (!isFromPerson(item)) {
        const pages = await pagesOf(item.turnId);
        if (!pages) {
          index += 1;
          offset = 0;
          continue;
        }
        behind.set(item.turnId, pages);
      }
      const taken = takeBounded(textOf(item), offset, budget);
      // Each page shows something, so that a reader always moves on.
      if (taken.part === '' && shownItems.length > 0) break;
      shownItems.push(shown(item, taken.part, taken.next !== null || offset > 0));
      budget -= Buffer.byteLength(JSON.stringify(taken.part));
      if (taken.next !== null) {
        offset = taken.next;
        return answer(encodeCursor({ index, offset }));
      }
      index += 1;
      offset = 0;
    }
    return answer(index < part.length ? encodeCursor({ index, offset }) : null);
  }

  /** Remembers what a page shows, because the answer of the run can hold it from now on. */
  const show = async (
    items: readonly ShownItem[],
    behind: ReadonlyMap<string, readonly GivenPage[]>,
    query: string,
    next: string | null
  ): Promise<AgentToolResult> => {
    const pages = new Map<string, GivenPage>();
    for (const item of items) {
      if (isFromPerson(item)) continue;
      for (const page of behind.get(item.turnId) ?? []) {
        const key = JSON.stringify(page);
        if (!recorded.has(key)) pages.set(key, page);
      }
    }
    if (pages.size > 0) await recordGiven(query, [...pages.values()]);
    for (const key of pages.keys()) recorded.add(key);
    for (const { itemId } of items) used.add(itemId);
    return {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ items, next }) }],
    };
  };

  const tool: AgentTool = {
    name: 'thread.history.read',
    description:
      'Read earlier messages of the conversations in this Workspace that the person may read now. Give query to find messages with these words, or range to read the original Items of the part that a context summary covers, in order. An answer that rests on Knowledge which was changed or withdrawn since is left out; ask Knowledge for what is current. A result with next has more: call again with the same input and cursor set to next.',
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
  return {
    tool,
    mayStillUse: async (signal) =>
      used.size === 0 ||
      (await readAs(
        async (history) => (await openItems(history, [...used])).size === used.size,
        signal
      )),
  };
}
