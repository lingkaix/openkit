import { allocateEntityId } from '@openkit/protocol';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import {
  gateDeliveryOperations,
  type LostRequester,
  type WaitingWorker,
} from './gate-delivery-operations.js';
import { historyTarget, workspaceHistory } from './work-history.js';

/** What a listener learns about a Thread that may be idle now. */
export interface SettledThread {
  readonly workspaceId: string;
  readonly threadId: string;
  /** The last Turn existed only for its outcomes and never started. None may follow it at once. */
  readonly held: boolean;
}

type ThreadListener = (thread: SettledThread) => void;
const settledListeners = new Map<string, Set<ThreadListener>>();

/**
 * Calls `listener` each time that a Thread may have become idle and its outcomes are shown. Returns
 * the function that removes it.
 */
export function onThreadSettled(dataRoot: string, listener: ThreadListener): () => void {
  const listeners = settledListeners.get(dataRoot) ?? new Set();
  settledListeners.set(dataRoot, listeners.add(listener));
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) settledListeners.delete(dataRoot);
  };
}

/**
 * Shows what became of the requests of an idle Thread that no agent receives.
 *
 * Call it when an outcome becomes ready, and when a Turn of the Thread ends. Nothing polls for it. A
 * failure is reported and does not change what was decided: the next call shows it, at the latest
 * after a restart.
 *
 * @param lost A Worker that can receive nothing any more. Its outcomes are shown as well.
 */
export async function deliverOutcomes(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  lost: LostRequester | null = null
): Promise<void> {
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const { owner, caller } = history;
  let held = false;
  try {
    const target = (await historyTarget(history, 'write')) as StorageDbTarget<'workspace'>;
    const contentRoot = contentMount(dataRoot, owner).root;
    const client = getCoreStorageClient(dataRoot);
    for (let more = true; more; ) {
      const turnId = allocateEntityId('tu');
      const input = { owner, caller, contentRoot, threadId, turnId, lost };
      const { value } = await client.write(target, gateDeliveryOperations.ops.deliver, input);
      more = value.more;
      held ||= value.held;
    }
  } catch (error) {
    console.warn('The outcome of a request is not in its Thread yet.', error);
  }
  for (const listener of settledListeners.get(dataRoot) ?? [])
    listener({ workspaceId, threadId, held });
}

/** The Worker that waits for an outcome in an idle Thread, or null. */
export async function waitingWorker(
  dataRoot: string,
  workspaceId: string,
  threadId: string
): Promise<WaitingWorker | null> {
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const { owner, caller } = history;
  const target = (await historyTarget(history, 'read')) as StorageDbTarget<'workspace'>;
  const input = { owner, caller, threadId };
  return getCoreStorageClient(dataRoot).read(
    target,
    gateDeliveryOperations.ops.waitingWorker,
    input
  );
}

/** Does the same for every Thread of a Workspace, and reports a failure in the same way. */
export async function deliverWaitingOutcomes(dataRoot: string, workspaceId: string): Promise<void> {
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const { owner, caller } = history;
  let threads: readonly string[] = [];
  try {
    const target = (await historyTarget(history, 'read')) as StorageDbTarget<'workspace'>;
    const client = getCoreStorageClient(dataRoot);
    threads = await client.read(target, gateDeliveryOperations.ops.waiting, { owner, caller });
  } catch (error) {
    console.warn('The outcomes of the requests of a Workspace are not shown yet.', error);
  }
  for (const threadId of threads) await deliverOutcomes(dataRoot, workspaceId, threadId);
}

/** Shows what an earlier process decided and did not show. Run it after interrupted Turns have ended. */
export async function recoverOutcomes(dataRoot: string): Promise<void> {
  for (const { dbKey } of await activeWorkspaceTargets(dataRoot))
    await deliverWaitingOutcomes(dataRoot, dbKey.slice('workspace:'.length));
}
