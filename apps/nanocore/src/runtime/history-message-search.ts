import type { Item } from '@openkit/protocol';
import { containsQuery } from '../search-text.js';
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
import { type HistoryEntry, readItemEntry, readThreadRow } from './history-records.js';

interface MessageSearch extends HistoryRequest {
  readonly query: string;
  readonly after: number;
  /** Stops after this many found messages, so that a page stays small. */
  readonly limit?: number | undefined;
}

export interface MessagePage {
  /** Messages that match, and those in files, which the caller has to read to know. */
  readonly found: readonly HistoryEntry<Item>[];
  readonly next: number | null;
}

/** Most rows and stored bytes that one read looks at, so that writers never wait long. */
const PAGE = { rows: 512, bytes: 1024 * 1024 } as const;

export const historySearchOperations = defineOwnerStorageOperations('History', {
  messages: {
    kind: 'read',
    op: 'history.message.search',
    families: ['workspace'],
    bindSubject: (request: MessageSearch) => historyDbKey(request.owner),
    authorize: authorizeHistoryCaller,
    validateInput: (payload: unknown): MessageSearch => {
      const { query, after, limit } = (payload ?? {}) as Partial<MessageSearch>;
      if (
        typeof query !== 'string' ||
        query === '' ||
        !Number.isSafeInteger(after) ||
        (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0))
      )
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'message-search',
          stage: 'validate',
        });
      return {
        ...parseHistoryRequest(payload),
        query,
        after: after!,
        ...(limit === undefined ? {} : { limit }),
      };
    },
    validateOutput: (value: unknown) => value as MessagePage,
    handler: ({ tx }: StorageReadContext, input: MessageSearch): MessagePage => {
      const rows = tx.all<{
        readonly position: number;
        readonly id: string;
        readonly threadId: string;
        readonly bytes: number;
      }>(
        `SELECT e.rowid AS position, e.id AS id, t.thread_id AS threadId,
                octet_length(e.content_json) AS bytes
         FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
         WHERE e.kind = 'item' AND e.is_current = 1 AND e.rowid > ?
           AND json_extract(e.identity_json, '$.type') IN ('user-message', 'assistant-message', 'context-summary')
         ORDER BY e.rowid LIMIT ?`,
        input.after,
        PAGE.rows
      );
      const visible = new Map<string, boolean>();
      const mayRead = (threadId: string): boolean => {
        const known = visible.get(threadId);
        if (known !== undefined) return known;
        const thread = readThreadRow(tx, input.owner, threadId)?.thread;
        const answer = thread !== undefined && mayReadThreadRecord(thread, input.caller);
        visible.set(threadId, answer);
        return answer;
      };
      const found: HistoryEntry<Item>[] = [];
      let bytes = 0;
      let last = 0;
      for (const row of rows) {
        if (bytes > PAGE.bytes) return { found, next: last };
        last = row.position;
        if (!mayRead(row.threadId)) continue;
        bytes += row.bytes;
        const entry = readItemEntry(tx, input.owner, row.id)?.entry;
        if (entry && ('file' in entry || isMatchingMessage(entry.value, input.query)))
          found.push(entry);
        if (input.limit !== undefined && found.length >= input.limit)
          return { found, next: row.position };
      }
      return { found, next: rows.length === PAGE.rows ? last : null };
    },
  },
});

export function isMatchingMessage(
  item: Item,
  query: string
): item is Extract<Item, { text: string }> {
  return 'text' in item && containsQuery(item.text, query);
}
