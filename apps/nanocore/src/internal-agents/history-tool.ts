import type { Item, Turn } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import {
  eachOnce,
  type GivenKnowledge,
  type GivenPage,
  type TurnKnowledge,
} from '../knowledge/knowledge-given.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error.js';
import { knowledgeWorkItemId } from '../runtime/core-run-turns.js';
import {
  historySearchOperations,
  type MatchedToolMessage,
  type MessagePage,
  redactedItemText,
} from '../runtime/history-message-search.js';
import type { FileBackedEntry } from '../runtime/history-records.js';
import { readOpenSources } from '../runtime/source-lineage-read.js';
import {
  connectHistory,
  getTurnMetadata,
  type WorkspaceHistoryScope,
} from '../runtime/work-history.js';
import { recordTurn } from '../runtime/work-history-writes.js';
import {
  MAX_SEARCH_QUERY_LENGTH,
  type ParsedSearchQuery,
  parseSearchQuery,
} from '../search-text.js';
import { contextIsExternallyInfluenced } from '../security/context-influence.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { fileWorkerMatchHistoryItems } from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { decodeCursor, encodeCursor, takeBounded } from './bounded-text.js';
import type { AgentTool, AgentToolResult } from './internal-agent-loop.js';
import { failed } from './operation-tool.js';
import {
  internalContextItems,
  isFromPerson,
  readConversationTurns,
  toldChanges,
} from './rolling-context.js';

/** Most text of one page, in its JSON form. The whole result stays below what a Tool may show. */
const PAGE_BYTES = 32 * 1024;
/** Most found messages of one page. */
const MAX_FOUND = 20;
/** Most text of one found message, so that a full page of them stays within the page. */
const FOUND_BYTES = Math.floor(PAGE_BYTES / MAX_FOUND);
/** Most pages of the stored search that one call looks at, so that a call stays short. */
const SEARCH_PAGES = 8;
/** Total visible rows and bytes one Tool search inspects; hidden rows never count against either. */
const SEARCH_MAX_READABLE_ROWS = SEARCH_PAGES * 512;
const SEARCH_MAX_READABLE_BYTES = SEARCH_PAGES * 1024 * 1024;

const input = z
  .object({
    query: z
      .string()
      .min(1)
      .max(MAX_SEARCH_QUERY_LENGTH)
      .optional()
      .describe(
        'Words to find in earlier messages (case-insensitive, any order; wrap in double quotes for whole words in order). Give this or range.'
      ),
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
  readonly openGiven: (history: WorkspaceHistoryScope) => Pick<GivenKnowledge, 'knowledgeOf'>;
  /** Records on the running Turn that its answer can rest on these pages from now on. */
  readonly recordGiven: (query: string, pages: readonly GivenPage[]) => Promise<void>;
}

/** The Tool of one run, and whether what it showed may still be used. */
export interface HistoryReader {
  readonly tool: AgentTool;
  /**
   * Whether the person and the readers of the conversation may still see every Item that this run
   * showed the model. Ask it before anything is published that the model wrote after it read.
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
  /** What became of the Knowledge that an answer rests on, when it is not the same any more. */
  readonly knowledge?: ReturnType<typeof toldChanges>;
}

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
 * that the readers of this conversation may be shown. Beside an answer it says which Knowledge behind
 * it was changed or withdrawn since. Pages are bounded; a cursor goes on.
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
   * Finds the Knowledge that stands behind the answers of one Turn of a conversation. An answer can
   * repeat what any earlier Turn was given. The Knowledge Manager records what it read on the Turn that
   * asked it, so its own Turn does not say everything.
   */
  function knowledgeBehind(
    history: WorkspaceHistoryScope,
    turns: readonly Turn[]
  ): (turnId: string) => Promise<TurnKnowledge> {
    const given = openGiven(history);
    const known = new Map<string, TurnKnowledge>();
    async function find(turnId: string): Promise<TurnKnowledge> {
      const before = turns.slice(0, turns.findIndex(({ id }) => id === turnId) + 1);
      const places = before.map(({ id, threadId }) => ({ threadId, turnId: id }));
      const behind = [...(await given.knowledgeOf(places)).values()];
      const isManager = before.at(-1)?.items.some(({ id }) => id === knowledgeWorkItemId(turnId));
      return {
        pages: behind.flatMap(({ pages }) => pages),
        changes: eachOnce(behind.flatMap(({ changes }) => changes)),
        isChecked: !isManager && behind.every(({ isChecked }) => isChecked),
      };
    }
    return async (turnId) => {
      const knowledge = known.get(turnId) ?? (await find(turnId));
      known.set(turnId, knowledge);
      return knowledge;
    };
  }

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
    parsedQuery: ParsedSearchQuery,
    before: number | null,
    limit: number
  ): Promise<AgentToolResult> {
    if (parsedQuery.terms.length === 0) {
      return show([], new Map(), query, null, false);
    }
    const { client, target, request, options } = await connectHistory(history);
    const found: ShownItem[] = [];
    const turnIds = new Set<string>();
    const behind = new Map<string, TurnKnowledge>();
    const conversations = new Map<string, ReturnType<typeof knowledgeBehind>>();
    let next: number | null = before;
    let firstPage = true;
    let totalReadableRows = 0;
    let totalReadableBytes = 0;
    let hasMoreMatch = false;
    let hitTotalByteLimit = false;
    while (
      !hasMoreMatch &&
      !hitTotalByteLimit &&
      totalReadableRows < SEARCH_MAX_READABLE_ROWS &&
      totalReadableBytes < SEARCH_MAX_READABLE_BYTES &&
      (firstPage || next !== null)
    ) {
      firstPage = false;
      history.signal?.throwIfAborted();
      const remainingRows = SEARCH_MAX_READABLE_ROWS - totalReadableRows;
      const remainingBytes = SEARCH_MAX_READABLE_BYTES - totalReadableBytes;
      const page: MessagePage = await client.read(
        target,
        historySearchOperations.ops.messages,
        {
          ...request,
          query,
          before: next,
          excludeTurnId: turnId,
          outputThreadId,
          limit: limit - found.length + 1,
          maxReadableRows: remainingRows,
          maxTotalBytes: remainingBytes,
          allowFirstOversize: totalReadableRows === 0,
          projection: 'tool',
          maxTextBytes: FOUND_BYTES,
        },
        options
      );
      totalReadableRows += page.readableRows;
      totalReadableBytes += page.readableBytes;
      const fileEntries: FileBackedEntry[] = [];
      for (const hit of page.found) {
        if (hit.kind === 'file') fileEntries.push(hit.file);
      }
      const fileMatches = new Map<number, MatchedToolMessage>();
      if (fileEntries.length > 0) {
        const { matches } = await fileWorkerMatchHistoryItems(
          {
            dataRoot: history.dataRoot,
            owner: history.owner,
            query,
            entries: fileEntries,
            excludeTurnId: turnId,
            projection: 'tool',
            maxTextBytes: FOUND_BYTES,
          },
          history.signal
        );
        for (const entry of matches) {
          if (entry.kind === 'tool') fileMatches.set(entry.index, entry.match);
        }
      }
      const matching: { readonly position: number; readonly item: MatchedToolMessage }[] = [];
      let fileIndex = 0;
      for (const hit of page.found) {
        if (hit.kind === 'tool') {
          matching.push({ position: hit.position, item: hit.match });
        } else if (hit.kind === 'file') {
          const matched = fileMatches.get(fileIndex);
          fileIndex += 1;
          if (matched) matching.push({ position: hit.position, item: matched });
        }
      }
      const open = await openItems(
        history,
        matching.map(({ item }) => item.id)
      );
      let stoppedMidPage: number | null = null;
      for (const { position, item } of matching) {
        if (!open.has(item.id)) continue;
        if (found.length >= limit) {
          hasMoreMatch = true;
          stoppedMidPage = position + 1;
          break;
        }
        if (!isFromPerson(item)) {
          const { threadId } = item;
          const behindOf =
            conversations.get(threadId) ??
            knowledgeBehind(history, await readConversationTurns(history, threadId));
          conversations.set(threadId, behindOf);
          behind.set(item.turnId, await behindOf(item.turnId));
        }
        found.push({
          threadId: item.threadId,
          turnId: item.turnId,
          itemId: item.id,
          type: item.type,
          createdAt: item.createdAt,
          text: item.text,
          ...(item.truncated ? { truncated: true } : {}),
        });
        turnIds.add(item.turnId);
      }
      next = stoppedMidPage !== null ? stoppedMidPage : page.next;
      if (page.hitTotalByteLimit && !hasMoreMatch) hitTotalByteLimit = true;
    }
    await passOnInfluence(
      history,
      await Promise.all([...turnIds].map((id) => getTurnMetadata(history, id)))
    );
    const stoppedAtBound = next !== null && found.length < limit;
    return show(
      found,
      behind,
      query,
      next === null ? null : encodeCursor({ before: next }),
      stoppedAtBound
    );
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
    const behindOf = knowledgeBehind(history, turns);
    const behind = new Map<string, TurnKnowledge>();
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
      if (!isFromPerson(item)) behind.set(item.turnId, await behindOf(item.turnId));
      const taken = takeBounded(redactedItemText(item), offset, budget);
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
    behind: ReadonlyMap<string, TurnKnowledge>,
    query: string,
    next: string | null,
    stoppedAtBound = false
  ): Promise<AgentToolResult> => {
    const pages = new Map<string, GivenPage>();
    for (const item of items) {
      if (isFromPerson(item)) continue;
      for (const page of behind.get(item.turnId)?.pages ?? []) {
        const key = JSON.stringify(page);
        if (!recorded.has(key)) pages.set(key, page);
      }
    }
    if (pages.size > 0) await recordGiven(query, [...pages.values()]);
    for (const key of pages.keys()) recorded.add(key);
    for (const { itemId } of items) used.add(itemId);
    const withKnowledge = (item: ShownItem): ShownItem => {
      const known = isFromPerson(item) ? undefined : behind.get(item.turnId);
      const knowledge = known && toldChanges(known.changes, known.isChecked);
      return knowledge && Object.keys(knowledge).length > 0 ? { ...item, knowledge } : item;
    };
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            items: items.map(withKnowledge),
            next,
            ...(stoppedAtBound ? { stoppedAtBound: true } : {}),
          }),
        },
      ],
    };
  };

  const tool: AgentTool = {
    name: 'thread.history.read',
    description:
      'Read earlier messages of the conversations in this Workspace that the person may read now. Give query to find messages containing all given words in any order (use double quotes for whole words in order), or range to read the original Items of the part that a context summary covers, in order. knowledge beside an answer names the pages behind it that were changed or withdrawn since, or says that its sources cannot be checked; ask Knowledge or Memory for what is current. A result with next has more: call again with the same input and cursor set to next. When stoppedAtBound is true, not everything was looked at yet; go on with cursor set to next instead of treating the result as absent.',
    input,
    async execute(value, { signal }) {
      signal.throwIfAborted();
      const { query, range: askedRange, cursor, limit = 5 } = value as z.output<typeof input>;
      if (query === undefined && askedRange === undefined)
        return failed({ code: 'invalid_tool_input', message: 'Set either "query" or "range".' });
      if (query !== undefined && askedRange !== undefined)
        return failed({
          code: 'invalid_tool_input',
          message: 'Set only one of "query" or "range".',
        });
      const parsedQuery = query !== undefined ? parseSearchQuery(query) : null;
      if (parsedQuery && !parsedQuery.ok) {
        return failed({ code: 'invalid_tool_input', message: parsedQuery.message });
      }
      const compiledQuery = parsedQuery?.ok ? parsedQuery.query : null;
      const searchFrom = cursor === undefined ? { before: null } : decodeCursor(cursor, ['before']);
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
            query !== undefined && compiledQuery !== null
              ? search(history, query, compiledQuery, searchFrom!.before, limit)
              : range(history, askedRange!, rangeFrom!, limit),
          signal
        );
      } catch (error) {
        signal.throwIfAborted();
        if (
          error instanceof StoreRecordNotFoundError ||
          (error instanceof StorageOperationRefusalError && error.code === 'not_found')
        )
          return unavailable();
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
      (await readAs(async (history) => (await openItems(history, [...used])).size, signal)) ===
        used.size,
  };
}
