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
      readonly connectionId?: string | null | undefined;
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

/** Default bounded wait for Vault ending listeners before returning the stored outcome. */
export const DEFAULT_VAULT_ENDING_WAIT_MS = 2_000;

/** Outcome of awaiting registered Vault ending listeners within the bounded wait window. */
export interface VaultEndingDispatchResult {
  readonly allConfirmed: boolean;
  readonly failedOrTimedOut: boolean;
}

const endingListeners = new Map<string, Set<VaultEndingListener>>();
const endingWaitOverrides = new Map<string, number>();

/** Overrides the bounded ending listener wait for tests targeting one `dataRoot`. */
export function setVaultEndingWaitMs(dataRoot: string, waitMs: number | null): void {
  if (waitMs === null) {
    endingWaitOverrides.delete(dataRoot);
  } else {
    endingWaitOverrides.set(dataRoot, waitMs);
  }
}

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
 * up to a bounded wait before returning to the ending caller. Listener errors or timeouts are
 * logged, never mask the stored outcome, and report `failedOrTimedOut: true` so callers mark
 * affected program holders as not proved stopped.
 */
export async function notifyVaultEnding(
  dataRoot: string,
  notice: VaultEndingNotice,
  options?: { readonly waitMs?: number | undefined }
): Promise<VaultEndingDispatchResult> {
  const listeners = endingListeners.get(dataRoot);
  if (!listeners || listeners.size === 0) {
    return { allConfirmed: true, failedOrTimedOut: false };
  }
  const tasks: Promise<unknown>[] = [];
  let failedOrTimedOut = false;
  for (const listener of [...listeners]) {
    try {
      const pending = listener(notice);
      if (pending) tasks.push(Promise.resolve(pending));
    } catch (error) {
      failedOrTimedOut = true;
      logRedactedErrorCause('vault.ending_listener_failed', error, { kind: notice.kind });
    }
  }
  if (tasks.length === 0) {
    return { allConfirmed: !failedOrTimedOut, failedOrTimedOut };
  }
  const waitMs =
    options?.waitMs ?? endingWaitOverrides.get(dataRoot) ?? DEFAULT_VAULT_ENDING_WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutMarker = Symbol('vault-ending-timeout');
  try {
    const settled = await Promise.race([
      Promise.allSettled(tasks),
      new Promise<typeof timeoutMarker>((resolve) => {
        timer = setTimeout(() => resolve(timeoutMarker), waitMs);
        timer.unref?.();
      }),
    ]);
    if (settled === timeoutMarker) {
      failedOrTimedOut = true;
      logRedactedErrorCause(
        'vault.ending_listener_timeout',
        new Error(`Vault ending listener did not finish within ${waitMs} ms.`),
        { kind: notice.kind }
      );
      return { allConfirmed: false, failedOrTimedOut: true };
    }
    for (const item of settled) {
      if (item.status === 'rejected') {
        failedOrTimedOut = true;
        logRedactedErrorCause('vault.ending_listener_failed', item.reason, { kind: notice.kind });
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return { allConfirmed: !failedOrTimedOut, failedOrTimedOut };
}
