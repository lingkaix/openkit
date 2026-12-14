/**
 * Test-only Core write observation and pause points (W1-U3 NEEDS-POINT).
 * Only test files may import this module; production behavior is identical with no observer attached.
 */
import {
  type CoreWriteDecisionTransitionEvent,
  type CoreWriteDecisionTransitionState,
  type CoreWriteEntryObservation,
  subscribeCoreWriteDecisionTransitions,
  subscribeCoreWriteEntryObserver,
} from './core-write-test-seams.js';

export type {
  CoreWriteDecisionTransitionEvent,
  CoreWriteDecisionTransitionState,
  CoreWriteEntryObservation,
};

/**
 * Observes immutable plain-data Core write entry events (`enqueue`, `post`) and W8 `readback` events.
 * Emits zero wire objects; returns a disposer.
 */
export function observeCoreWriteEntry(
  listener: (event: CoreWriteEntryObservation) => void
): () => void {
  return subscribeCoreWriteEntryObserver(listener);
}

/**
 * Observes ordered decision-cell state transitions per attempt (`OPEN`, `DECIDING`, `REVOKED`,
 * `COMMITTED`, `NOT_COMMITTED`) as read-only plain data (S2 NEEDS-POINT, 15:38Z SUP-ANSWER).
 */
export function observeCoreWriteDecisionTransitions(
  listener: (event: CoreWriteDecisionTransitionEvent) => void
): () => void {
  return subscribeCoreWriteDecisionTransitions(listener);
}
