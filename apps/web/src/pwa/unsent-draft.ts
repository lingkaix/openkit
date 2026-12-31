import { useSyncExternalStore } from 'react';

let unsent = false;
const listeners = new Set<() => void>();

/**
 * Records whether the composer holds text or files that have not been sent.
 *
 * @param next - True while a draft would be lost by an immediate reload.
 */
export function setUnsentDraft(next: boolean): void {
  if (unsent === next) return;
  unsent = next;
  for (const listener of listeners) listener();
}

/**
 * @returns Whether an unsent composer draft is present.
 */
export function readUnsentDraft(): boolean {
  return unsent || holds.size > 0;
}

/**
 * Subscribes the update prompt to the composer draft flag.
 *
 * @returns Whether an unsent draft is present.
 */
export function useUnsentDraft(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readUnsentDraft,
    () => false
  );
}

const holds = new Set<object>();
function warn(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

/** Include unresolved actions in the update prompt and native tab-close warning. */
export function setChangeWarning(owner: object, active: boolean) {
  if (active) holds.add(owner);
  else holds.delete(owner);
  if (holds.size) window.addEventListener('beforeunload', warn);
  else window.removeEventListener('beforeunload', warn);
  for (const listener of listeners) listener();
}
