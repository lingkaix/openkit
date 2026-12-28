import type { Item, Thread } from '@openkit/protocol';
import { mayReadPresentation } from '../generative-ui/presentations.js';
import type { ContentOwner } from '../storage/content-body.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import {
  isOpenToEveryMember,
  mayPassOn,
  mayReadThreadRecord,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { mayReadArtifact } from './artifact-storage-operations.js';
import { artifactOriginThread } from './artifact-version-records.js';
import type { HistoryReader } from './history-events.js';
import { readItemDigest, readThreadRow, readTurnRow } from './history-records.js';
import { isThreadItemSourceType } from './thread-item-body.js';

function walkWorkspaceThreads(
  tx: StorageReadTx,
  owner: Extract<ContentOwner, { readonly kind: 'workspace' }>,
  startThreadId: string,
  allow: (thread: Thread) => boolean,
  stopAt?: string
): boolean {
  let cursor: string | null = startThreadId;
  const visited = new Set<string>();
  while (cursor !== null) {
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const thread: Thread | undefined = readThreadRow(tx, owner, cursor)?.thread;
    if (!thread || thread.visibility !== 'workspace' || !allow(thread)) return false;
    if (cursor === stopAt) return true;
    cursor = thread.parentThreadId ?? null;
  }
  return true;
}

/**
 * Uniform full-facts availability of `targetThreadId` for Goal history Items on `itemThreadId`
 * (`A-POL-53`, `A-WRK-37`): open Goals require whole-Workspace visibility for every member; existing RC8
 * restricted Goals require `mayPassOn` to the Goal Thread's readers.
 */
function isGoalReferenceThreadAvailable(
  tx: StorageReadTx,
  owner: Extract<ContentOwner, { readonly kind: 'workspace' }>,
  itemThreadId: string,
  targetThreadId: string,
  caller: StorageCaller
): boolean {
  if (walkWorkspaceThreads(tx, owner, itemThreadId, (t) => isOpenToEveryMember(t, caller))) {
    return walkWorkspaceThreads(tx, owner, targetThreadId, (t) => isOpenToEveryMember(t, caller));
  }
  const itemThread = readThreadRow(tx, owner, itemThreadId)?.thread;
  if (!itemThread) return false;
  return walkWorkspaceThreads(
    tx,
    owner,
    targetThreadId,
    (t) => mayPassOn(t, itemThread, caller) && mayReadThreadRecord(t, caller),
    itemThreadId
  );
}

/**
 * Uniformly hides Goal Task handoff Items and Goal review Status Items whose cited Task Thread,
 * delivery Thread, or reviewed Artifact was later narrowed below the Goal's audience (`A-WRK-37`),
 * so `thread.items`, `thread.timeline`, `turn.read`, and `thread.item-body` agree with `goal.read`.
 */
export function mayReadGoalHistoryItem(
  tx: StorageReadTx,
  owner: ContentOwner,
  caller: StorageCaller,
  item: Item
): boolean {
  if (caller.kind === 'core') return true;
  if (item.type === 'agent-handoff' && item.goalHandoff) {
    if (owner.kind !== 'workspace') return false;
    const turn = readTurnRow(tx, owner, item.goalHandoff.turnId)?.turn;
    return (
      !!turn && isGoalReferenceThreadAvailable(tx, owner, item.threadId, turn.threadId, caller)
    );
  }
  if (item.type === 'status' && item.goalEntry?.kind === 'review') {
    if (owner.kind !== 'workspace') return false;
    const { deliveryItemId, artifactRefs } = item.goalEntry;
    if (deliveryItemId) {
      const delivery = readItemDigest(tx, deliveryItemId);
      if (
        !delivery ||
        !isGoalReferenceThreadAvailable(tx, owner, item.threadId, delivery.threadId, caller)
      ) {
        return false;
      }
    }
    for (const ref of artifactRefs ?? []) {
      const version = tx.get<{ readonly thread_id: string | null }>(
        `SELECT thread_id FROM artifact_version_heads
         WHERE artifact_id = ? AND accepted_version_id = ?`,
        ref.artifactId,
        ref.artifactVersion
      );
      const origin = artifactOriginThread(tx, ref.artifactId);
      if (!version || origin === undefined) return false;
      if (
        version.thread_id !== null &&
        !isGoalReferenceThreadAvailable(tx, owner, item.threadId, version.thread_id, caller)
      ) {
        return false;
      }
      if (
        typeof origin === 'string' &&
        !isGoalReferenceThreadAvailable(tx, owner, item.threadId, origin, caller)
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Tells whether the caller may see an Item of a Thread that they can read already.
 *
 * An Item that names another record has the audience of that record, which can be narrower than the
 * Thread's. A kind of reference whose owner cannot answer yet stays hidden.
 */
export function mayReadThreadItem(reader: HistoryReader, caller: StorageCaller, item: Item) {
  if (!mayReadGoalHistoryItem(reader.tx, reader.owner, caller, item)) return false;
  if (!isThreadItemSourceType(item.type)) return true;
  if (reader.owner.kind !== 'workspace') return false;
  if (item.type === 'artifact-reference') {
    const { workspaceId } = reader.owner;
    return mayReadArtifact(reader.tx, { workspaceId, caller }, item.artifactId);
  }
  return item.type === 'generative-ui-reference' && mayReadPresentation(reader, caller, item);
}
