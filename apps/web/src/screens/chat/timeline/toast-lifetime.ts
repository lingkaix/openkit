import { defineAccountState } from '../../account/generation';

/** Pauses a failure toast's 8s close while the pointer or focus is inside it. */

interface Lifetime {
  remaining: number;
  started: number;
  paused: boolean;
  handle: ReturnType<typeof setTimeout> | null;
  close: (key: string) => void;
}

const timers = defineAccountState((signal) => {
  const entries = new Map<string, Lifetime>();
  signal.addEventListener('abort', () => {
    for (const item of entries.values()) clearHandle(item);
  });
  return entries;
});

function clearHandle(lifetime: Lifetime) {
  if (lifetime.handle) clearTimeout(lifetime.handle);
  lifetime.handle = null;
}

/** Starts the close timer. A second call for the same key replaces the first. */
export function armToastLifetime(
  key: string,
  lifetimeMs: number,
  close: (key: string) => void
): void {
  const previous = timers().get(key);
  if (previous) clearHandle(previous);
  const lifetime: Lifetime = {
    remaining: lifetimeMs,
    started: Date.now(),
    paused: false,
    handle: null,
    close,
  };
  lifetime.handle = setTimeout(() => {
    timers().delete(key);
    close(key);
  }, lifetimeMs);
  timers().set(key, lifetime);
}

/** Hover or focus holds the remaining time. Leaving resumes it. */
export function pauseToastLifetime(key: string, paused: boolean): void {
  const lifetime = timers().get(key);
  if (!lifetime || lifetime.paused === paused) return;
  if (paused) {
    lifetime.remaining -= Date.now() - lifetime.started;
    lifetime.paused = true;
    clearHandle(lifetime);
    return;
  }
  lifetime.paused = false;
  lifetime.started = Date.now();
  const wait = Math.max(0, lifetime.remaining);
  lifetime.handle = setTimeout(() => {
    timers().delete(key);
    lifetime.close(key);
  }, wait);
}

/** Drops a timer when the toast is already gone. */
export function clearToastLifetime(key: string): void {
  const lifetime = timers().get(key);
  if (!lifetime) return;
  clearHandle(lifetime);
  timers().delete(key);
}

/** Test hook. Production reset goes through clearToastLifetime per key. */
export function clearAllToastLifetimes(): void {
  for (const key of [...timers().keys()]) clearToastLifetime(key);
}
