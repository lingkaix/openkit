import { allocateEntityId } from '@openkit/protocol';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import { gateDeliveryOperations } from './gate-delivery-operations.js';
import { historyTarget, workspaceHistory } from './work-history.js';

type ThreadListener = (workspaceId: string, threadId: string) => void;
const settledListeners = new Map<string, ThreadListener>();

/**
 * Calls `listener` each time that a Thread may have become idle and its outcomes are shown. A process
 * has one listener for each data root. Returns the function that removes it.
 */
export function onThreadSettled(dataRoot: string, listener: ThreadListener): () => void {
  if (settledListeners.has(dataRoot)) throw new Error('A second owner listens to settled Threads.');
  settledListeners.set(dataRoot, listener);
  return () => settledListeners.delete(dataRoot);
}

/**
 * Shows what became of the requests of an idle Thread that no agent receives.
 *
 * Call it when an outcome becomes ready, and when a Turn of the Thread ends. Nothing polls for it. A
 * failure is reported and does not change what was decided: the next call shows it, at the latest
 * after a restart.
 */
export async function deliverOutcomes(
  dataRoot: string,
  workspaceId: string,
  threadId: string
): Promise<void> {
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const { owner, caller } = history;
  try {
    const target = (await historyTarget(history, 'write')) as StorageDbTarget<'workspace'>;
    const contentRoot = contentMount(dataRoot, owner).root;
    for (let more = true; more; ) {
      const turnId = allocateEntityId('tu');
      const input = { owner, caller, contentRoot, threadId, turnId };
      const client = getCoreStorageClient(dataRoot);
      more = (await client.write(target, gateDeliveryOperations.ops.deliver, input)).value;
    }
  } catch (error) {
    console.warn('The outcome of a request is not in its Thread yet.', error);
  }
  settledListeners.get(dataRoot)?.(workspaceId, threadId);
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
