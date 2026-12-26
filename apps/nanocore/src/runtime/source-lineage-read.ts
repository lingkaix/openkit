import { z } from 'zod';
import type { ContentOwner } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
} from '../storage/core-write-operation-table.js';
import {
  isOpenToEveryMember,
  mayReadThreadRecord,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { THREAD_ITEM_SOURCE_TYPES } from '../thread-item-body.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import { historyTarget, type WorkspaceHistoryScope } from './work-history.js';

/*
 * Whether text that came out of recorded work may be used for one answer.
 *
 * Two people count: the one who asks, and everybody who can read the place where the answer goes. A
 * private conversation therefore stays closed to a shared one, also when its owner is the one who
 * asks. The same holds for a conversation that a resource Policy opens to some members only. In a
 * personal Workspace the owner is every member, so their own private conversation is open there.
 */

/** The records of work that a text came from. */
export interface WorkSources {
  readonly threadIds: readonly string[];
  readonly turnIds: readonly string[];
  readonly itemIds: readonly string[];
}

interface LineageRequest extends HistoryRequest, WorkSources {
  /** The Thread that receives the answer. Null means that only the caller receives it. */
  readonly outputThreadId: string | null;
  /** Whether every member of the Workspace receives it, like a page of the notebook. */
  readonly isForEveryMember: boolean;
}

interface LineageThread {
  readonly id: string;
  readonly visibility: string | null;
  readonly privateOwnerUserId: string | null;
  readonly parentThreadId: string | null;
}

/** Thread audience attributes evaluated by `mayUseThreadForDestination`. */
export interface LineageThreadAudience {
  readonly id: string;
  readonly owner: ContentOwner;
  readonly visibility?: string | null | undefined;
  readonly privateOwnerUserId?: string | null | undefined;
  readonly parentThreadId?: string | null | undefined;
}

/**
 * Single owner of the destination-audience rule deciding whether a source Thread's records may be
 * used for an answer directed to `destination`.
 */
export function mayUseThreadForDestination(
  thread: LineageThreadAudience,
  caller: StorageCaller,
  destination: {
    readonly output?: LineageThreadAudience | null | undefined;
    readonly isForEveryMember?: boolean | undefined;
    readonly isPersonalWorkspace?: boolean | undefined;
  }
): boolean {
  if (!mayReadThreadRecord(thread, caller)) return false;
  if (destination.isForEveryMember) {
    const isOwnThread = caller.kind === 'user' && thread.privateOwnerUserId === caller.userId;
    return (
      isOpenToEveryMember(thread, caller) ||
      (destination.isPersonalWorkspace === true && isOwnThread)
    );
  }
  const output = destination.output ?? null;
  if (!output) return true;
  return (
    thread.id === output.id ||
    isOpenToEveryMember(thread, caller) ||
    // Only its owner reads a private Thread, and this caller may read the source.
    (output.visibility === 'private' &&
      (thread.visibility !== 'private' || thread.privateOwnerUserId === output.privateOwnerUserId))
  );
}

const ids = z.array(z.string().min(1).max(256)).max(100_000);
const sources = z.looseObject({
  threadIds: ids,
  turnIds: ids,
  itemIds: ids,
  outputThreadId: z.string().min(1).nullable(),
  isForEveryMember: z.boolean(),
});

export const sourceLineageOperations = defineOwnerStorageOperations('History', {
  openSources: {
    kind: 'read',
    op: 'history.sources.open',
    families: ['workspace'],
    bindSubject: (request: LineageRequest) => historyDbKey(request.owner),
    authorize: authorizeHistoryCaller,
    validateInput: (payload: unknown): LineageRequest => {
      const parsed = sources.safeParse(payload);
      if (!parsed.success)
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'History',
          check: 'sources',
          stage: 'validate',
        });
      const { threadIds, turnIds, itemIds, outputThreadId, isForEveryMember } = parsed.data;
      return {
        ...parseHistoryRequest(payload),
        threadIds,
        turnIds,
        itemIds,
        outputThreadId,
        isForEveryMember,
      };
    },
    validateOutput: (value: unknown) => value as WorkSources,
    handler: ({ tx }: StorageReadContext, request: LineageRequest): WorkSources => {
      const { owner, caller, isForEveryMember, outputThreadId } = request;
      const list = (values: Iterable<string>) => JSON.stringify([...values]);
      const turns = tx.all<{ readonly id: string; readonly threadId: string }>(
        `SELECT id, thread_id AS threadId FROM control_turns
         WHERE id IN (SELECT value FROM json_each(?))`,
        list(request.turnIds)
      );
      // An Item that points to another record is closed: that record decides who reads it.
      const items = tx.all<{ readonly id: string; readonly threadId: string }>(
        `SELECT e.id, t.thread_id AS threadId
         FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
         WHERE e.kind = 'item' AND e.is_current = 1 AND e.id IN (SELECT value FROM json_each(?))
           AND json_extract(e.identity_json, '$.type') NOT IN (SELECT value FROM json_each(?))`,
        list(request.itemIds),
        list(THREAD_ITEM_SOURCE_TYPES)
      );
      const threads = tx
        .all<LineageThread>(
          `SELECT id, json_extract(record_json, '$.visibility') AS visibility,
             json_extract(record_json, '$.privateOwnerUserId') AS privateOwnerUserId,
             json_extract(record_json, '$.parentThreadId') AS parentThreadId
           FROM control_threads WHERE id IN (SELECT value FROM json_each(?))`,
          list([
            ...request.threadIds,
            ...[...turns, ...items].map(({ threadId }) => threadId),
            ...(outputThreadId ? [outputThreadId] : []),
          ])
        )
        .map((thread) => ({ ...thread, owner }))
        .filter((thread) => mayReadThreadRecord(thread, caller));
      const output = threads.find(({ id }) => id === outputThreadId);
      if (outputThreadId && !output)
        throw new StorageOperationRefusalError('not_found', {
          owner: 'History',
          check: 'output-thread',
          stage: 'apply',
        });
      const isPersonal =
        isForEveryMember &&
        owner.kind === 'workspace' &&
        tx.get<{ readonly kind: string }>(
          `SELECT json_extract(record_json, '$.kind') AS kind FROM control_workspaces WHERE id = ?`,
          owner.workspaceId
        )?.kind === 'personal';
      const open = new Set(
        threads
          .filter((thread) =>
            mayUseThreadForDestination(thread, caller, {
              output,
              isForEveryMember,
              isPersonalWorkspace: isPersonal,
            })
          )
          .map(({ id }) => id)
      );
      const inOpenThread = ({ threadId }: { readonly threadId: string }) => open.has(threadId);
      return {
        threadIds: request.threadIds.filter((id) => open.has(id)),
        turnIds: turns.filter(inOpenThread).map(({ id }) => id),
        itemIds: items.filter(inOpenThread).map(({ id }) => id),
      };
    },
  },
});

/** Returns those of the given records that exist and that this answer may use. */
export function readOpenSources(
  scope: WorkspaceHistoryScope,
  outputThreadId: string | null,
  work: WorkSources
): Promise<WorkSources> {
  return readOpen(scope, { outputThreadId, isForEveryMember: false }, work);
}

/** Returns those of the given records that exist and that every member of the Workspace may read. */
export function readSourcesOpenToEveryMember(
  scope: WorkspaceHistoryScope,
  work: WorkSources
): Promise<WorkSources> {
  return readOpen(scope, { outputThreadId: null, isForEveryMember: true }, work);
}

async function readOpen(
  scope: WorkspaceHistoryScope,
  readers: Pick<LineageRequest, 'outputThreadId' | 'isForEveryMember'>,
  { threadIds, turnIds, itemIds }: WorkSources
): Promise<WorkSources> {
  const { owner, caller, dataRoot, signal } = scope;
  return getCoreStorageClient(dataRoot).read(
    await historyTarget(scope, 'read'),
    sourceLineageOperations.ops.openSources,
    { owner, caller, ...readers, threadIds, turnIds, itemIds },
    { signal }
  );
}
