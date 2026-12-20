/**
 * Test-only Core write observation and pause points (W1-U3 NEEDS-POINT).
 * Only test files may import this module; production behavior is identical with no observer attached.
 */
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import {
  armFrozenPayloadRetentionInternal,
  type CoreWriteDecisionTransitionEvent,
  type CoreWriteDecisionTransitionState,
  type CoreWriteEntryObservation,
  type CoreWriteEntryQueueSnapshot,
  type CoreWriteEntryRuntimeObservation,
  type CoreWriteHostIdentitySnapshot,
  type CoreWriteWorkerCounters,
  isFrozenPayloadRetainedInternal,
  readCoreWriteEntryQueueSnapshotInternal,
  readCoreWriteWorkerCountersInternal,
  resetCoreWriteWorkerCountersInternal,
  subscribeCoreWriteDecisionTransitions,
  subscribeCoreWriteEntryObserver,
  subscribeCoreWriteEntryRuntimeObserver,
} from './core-write-test-seams.js';

export type {
  CoreWriteDecisionTransitionEvent,
  CoreWriteDecisionTransitionState,
  CoreWriteEntryObservation,
  CoreWriteEntryQueueSnapshot,
  CoreWriteEntryRuntimeObservation,
  CoreWriteHostIdentitySnapshot,
  CoreWriteWorkerCounters,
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

/**
 * Reads cumulative per-database worker execution counters (`coreWrites`, `receiptInserts`,
 * `fullTransactions`) after the public operation returns (S3 NEEDS-POINT: RB01, RB24, growth).
 */
export function readCoreWriteWorkerCounters(databaseKey: string): CoreWriteWorkerCounters {
  return readCoreWriteWorkerCountersInternal(databaseKey);
}

/** Resets per-database worker execution counters for test isolation. */
export function resetCoreWriteWorkerCounters(databaseKey?: string): void {
  resetCoreWriteWorkerCountersInternal(databaseKey);
}

/**
 * Arms read-only WeakRef tracking for frozen payloads on Main (15:37Z + 16:20Z SUP-ANSWER: D5, A18).
 * Production stores nothing when disarmed; calling the returned disposer clears all tracked WeakRefs.
 */
export function armFrozenPayloadRetention(): () => void {
  return armFrozenPayloadRetentionInternal();
}

/**
 * Read-only probe returning `true` iff the frozen payload object recorded for `originalKey`
 * while `armFrozenPayloadRetention()` is active is still strongly retained on Main.
 */
export function isFrozenPayloadRetained(originalKey: CoreWriteOriginalKey): boolean {
  return isFrozenPayloadRetainedInternal(originalKey);
}

/**
 * Observes immutable plain-data entry queue/backing scalar transitions and writer host lifecycle
 * transitions (`host-started`, `host-exited`), including lazily started workers. Returns a disposer.
 */
export function observeCoreWriteEntryRuntime(
  listener: (event: CoreWriteEntryRuntimeObservation) => void
): () => void {
  return subscribeCoreWriteEntryRuntimeObserver(listener);
}

/**
 * Reads an immutable plain-data snapshot of current entry queue/backing totals and live writer
 * host identities (`hostIndex`, `hostIncarnation`, `threadId`), or `null` when no entry is active.
 */
export function readCoreWriteEntryQueueSnapshot(): CoreWriteEntryQueueSnapshot | null {
  return readCoreWriteEntryQueueSnapshotInternal();
}
