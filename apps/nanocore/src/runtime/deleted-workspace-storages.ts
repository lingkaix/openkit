import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { type CoreStorageClient, getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  listStoragesOfDeletedWorkspacesOffMain,
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
} from '../storage/worker-storage-binding-storage-ops.js';
import { readNanoHostRuntimeTargetOffMain } from './nanohost-runtime-target-records.js';
import type { WorkerEnvironmentRuntimeEffects } from './worker-environment-runtime-effects.js';
import type { WorkerStorageBinding } from './worker-storage-binding-records.js';

const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 5 * 60_000;
/** How long one request to the Host waits. The next attempt repeats the same request. */
const HOST_ANSWER_MS = 60_000;
/** Nobody waits for this removal, so a Host that goes away during it has long to come back. */
const REMOVAL_LIMIT_MS = 30 * 24 * 60 * 60_000;

const wakes = new WeakMap<CoreStorageClient, () => void>();

/** Tells the running Core that a Workspace was deleted. Without this the next start finds its storages. */
export function wakeDeletedWorkspaceStorageRemoval(dataRoot: string): void {
  wakes.get(getCoreStorageClient(dataRoot))?.();
}

/**
 * Removes the storages that the Workers of a deleted Workspace used on a Host.
 *
 * The recorded deletion of the Workspace decides, so this also takes what an earlier process, or a
 * Core without this step, left there. A storage waits as it is until its Host is ready: only then
 * its removal is recorded and asked for, because a recorded removal has a time limit.
 */
export function createDeletedWorkspaceStorageRemoval({
  dataRoot,
  purgeStorage,
  waitForHost,
  settle,
  shutdown,
}: {
  readonly dataRoot: string;
  readonly purgeStorage: WorkerEnvironmentRuntimeEffects['purgeStorage'];
  readonly waitForHost: (signal: AbortSignal) => Promise<void>;
  /** Records the end of a removal that the Host proved. */
  readonly settle: (storageRef: string) => Promise<void>;
  readonly shutdown: AbortSignal;
}): { start(): void; stop(): Promise<void> } {
  const client = getCoreStorageClient(dataRoot);
  const reported = new Set<string>();
  /** Aborts when somebody asks for the next attempt. */
  let round = new AbortController();
  let running: Promise<void> | null = null;

  /** Returns the pin of the Host that holds this storage, if that Host can remove it now. */
  const readyHostOf = async (binding: WorkerStorageBinding) => {
    const host = await readNanoHostRuntimeTargetOffMain(dataRoot, binding.runtimeTargetId, {
      signal: shutdown,
    });
    if (
      !host?.ready ||
      host.fenced ||
      !host.predecessorFenced ||
      !host.physicalEpoch ||
      !binding.hostStoreId ||
      host.receiptStoreId !== binding.hostStoreId ||
      host.deploymentId !== binding.deploymentId
    )
      return null;
    const { targetId, identityId, deploymentId, connectionGeneration, physicalEpoch } = host;
    const { hostStoreId } = binding;
    return {
      targetId,
      identityId,
      deploymentId,
      connectionGeneration,
      physicalEpoch,
      hostStoreId,
    };
  };

  /** Records the end if Core has the answer of the Host, and tells whether the storage is gone. */
  const isRemoved = async (storageRef: string): Promise<boolean> => {
    await settle(storageRef);
    return (await readWorkerStorageBindingOffMain(dataRoot, storageRef))?.state === 'purged';
  };

  const remove = async (binding: WorkerStorageBinding): Promise<boolean> => {
    // A stop still has to prove its end first, and that proof makes the storage idle.
    if (binding.state !== 'idle' && binding.state !== 'purge-pending') return false;
    const volumeTarget = await readyHostOf(binding);
    if (binding.hostStoreId && !volumeTarget) return false;
    const { storageRef } = binding;
    // The Host may have answered while nobody waited, or before Core ended. It is not asked twice.
    if (binding.state === 'purge-pending' && (await isRemoved(storageRef))) return true;
    const pending =
      binding.state === 'purge-pending'
        ? binding
        : await mutateWorkerStorageBindingOffMain(dataRoot, {
            kind: 'purge-pending',
            storageRef,
            expectedRevision: binding.revision,
            deleteDeadlineAt: new Date(Date.now() + REMOVAL_LIMIT_MS).toISOString(),
          });
    // A storage that no Host ever had ends at once.
    if (pending.state === 'purged') return true;
    if (!volumeTarget || !pending.deleteRequestId) return false;
    await purgeStorage({
      authorize: () => !shutdown.aborted,
      binding: pending,
      commandRequestId: pending.deleteRequestId,
      volumeTarget,
      deadline: Date.now() + HOST_ANSWER_MS,
      signal: shutdown,
    });
    return isRemoved(storageRef);
  };

  /** Returns whether a later attempt has something to do. */
  const removeAll = async (): Promise<boolean> => {
    let isLeft = false;
    for (const binding of await listStoragesOfDeletedWorkspacesOffMain(dataRoot)) {
      if (shutdown.aborted) return false;
      // Its removal ended without a proof. That end is final, and the storage is never used again.
      if (binding.state === 'unknown') continue;
      try {
        if (!(await remove(binding))) isLeft = true;
      } catch (error) {
        isLeft = true;
        if (shutdown.aborted || reported.has(binding.storageRef)) continue;
        reported.add(binding.storageRef);
        logRedactedErrorCause('deleted_workspace_storage_not_removed', error, {
          workspaceId: binding.workspaceId,
          storageRef: binding.storageRef,
        });
      }
    }
    return isLeft;
  };

  const run = async () => {
    let pauseMs = FIRST_PAUSE_MS;
    while (!shutdown.aborted) {
      round = new AbortController();
      const woken = round.signal;
      const signal = AbortSignal.any([shutdown, woken]);
      const isLeft = await removeAll().catch((error) => {
        if (!shutdown.aborted)
          logRedactedErrorCause('deleted_workspace_storages_not_read', error, {});
        return true;
      });
      try {
        if (isLeft) {
          await pause(pauseMs, undefined, { signal, ref: false });
          await waitForHost(signal);
        } else if (!signal.aborted) {
          await once(signal, 'abort');
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
      pauseMs = woken.aborted ? FIRST_PAUSE_MS : Math.min(pauseMs * 2, LONGEST_PAUSE_MS);
    }
  };

  return {
    start: () => {
      if (running || shutdown.aborted) return;
      wakes.set(client, () => round.abort());
      running = run();
    },
    stop: async () => {
      wakes.delete(client);
      await running;
    },
  };
}
