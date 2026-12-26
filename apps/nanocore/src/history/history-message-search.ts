import { compareCodeUnits, type Item } from '@openkit/protocol';
import { takeBounded } from '../internal-agents/bounded-text.js';
import { redactInternalAgentText } from '../internal-agents/redaction.js';
import {
  containsQuery,
  containsQueryInFields,
  matchExcerpt,
  type ParsedSearchQuery,
  parseSearchQuery,
} from '../search-text.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
} from '../storage/core-write-operation-table.js';
import { mayReadThreadRecord } from '../storage/storage-caller.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  type FileBackedEntry,
  listThreadRowsAfterRowid,
  readItemEntry,
  readThreadRow,
} from './history-records.js';
import { type LineageThreadAudience, mayUseThreadForDestination } from './source-lineage-read.js';

/** Pre-matched message excerpt projected off the main loop for `app.search`. */
export interface MatchedExcerptMessage {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly title: string;
}

/** Pre-matched, redacted, bounded message projected off the main loop for `thread.history.read`. */
export interface MatchedToolMessage {
  readonly id: string;
  readonly turnId: string;
  readonly threadId: string;
  readonly type: Item['type'];
  readonly createdAt: string;
  readonly text: string;
  readonly truncated: boolean;
}

export type MessageSearchHit =
  | { readonly kind: 'excerpt'; readonly position: number; readonly match: MatchedExcerptMessage }
  | { readonly kind: 'tool'; readonly position: number; readonly match: MatchedToolMessage }
  | { readonly kind: 'file'; readonly position: number; readonly file: FileBackedEntry };

interface MessageSearch extends HistoryRequest {
  readonly query: string;
  /** Exclusive upper rowid bound for newest-first paging, or `null` to start from the newest row. */
  readonly before: number | null;
  readonly projection: 'excerpt' | 'tool';
  /** Stops after this many found entries, so that a page stays small. */
  readonly limit?: number | undefined;
  /** Skips Items from this Turn before reading or matching. */
  readonly excludeTurnId?: string | undefined;
  /** UTF-8 JSON byte cap for `projection: 'tool'` text. */
  readonly maxTextBytes?: number | undefined;
  /** Destination Thread for Tool searches; when set, hidden-from-destination rows cost nothing. */
  readonly outputThreadId?: string | undefined;
  /** Optional per-call visible row cap, clamped to `PAGE.rows`. */
  readonly maxReadableRows?: number | undefined;
  /** Optional remaining total visible byte cap for a multi-call search. */
  readonly maxTotalBytes?: number | undefined;
  /** Allows the very first visible row in this call to exceed `maxTotalBytes` so oversized rows progress. */
  readonly allowFirstOversize?: boolean | undefined;
}

export interface MessagePage {
  /** Inline matches projected on the storage worker, and file pointers for the file worker. */
  readonly found: readonly MessageSearchHit[];
  readonly next: number | null;
  /** Readable non-excluded rows inspected in this page; unreadable rows are never counted. */
  readonly readableRows: number;
  /** Readable bytes inspected in this page; unreadable rows are never counted. */
  readonly readableBytes: number;
  /** True when the next visible row would exceed `maxTotalBytes` and was left unconsumed at `next`. */
  readonly hitTotalByteLimit?: boolean | undefined;
}

interface ThreadSearch extends HistoryRequest {
  readonly query: string;
  readonly limit: number;
  /** Exclusive lower rowid bound for single-pass PK paging across separate reads. */
  readonly afterRowid?: number | undefined;
}

export interface MatchedThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly rowid: number;
}

export interface ThreadSearchResult {
  readonly items: readonly MatchedThreadSummary[];
  readonly truncated: boolean;
  readonly nextRowid: number | null;
}

/** Most readable rows and stored bytes that one read looks at, so that writers never wait long. */
const PAGE = { rows: 512, bytes: 1024 * 1024 } as const;
/** Upper cap on raw SQL rows scanned in one worker read when skipping unreadable or hidden rows. */
const MAX_RAW_ROWS_PER_CALL = 2048;
/** Default UTF-8 byte cap per Tool match when `maxTextBytes` is omitted. */
const DEFAULT_TOOL_TEXT_BYTES = 1638;
/** Single-pass PK chunk size for off-Main Thread metadata search across separate reads. */
const THREAD_SEARCH_PAGE_ROWS = 2048;
const DEFAULT_THREAD_SEARCH_LIMIT = 50;

export function isMatchingMessage(
  item: Item,
  query: string | ParsedSearchQuery
): item is Extract<Item, { text: string }> {
  return 'text' in item && containsQuery(item.text, query);
}

/** Projects an Item into its redacted text representation for `thread.history.read`. */
export function redactedItemText(item: Item): string {
  return redactInternalAgentText(
    item.type === 'user-message' || item.type === 'assistant-message'
      ? item.text
      : JSON.stringify(item)
  );
}

/** Projects a matching Item into a compact `app.search` excerpt off the main loop. */
export function projectExcerptMessage(
  item: Item,
  query: ParsedSearchQuery
): MatchedExcerptMessage | null {
  if (!isMatchingMessage(item, query)) return null;
  return {
    id: item.id,
    threadId: item.threadId,
    turnId: item.turnId,
    title: matchExcerpt(item.text, query),
  };
}

/** Projects a matching Item into a redacted, bounded `thread.history.read` entry off the main loop. */
export function projectToolMessage(
  item: Item,
  query: ParsedSearchQuery,
  maxTextBytes = DEFAULT_TOOL_TEXT_BYTES
): MatchedToolMessage | null {
  if (!isMatchingMessage(item, query)) return null;
  const { part, next } = takeBounded(redactedItemText(item), 0, maxTextBytes);
  return {
    id: item.id,
    turnId: item.turnId,
    threadId: item.threadId,
    type: item.type,
    createdAt: item.createdAt,
    text: part,
    truncated: next !== null,
  };
}

export const historySearchOperations = defineOwnerStorageOperations('History', {
  messages: {
    kind: 'read',
    op: 'history.message.search',
    families: ['workspace'],
    bindSubject: (request: MessageSearch) => historyDbKey(request.owner),
    authorize: authorizeHistoryCaller,
    validateInput: (payload: unknown): MessageSearch => {
      const {
        query,
        before,
        limit,
        excludeTurnId,
        projection,
        maxTextBytes,
        outputThreadId,
        maxReadableRows,
        maxTotalBytes,
        allowFirstOversize,
      } = (payload ?? {}) as Partial<MessageSearch>;
      const parsed = typeof query === 'string' ? parseSearchQuery(query) : null;
      if (
        !parsed ||
        !parsed.ok ||
        parsed.query.terms.length === 0 ||
        (before !== null && (!Number.isSafeInteger(before) || (before as number) < 0)) ||
        (projection !== 'excerpt' && projection !== 'tool') ||
        (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) ||
        (excludeTurnId !== undefined &&
          (typeof excludeTurnId !== 'string' || excludeTurnId.length === 0)) ||
        (maxTextBytes !== undefined && !(Number.isSafeInteger(maxTextBytes) && maxTextBytes > 0)) ||
        (outputThreadId !== undefined &&
          (typeof outputThreadId !== 'string' || outputThreadId.length === 0)) ||
        (maxReadableRows !== undefined &&
          !(Number.isSafeInteger(maxReadableRows) && maxReadableRows > 0)) ||
        (maxTotalBytes !== undefined &&
          !(Number.isSafeInteger(maxTotalBytes) && maxTotalBytes >= 0)) ||
        (allowFirstOversize !== undefined && typeof allowFirstOversize !== 'boolean')
      )
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'message-search',
          stage: 'validate',
        });
      return {
        ...parseHistoryRequest(payload),
        query: query!,
        before: before ?? null,
        projection,
        ...(limit === undefined ? {} : { limit }),
        ...(excludeTurnId === undefined ? {} : { excludeTurnId }),
        ...(maxTextBytes === undefined ? {} : { maxTextBytes }),
        ...(outputThreadId === undefined ? {} : { outputThreadId }),
        ...(maxReadableRows === undefined ? {} : { maxReadableRows }),
        ...(maxTotalBytes === undefined ? {} : { maxTotalBytes }),
        ...(allowFirstOversize === undefined ? {} : { allowFirstOversize }),
      };
    },
    validateOutput: (value: unknown) => value as MessagePage,
    handler: ({ tx }: StorageReadContext, input: MessageSearch): MessagePage => {
      const parsed = parseSearchQuery(input.query);
      if (!parsed.ok || parsed.query.terms.length === 0) {
        return { found: [], next: null, readableRows: 0, readableBytes: 0 };
      }
      let outputThread: LineageThreadAudience | null = null;
      if (input.outputThreadId !== undefined) {
        const foundOutput = readThreadRow(tx, input.owner, input.outputThreadId)?.thread;
        if (!foundOutput || !mayReadThreadRecord(foundOutput, input.caller)) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'History',
            check: 'output-thread',
            stage: 'apply',
          });
        }
        outputThread = foundOutput;
      }
      const visible = new Map<string, boolean>();
      const mayRead = (threadId: string): boolean => {
        const known = visible.get(threadId);
        if (known !== undefined) return known;
        const thread = readThreadRow(tx, input.owner, threadId)?.thread;
        const answer =
          thread !== undefined &&
          mayUseThreadForDestination(thread, input.caller, { output: outputThread });
        visible.set(threadId, answer);
        return answer;
      };
      const rowCap = Math.min(PAGE.rows, input.maxReadableRows ?? PAGE.rows);
      const found: MessageSearchHit[] = [];
      let inlineMatches = 0;
      let cursor = input.before;
      let rawScanned = 0;
      let readableRows = 0;
      let readableBytes = 0;

      while (rawScanned < MAX_RAW_ROWS_PER_CALL) {
        const batchLimit = Math.min(PAGE.rows, MAX_RAW_ROWS_PER_CALL - rawScanned);
        const rows =
          cursor === null
            ? tx.all<{
                readonly position: number;
                readonly id: string;
                readonly turnId: string;
                readonly threadId: string;
              }>(
                `SELECT e.rowid AS position, e.id AS id, e.turn_id AS turnId, t.thread_id AS threadId
                 FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
                 WHERE e.kind = 'item' AND e.is_current = 1
                   AND json_extract(e.identity_json, '$.type') IN ('user-message', 'assistant-message', 'context-summary')
                 ORDER BY e.rowid DESC LIMIT ?`,
                batchLimit
              )
            : tx.all<{
                readonly position: number;
                readonly id: string;
                readonly turnId: string;
                readonly threadId: string;
              }>(
                `SELECT e.rowid AS position, e.id AS id, e.turn_id AS turnId, t.thread_id AS threadId
                 FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
                 WHERE e.kind = 'item' AND e.is_current = 1 AND e.rowid < ?
                   AND json_extract(e.identity_json, '$.type') IN ('user-message', 'assistant-message', 'context-summary')
                 ORDER BY e.rowid DESC LIMIT ?`,
                cursor,
                batchLimit
              );
        if (rows.length === 0) {
          return { found, next: null, readableRows, readableBytes };
        }
        for (const row of rows) {
          rawScanned += 1;
          if (
            !mayRead(row.threadId) ||
            (input.excludeTurnId && row.turnId === input.excludeTurnId)
          ) {
            cursor = row.position;
            continue;
          }
          const loaded = readItemEntry(tx, input.owner, row.id);
          const entry = loaded?.entry;
          const rawBytes = loaded?.contentBytes ?? 0;
          const entryBytes =
            entry && 'file' in entry ? Math.max(rawBytes, entry.file.content.byteLength) : rawBytes;
          const allowOversizeRow = input.allowFirstOversize === true && readableRows === 0;
          if (
            !allowOversizeRow &&
            input.maxTotalBytes !== undefined &&
            readableBytes + entryBytes > input.maxTotalBytes
          ) {
            return {
              found,
              next: cursor ?? row.position + 1,
              readableRows,
              readableBytes,
              hitTotalByteLimit: true,
            };
          }
          if (readableBytes > 0 && readableBytes + entryBytes > PAGE.bytes) {
            return { found, next: cursor, readableRows, readableBytes };
          }
          cursor = row.position;
          readableRows += 1;
          readableBytes += entryBytes;
          if (entry) {
            if ('file' in entry) {
              found.push({ kind: 'file', position: row.position, file: entry.file });
            } else if (input.projection === 'excerpt') {
              const match = projectExcerptMessage(entry.value, parsed.query);
              if (match) {
                found.push({ kind: 'excerpt', position: row.position, match });
                inlineMatches += 1;
              }
            } else {
              const match = projectToolMessage(entry.value, parsed.query, input.maxTextBytes);
              if (match) {
                found.push({ kind: 'tool', position: row.position, match });
                inlineMatches += 1;
              }
            }
          }
          const hitTotalByteLimit =
            input.maxTotalBytes !== undefined && readableBytes >= input.maxTotalBytes;
          if (input.limit !== undefined && inlineMatches >= input.limit) {
            return {
              found,
              next: row.position,
              readableRows,
              readableBytes,
              ...(hitTotalByteLimit ? { hitTotalByteLimit: true } : {}),
            };
          }
          if (hitTotalByteLimit) {
            return {
              found,
              next: row.position,
              readableRows,
              readableBytes,
              hitTotalByteLimit: true,
            };
          }
          if (readableRows >= rowCap) {
            return { found, next: row.position, readableRows, readableBytes };
          }
        }
        if (rows.length < batchLimit) {
          return { found, next: null, readableRows, readableBytes };
        }
      }
      return { found, next: cursor, readableRows, readableBytes };
    },
  },
  threads: {
    kind: 'read',
    op: 'history.thread.search',
    families: ['workspace'],
    bindSubject: (request: ThreadSearch) => historyDbKey(request.owner),
    authorize: authorizeHistoryCaller,
    validateInput: (payload: unknown): ThreadSearch => {
      const {
        query,
        limit = DEFAULT_THREAD_SEARCH_LIMIT,
        afterRowid = 0,
      } = (payload ?? {}) as Partial<ThreadSearch>;
      const parsed = typeof query === 'string' ? parseSearchQuery(query) : null;
      if (
        !parsed ||
        !parsed.ok ||
        parsed.query.terms.length === 0 ||
        !(Number.isSafeInteger(limit) && limit > 0) ||
        !(Number.isSafeInteger(afterRowid) && afterRowid >= 0)
      )
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'thread-search',
          stage: 'validate',
        });
      return { ...parseHistoryRequest(payload), query: query!, limit, afterRowid };
    },
    validateOutput: (value: unknown) => value as ThreadSearchResult,
    handler: ({ tx }: StorageReadContext, input: ThreadSearch): ThreadSearchResult => {
      const parsed = parseSearchQuery(input.query);
      if (!parsed.ok || parsed.query.terms.length === 0) {
        return { items: [], truncated: false, nextRowid: null };
      }
      const rows = listThreadRowsAfterRowid(
        tx,
        input.owner,
        input.afterRowid ?? 0,
        THREAD_SEARCH_PAGE_ROWS
      );
      const matched: MatchedThreadSummary[] = [];
      for (const { thread, rowid } of rows) {
        if (!mayReadThreadRecord(thread, input.caller)) continue;
        if (!containsQueryInFields([thread.name, thread.preview], parsed.query)) continue;
        matched.push({
          id: thread.id,
          title: thread.name || thread.id,
          updatedAt: thread.updatedAt,
          rowid,
        });
      }
      matched.sort(
        (left, right) =>
          compareCodeUnits(right.updatedAt, left.updatedAt) || right.rowid - left.rowid
      );
      const nextRowid = rows.length < THREAD_SEARCH_PAGE_ROWS ? null : (rows.at(-1)?.rowid ?? null);
      return {
        items: matched.slice(0, input.limit),
        truncated: matched.length > input.limit,
        nextRowid,
      };
    },
  },
});
