let generation = 0;
let lifetime = new AbortController();

/** Each module declares its state once. A new visit cannot look up the old instance. */
export function defineAccountState<T>(create: (signal: AbortSignal) => T) {
  const instances = new WeakMap<AbortSignal, T>();
  return () => {
    const { signal } = lifetime;
    if (!instances.has(signal)) instances.set(signal, create(signal));
    return instances.get(signal) as T;
  };
}

const stored = new EventTarget();

/** A browser slot can survive reloads, but never a change of account. */
export function accountStorageSlot(key: string) {
  stored.addEventListener('clear', () => {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Storage can be unavailable in a restricted browser.
    }
  });
  return key;
}

/** Clear the previous account’s slots before publishing the new identity. */
export function clearAccountStorage() {
  stored.dispatchEvent(new Event('clear'));
}

/** Generation of the account that currently owns cached reads. */
export function accountGeneration(): number {
  return generation;
}

/** Release this visit's resources before its successor reads any stored state. */
export function advanceAccountGeneration(): number {
  const previous = lifetime;
  lifetime = new AbortController();
  generation += 1;
  previous.abort();
  return generation;
}
