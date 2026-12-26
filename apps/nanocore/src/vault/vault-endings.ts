import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';

/** Owner scope target carried on Vault ending notifications. */
export interface VaultEndingOwnerTarget {
  readonly ownerScope: 'server' | 'workspace' | 'user';
  readonly workspaceId?: string | null | undefined;
  readonly userId?: string | null | undefined;
}

/**
 * Notification emitted on every Vault ending or unknown ending outcome.
 * Listeners MUST register final stop on active program sessions synchronously before awaiting async work,
 * and `notifyVaultEnding` awaits every listener before returning to the ending caller (`A-VLT-10`).
 */
export type VaultEndingNotice =
  | {
      readonly kind: 'reference-ended' | 'reference-replaced' | 'reference-narrowed';
      readonly owner: VaultEndingOwnerTarget;
      readonly referenceId: string;
      readonly outcome: 'stored' | 'unknown';
    }
  | {
      readonly kind: 'grant-ended';
      readonly owner: VaultEndingOwnerTarget;
      readonly grantId: string;
      readonly referenceId?: string | undefined;
      readonly connectionId?: string | null | undefined;
      readonly outcome: 'stored' | 'unknown';
    }
  | {
      readonly kind: 'connection-removed';
      readonly owner: VaultEndingOwnerTarget;
      readonly connectionId: string;
      readonly outcome: 'stored' | 'unknown';
    }
  | {
      readonly kind: 'vault-locked';
    }
  | {
      readonly kind: 'owner-disabled';
      readonly userId: string;
      readonly outcome: 'stored' | 'unknown';
    }
  | {
      readonly kind: 'workspace-closed';
      readonly workspaceId: string;
      readonly reason: 'archived' | 'restored' | 'deleted';
      readonly outcome: 'stored' | 'unknown';
    };

export type VaultEndingListener = (notice: VaultEndingNotice) => void | Promise<void>;

const endingListeners = new Map<string, Set<VaultEndingListener>>();

/** Subscribes to Vault ending notices for one `dataRoot`. Returns an unsubscribe handle. */
export function registerVaultEndingListener(
  dataRoot: string,
  listener: VaultEndingListener
): () => void {
  let listeners = endingListeners.get(dataRoot);
  if (!listeners) {
    listeners = new Set();
    endingListeners.set(dataRoot, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) endingListeners.delete(dataRoot);
  };
}

/**
 * Invokes every registered Vault ending listener synchronously and awaits all resulting promises
 * before returning to the ending caller. Listener errors are logged and never mask the storage outcome.
 */
export async function notifyVaultEnding(
  dataRoot: string,
  notice: VaultEndingNotice
): Promise<void> {
  const listeners = endingListeners.get(dataRoot);
  if (!listeners || listeners.size === 0) return;
  const tasks: Promise<unknown>[] = [];
  for (const listener of [...listeners]) {
    try {
      const pending = listener(notice);
      if (pending) tasks.push(Promise.resolve(pending));
    } catch (error) {
      logRedactedErrorCause('vault.ending_listener_failed', error, { kind: notice.kind });
    }
  }
  if (tasks.length === 0) return;
  const settled = await Promise.allSettled(tasks);
  for (const item of settled) {
    if (item.status === 'rejected') {
      logRedactedErrorCause('vault.ending_listener_failed', item.reason, { kind: notice.kind });
    }
  }
}
