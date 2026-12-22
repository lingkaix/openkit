import { mayReadArtifact } from '../artifact-storage-operations.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageReadContext,
} from '../storage/core-write-operation-table.js';
import { mayReadThreadRecord } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { THREAD_ITEM_SOURCE_TYPES } from '../thread-item-body.js';
import { decodeStoredItem, readStoredItem } from './history-events.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import { mayReadThreadItem } from './reference-audience.js';
import type { WorkspaceHistoryScope } from './work-history.js';

/** How many current records of one Workspace a caller may read. */
export interface ReadableCounts {
  readonly threads: number;
  readonly turns: number;
  readonly items: number;
  readonly artifacts: number;
}

type CountedThread = {
  readonly id: string;
  readonly visibility: string | null;
  readonly privateOwnerUserId: string | null;
  readonly parentThreadId: string | null;
};

/** The count of what one caller may read, by the same rules as the reads themselves. */
export const readableCountOperations = defineOwnerStorageOperations('History', {
  readableCounts: {
    kind: 'read',
    op: 'history.readable-counts',
    families: ['workspace'],
    validateInput: parseHistoryRequest,
    bindSubject: (request: HistoryRequest) => historyDbKey(request.owner),
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as ReadableCounts,
    handler: ({ tx, dataRoot }: StorageReadContext, { owner, caller }: HistoryRequest) => {
      if (owner.kind !== 'workspace') return { threads: 0, turns: 0, items: 0, artifacts: 0 };
      const count = (sql: string, ...params: string[]) =>
        tx.get<{ readonly count: number }>(sql, ...params)!.count;
      const threads = tx
        .all<CountedThread>(
          `SELECT id, json_extract(record_json, '$.visibility') AS visibility,
             json_extract(record_json, '$.privateOwnerUserId') AS privateOwnerUserId,
             json_extract(record_json, '$.parentThreadId') AS parentThreadId
           FROM control_threads`
        )
        .filter((thread) => mayReadThreadRecord({ ...thread, owner }, caller));
      const threadIds = JSON.stringify(threads.map(({ id }) => id));
      const sources = JSON.stringify(THREAD_ITEM_SOURCE_TYPES);
      const currentItems = `FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
        WHERE e.kind = 'item' AND e.is_current = 1
          AND t.thread_id IN (SELECT value FROM json_each(?))
          AND json_extract(e.identity_json, '$.type')`;
      const reader = {
        tx,
        owner,
        contentRoot: dataRoot ? contentMount(dataRoot, owner).root : null,
      };
      const readableReferences = tx
        .all<{ readonly id: string }>(
          `SELECT e.id ${currentItems} IN (SELECT value FROM json_each(?))`,
          threadIds,
          sources
        )
        .filter(({ id }) =>
          mayReadThreadItem(reader, caller, decodeStoredItem(reader, readStoredItem(tx, id)!))
        );
      return {
        threads: threads.length,
        turns: count(
          `SELECT count(*) AS count FROM control_turns
           WHERE thread_id IN (SELECT value FROM json_each(?))`,
          threadIds
        ),
        items:
          count(
            `SELECT count(*) AS count ${currentItems} NOT IN (SELECT value FROM json_each(?))`,
            threadIds,
            sources
          ) + readableReferences.length,
        artifacts: tx
          .all<{ readonly id: string }>(
            'SELECT DISTINCT artifact_id AS id FROM artifact_version_heads'
          )
          .filter(({ id }) => mayReadArtifact(tx, { workspaceId: owner.workspaceId, caller }, id))
          .length,
      };
    },
  },
});

/** Counts the current records of one Workspace that the caller may read. */
export async function readReadableCounts(scope: WorkspaceHistoryScope): Promise<ReadableCounts> {
  const { dataRoot, owner, caller, signal } = scope;
  return getCoreStorageClient(dataRoot).read(
    await workspaceTarget(dataRoot, owner.workspaceId, { access: 'read', signal }),
    readableCountOperations.ops.readableCounts,
    { owner, caller },
    { signal }
  );
}
