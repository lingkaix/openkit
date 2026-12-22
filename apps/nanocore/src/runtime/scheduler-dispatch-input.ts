import type { Item } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { type CoreSchedulerQueueEntry, schedulerAdmissionInputHash } from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  type FrozenSchedulerInputMember,
  PENDING_WORKER_TRIGGER_INPUT,
  readFrozenSchedulerInputForTurnOffMain,
  readScheduledAdmissionTextOffMain,
  type WorkInputRef,
} from '../storage/workspace-work-inputs-storage-ops.js';
import { getItem, workspaceHistory } from './work-history.js';

export { PENDING_WORKER_TRIGGER_INPUT };

type WorkspaceQueueInputScope = {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
};

/** Resolves a carried batch by its original Turn off-Main and holds if its retained delivery link needs recovery. */
export async function readFrozenSchedulerInputForTurn(
  dataRoot: string,
  scope: WorkspaceQueueInputScope
): Promise<readonly FrozenSchedulerInputMember[] | null> {
  return readFrozenSchedulerInputForTurnOffMain(dataRoot, scope);
}

/** Resolves the original start text off-Main through the storage worker and verifies every batch member before use. */
export async function readScheduledAdmissionText(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  entry: CoreSchedulerQueueEntry
): Promise<string | null> {
  try {
    if (schedulerAdmissionInputHash(entry) !== entry.inputHash) return null;
    return await readScheduledAdmissionTextOffMain(coreDb.dataRoot, {
      workspaceId: entry.workspaceId,
      threadId: entry.threadId,
      turnId: entry.turnId,
      queueEntryId: entry.queueEntryId,
      requestId: entry.requestId ?? null,
      inputRef: entry.inputRef,
    });
  } catch {
    return null;
  }
}

/** Structural thread-item reader accepted by transitional sync callers. */
export interface ThreadItemSyncReader {
  getThreadItem(workspaceId: string, threadId: string, itemId: string): Item;
}

/** Reads exact input off-Main from History. Storage faults propagate to the dispatch hold. */
export async function readWorkspaceInputItemOffMain(
  dataRoot: string,
  scope: WorkspaceQueueInputScope,
  ref: WorkInputRef
): Promise<Extract<Item, { readonly type: 'user-message' }> | null> {
  if (ref.owner.kind !== 'workspace' || ref.owner.workspaceId !== scope.workspaceId) return null;
  try {
    const item = await getItem(
      workspaceHistory(dataRoot, scope.workspaceId, CORE_CALLER),
      ref.inputId
    );
    if (
      item.id !== ref.inputId ||
      item.threadId !== scope.threadId ||
      item.turnId !== scope.turnId ||
      item.type !== 'user-message' ||
      item.status !== 'completed' ||
      sha256Hex(item.text) !== ref.digest
    ) {
      return null;
    }
    return item;
  } catch (error) {
    if (error instanceof StoreRecordNotFoundError) return null;
    throw error;
  }
}

/** Reads exact input from a structural Item reader. Storage faults propagate to the dispatch hold. */
export function readWorkspaceInputItem(
  store: ThreadItemSyncReader,
  scope: WorkspaceQueueInputScope,
  ref: WorkInputRef
): Extract<Item, { readonly type: 'user-message' }> | null {
  if (ref.owner.kind !== 'workspace' || ref.owner.workspaceId !== scope.workspaceId) return null;
  try {
    const item = store.getThreadItem(scope.workspaceId, scope.threadId, ref.inputId);
    if (
      item.id !== ref.inputId ||
      item.turnId !== scope.turnId ||
      item.type !== 'user-message' ||
      item.status !== 'completed' ||
      sha256Hex(item.text) !== ref.digest
    )
      return null;
    return item;
  } catch (error) {
    if (error instanceof StoreRecordNotFoundError) return null;
    throw error;
  }
}
