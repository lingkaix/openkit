import { useEffect, useState } from 'react';
import { accountStorageSlot, defineAccountState } from '../screens/account/generation';

/** Local browser preference key for optional completion notifications (#644). */
export const NOTIFY_ON_COMPLETION_KEY = accountStorageSlot('openkit-notify-completions');

const listeners = defineAccountState(() => new Set<() => void>());

/** Reads whether the person opted in to toast notifications when waited-on work finishes. */
export function readNotifyOnCompletion(): boolean {
  try {
    return window.localStorage.getItem(NOTIFY_ON_COMPLETION_KEY) === 'true';
  } catch {
    return false;
  }
}

/** Persists the client-local completion-toast preference and notifies same-tab listeners. */
export function writeNotifyOnCompletion(enabled: boolean): void {
  try {
    window.localStorage.setItem(NOTIFY_ON_COMPLETION_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage unavailability in restricted browser modes.
  }
  for (const listener of [...listeners()]) listener();
}

const preferenceWriter = defineAccountState((signal) => (next: boolean) => {
  if (!signal.aborted) writeNotifyOnCompletion(next);
});

/** Reactive client-local hook for completion toast opt-in, synced across open tabs. */
export function useNotifyOnCompletion(): readonly [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(() => readNotifyOnCompletion());

  useEffect(() => {
    const sync = () => setEnabled(readNotifyOnCompletion());
    const current = listeners();
    current.add(sync);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === NOTIFY_ON_COMPLETION_KEY) sync();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      current.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return [enabled, preferenceWriter()] as const;
}
