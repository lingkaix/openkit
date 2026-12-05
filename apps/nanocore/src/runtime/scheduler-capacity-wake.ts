import { resolve } from 'node:path';

const listenersByRoot = new Map<string, Set<() => void>>();

/** Registers a process-local hint for the dispatch retry service, not a capacity grant. */
export function subscribeSchedulerCapacityWake(dataRoot: string, wake: () => void): () => void {
  const key = resolve(dataRoot);
  const listeners = listenersByRoot.get(key) ?? new Set();
  listenersByRoot.set(key, listeners);
  listeners.add(wake);
  return () => {
    listeners.delete(wake);
    if (listeners.size === 0) listenersByRoot.delete(key);
  };
}

/** Publishes only after an owner acknowledges release; the retry timer covers a lost hint. */
export function notifySchedulerCapacityRelease(dataRoot: string): void {
  for (const wake of listenersByRoot.get(resolve(dataRoot)) ?? []) wake();
}
