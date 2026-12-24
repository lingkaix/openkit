import { useCallback, useEffect, useState } from 'react';

/** Local browser preference key for optional completion notifications (#644). */
export const NOTIFY_ON_COMPLETION_KEY = 'openkit-notify-completions';

const listeners = new Set<() => void>();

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
  for (const listener of [...listeners]) listener();
}

/** Reactive client-local hook for completion toast opt-in, synced across open tabs. */
export function useNotifyOnCompletion(): readonly [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(() => readNotifyOnCompletion());

  useEffect(() => {
    const sync = () => setEnabled(readNotifyOnCompletion());
    listeners.add(sync);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === NOTIFY_ON_COMPLETION_KEY) sync();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const update = useCallback((next: boolean) => {
    writeNotifyOnCompletion(next);
  }, []);

  return [enabled, update] as const;
}
