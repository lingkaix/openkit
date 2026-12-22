import type { Item } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { assertScopeAdmitted } from '../bootstrap/readiness.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { type CoreSchedulerQueueEntry, schedulerAdmissionInputHash } from '../scheduler-records.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { borrowAdmittedWorkspaceReadDb, type CoreDb, type WorkspaceDb } from '../storage/db.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  findWorkspaceWorkInputRefInTx,
  readWorkspaceWorkInputInTx,
  type WorkInputRef,
} from '../storage/workspace-work-inputs-storage-ops.js';
import { readFrozenSchedulerInputInTx } from './scheduler-dispatch-frozen-input.js';
import { getItem, workspaceHistory } from './work-history.js';

/** The trigger for an outcome-only Worker Turn in the retained delivery protocol. */
export const PENDING_WORKER_TRIGGER_INPUT = 'Receive pending request outcomes.';

type WorkspaceQueueInputScope = {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
};

/** Adapts an admitted read-only Workspace handle into a read-only `StorageReadTx` facade. */
function asReadTx(db: WorkspaceDb): StorageReadTx {
  const conn = db.sqlite;
  return {
    get: <TRow = unknown>(sql: string, ...params: readonly unknown[]) =>
      conn.prepare(sql).get(...params) as TRow | undefined,
    all: <TRow = unknown>(sql: string, ...params: readonly unknown[]) =>
      conn.prepare(sql).all(...params) as TRow[],
  };
}

/** Reuses the caller's admitted reader only for this synchronous observation. */
function withSchedulerInputReader<Value>(
  dataRoot: string,
  workspaceId: string,
  borrowed: WorkspaceDb | undefined,
  read: (tx: StorageReadTx) => Value
): Value {
  if (borrowed) {
    assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
    const conn = borrowed.sqlite;
    if (
      borrowed.dataRoot !== dataRoot ||
      borrowed.workspaceId !== workspaceId ||
      !conn.open ||
      !conn.readonly
    )
      throw new Error('Scheduler input requires its admitted Workspace reader.');
    return read(asReadTx(borrowed));
  }
  return read(asReadTx(borrowAdmittedWorkspaceReadDb(dataRoot, workspaceId)));
}

/** Resolves a carried batch by its original Turn and holds if its retained delivery link needs recovery. */
export function readFrozenSchedulerInputForTurn(
  dataRoot: string,
  scope: WorkspaceQueueInputScope,
  borrowed?: WorkspaceDb
) {
  return withSchedulerInputReader(dataRoot, scope.workspaceId, borrowed, (tx) => {
    const manifestRef = findWorkspaceWorkInputRefInTx(tx, scope, {
      inputId: scope.turnId,
      originalInvocationId: scope.turnId,
    });
    if (manifestRef) return readFrozenSchedulerInputInTx(tx, scope, manifestRef);
    const pending = tx.get(
      'SELECT 1 FROM pending_requests WHERE workspace_id = ? AND thread_id = ? AND delivery_turn_id = ? LIMIT 1',
      scope.workspaceId,
      scope.threadId,
      scope.turnId
    );
    return pending ? null : [];
  });
}

/** Resolves the original start text and verifies every batch member before use. */
export function readScheduledAdmissionText(
  coreDb: CoreDb,
  entry: CoreSchedulerQueueEntry,
  borrowed?: WorkspaceDb
): string | null {
  try {
    if (schedulerAdmissionInputHash(entry) !== entry.inputHash) return null;
    return withSchedulerInputReader(coreDb.dataRoot, entry.workspaceId, borrowed, (tx) => {
      if (entry.inputRef.inputId === entry.turnId)
        return readFrozenSchedulerInputInTx(tx, entry, entry.inputRef)
          ? PENDING_WORKER_TRIGGER_INPUT
          : null;
      if (readFrozenSchedulerInputForTurn(coreDb.dataRoot, entry, borrowed) === null) return null;
      const staged = readWorkspaceWorkInputInTx(tx, entry, entry.inputRef);
      return staged?.originalInvocationId === (entry.requestId ?? entry.queueEntryId)
        ? staged.text
        : null;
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
