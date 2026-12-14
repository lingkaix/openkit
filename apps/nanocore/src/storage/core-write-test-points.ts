/**
 * Test-only Core write observation and pause points (W1-U3 NEEDS-POINT).
 * Only test files may import this module; production behavior is identical with no observer attached.
 */
import {
  type CoreWriteEntryObservation,
  subscribeCoreWriteEntryObserver,
} from './core-write-test-seams.js';

export type { CoreWriteEntryObservation };

/**
 * Observes immutable plain-data Core write entry events (`enqueue`, `post`) and W8 `readback` events.
 * Emits zero wire objects; returns a disposer.
 */
export function observeCoreWriteEntry(
  listener: (event: CoreWriteEntryObservation) => void
): () => void {
  return subscribeCoreWriteEntryObserver(listener);
}
