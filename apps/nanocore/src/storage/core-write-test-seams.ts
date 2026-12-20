import type { CommandFinalAck, DecodedDecisionWord } from './core-write-decision-word.js';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
import type { MonotonicMs } from './core-write-time.js';

/** Lane responsible for implementing a given test-seam entry point or method. */
export type CoreWriteTestSeamOwnerLane = 'C1' | 'C2';

/**
 * Named deterministic cutpoints where independent witnesses (X1-X8) may pause a worker host (c0-brief item 4, C0 R1, C0 R2).
 * Implemented by lane C2 (`control-store-worker.ts`, `control-store.ts`, `vault-home-transaction.ts`, `core-journal-native.ts`):
 * - `'before-dequeue'`: before dequeuing a command (X1, X2; pauses only the matched command, not unrelated work)
 * - `'after-lock-before-handler'`: after acquiring SQLite lock, before handler runs (X3 lock-wait revoke)
 * - `'before-withdraw-decision'`: in `core-journal-native.ts:4274-4326` after old intent is identified and BEFORE executing the withdraw decision (X8 rebind; NOT `before-deciding-cas`)
 * - `'before-deciding-cas'`: after handler work, right before `OPEN -> DECIDING` CAS (X3 handler-tail revoke vs DECIDING race)
 * - `'after-deciding-before-commit'`: after `DECIDING` won, before `COMMIT` (X3 late cancel + post-DECIDING clock check)
 * - `'after-tenant-commit-before-outer-commit'`: after `vault-tenant-sql` commits, before outer Core `COMMIT` (X3 multi-stage D1-W4)
 * - `'after-file-replace-before-commit'`: after a successful App final file replacement (`control-store-worker.ts:5677-5683,5722-5755`) and BEFORE reopen or reply (X3 multi-stage D1-W4)
 * - `'after-commit-before-reply'`: after `COMMIT` succeeded, before reply post (X4 held Ready gen 2 ACK while host 0 stays live for reads, X5, X6)
 */
export type WorkerPauseCutpoint =
  | 'before-dequeue'
  | 'after-lock-before-handler'
  | 'before-withdraw-decision'
  | 'before-deciding-cas'
  | 'after-deciding-before-commit'
  | 'after-tenant-commit-before-outer-commit'
  | 'after-file-replace-before-commit'
  | 'after-commit-before-reply';

/** Filter selecting which command triggers a worker pause, lost-reply, or post-commit kill seam. */
export interface WorkerSeamTarget {
  readonly hostIndex?: 0 | 1 | 2 | 3 | 4 | undefined;
  readonly databaseKey?: string | undefined;
  readonly operation?: string | undefined;
  readonly originalKey?: CoreWriteOriginalKey | undefined;
}

/** Observation delivered when a paused worker reaches its armed cutpoint. */
export interface WorkerPauseObservation {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
  readonly databaseKey: string;
  readonly commandId: number;
  readonly operation: string;
  readonly cutpoint: WorkerPauseCutpoint;
  readonly decisionWord: DecodedDecisionWord;
  readonly observedAtMs: MonotonicMs;
}

/** Handle returned when arming one worker pause cutpoint. */
export interface WorkerPauseHandle {
  readonly reached: Promise<WorkerPauseObservation>;
  release(): void;
  disarm(): void;
}

/** Observation delivered when the worker process/thread is killed strictly after COMMIT and before reply. */
export interface PostCommitKillObservation {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
  readonly databaseKey: string;
  readonly commandId: number;
  readonly originalKey: CoreWriteOriginalKey;
  readonly committedAtMs: MonotonicMs;
}

/** Handle returned when arming one deterministic post-COMMIT / pre-reply worker termination (X6). */
export interface PostCommitKillHandle {
  readonly killed: Promise<PostCommitKillObservation>;
  disarm(): void;
}

/** Observation delivered when a command reply is dropped/withheld while the worker remains alive (D1-W8, X6). */
export interface LostReplyLiveWorkerObservation {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
  readonly databaseKey: string;
  readonly commandId: number;
  readonly originalKey: CoreWriteOriginalKey;
  readonly workerPid: number;
  readonly droppedAtMs: MonotonicMs;
}

/** Handle returned when arming a lost-reply fault with the worker staying alive (D1-W8, X6). */
export interface LostReplyLiveWorkerHandle {
  readonly dropped: Promise<LostReplyLiveWorkerObservation>;
  /** Optionally delivers the withheld reply later while the worker is still alive (tests late valid ACK settling once). */
  deliverLateReply(): void;
  disarm(): void;
}

/** Filter selecting which host reattach attempt should fail (D1-W8, F200, X6). */
export interface ReattachFailureTarget {
  readonly hostIndex?: 0 | 1 | 2 | 3 | 4 | undefined;
  readonly databaseKey?: string | undefined;
  readonly reason?: string | undefined;
}

/** Observation delivered when an armed reattach failure fires. */
export interface ReattachFailureObservation {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly failedHostIncarnation: string;
  readonly databaseKey: string;
  readonly failedAtMs: MonotonicMs;
  readonly reason: string;
}

/** Handle returned when arming a one-shot worker reattach failure (D1-W8, F200, X6). */
export interface ReattachFailureHandle {
  readonly failed: Promise<ReattachFailureObservation>;
  disarm(): void;
}

/** Product readback input used by witnesses to invoke the real W8 original-key readback path (never a test-only readback). */
export interface ProductReadbackRequest {
  readonly databaseKey: string;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
}

/** SQLite lock modes supported by the external lock-holder seam for X3 lock-wait expiry and X6 recovery witnesses. */
export type SqliteExternalLockMode = 'immediate' | 'exclusive';

/** Handle keeping an external SQLite write lock open until `release()` is called. */
export interface SqliteExternalLockHandle {
  readonly dbPath: string;
  readonly mode: SqliteExternalLockMode;
  release(): void;
}

/**
 * Unified test-seam contract for the independent witness author (X1-X8) (c0-brief item 4, C0 R1, C0 R2).
 * C0 defines types, typed not-bound error, and the inert default; C1 binds the live instance to
 * `control-store-worker-client.ts` and C2 wires worker-side cutpoints and reply/kill faults.
 */
export interface CoreWriteTestSeams {
  /**
   * Arms a deterministic pause at a named worker cutpoint.
   * Owner lane: **C2** (`control-store-worker.ts`, `control-store.ts`, `vault-home-transaction.ts`, `core-journal-native.ts`).
   */
  pauseWorkerAt(cutpoint: WorkerPauseCutpoint, target?: WorkerSeamTarget): WorkerPauseHandle;

  /**
   * Subscribes to every correlated `CommandFinalAck` emitted across worker hosts.
   * Owner lane: **C1** (`control-store-worker-client.ts`).
   */
  observeAck(listener: (ack: CommandFinalAck) => void): () => void;

  /**
   * Resolves when that killed worker incarnation has exited.
   * Same contract as `CoreWriteC1Reconciler.awaitWorkerExit`.
   * Owner lane: **C1** (`core-write-c1-reconciler.ts`).
   */
  awaitWorkerExit(hostIncarnation: string): Promise<void>;

  /**
   * True while that host is isolated or reattach has failed. Tests poll until false.
   * Same contract as `CoreWriteC1Reconciler.isHostIsolated`.
   * Owner lane: **C1** (`core-write-c1-reconciler.ts`).
   */
  isHostIsolated(hostIndex: 0 | 1 | 2 | 3 | 4): boolean;

  /**
   * Fires for each off-Main core snapshot read, including `core.attempt-workspace-id`.
   * The disposer unsubscribes.
   * Owner lane: **C1** (`core-write-c1-reconciler.ts`).
   */
  observeCoreSnapshot(listener: (read: { readonly queryName: string }) => void): () => void;

  /**
   * Arms a one-shot worker process/thread kill strictly after SQLite COMMIT and before sending the ACK reply (X6).
   * Owner lane: **C2** (`control-store-worker.ts`).
   */
  armKillAfterCommitBeforeReply(target: WorkerSeamTarget): PostCommitKillHandle;

  /**
   * Acquires an external SQLite write lock on `dbPath` so tests can deterministically exercise lock-wait expiry (X3, X7).
   * Owner lane: **C1** (`control-store-worker-client.ts` test-seam harness).
   */
  holdSqliteLock(dbPath: string, mode?: SqliteExternalLockMode): Promise<SqliteExternalLockHandle>;

  /**
   * Forces the next allocated command id (for example `14`, `1038`, or `2 ** 31` / `2147483648n`) on Main (X3).
   * Returns a disposer that restores normal sequential allocation.
   * Owner lane: **C1** (`control-store-worker-client.ts`).
   */
  seedNextCommandId(nextId: number | bigint): () => void;

  /**
   * Arms a fault that drops/withholds the command reply while the worker stays alive (D1-W8, X6).
   * Owner lane: **C2** (`control-store-worker.ts`).
   */
  armDropReplyKeepWorkerAlive(target: WorkerSeamTarget): LostReplyLiveWorkerHandle;

  /**
   * Arms a fault causing the next worker reattach after host isolation to fail, exercising Boot recovery (D1-W8, F200, X6).
   * Owner lane: **C1** (`control-store-worker-repair.ts` / `control-store-worker-client.ts`).
   */
  armFailNextReattach(target?: ReattachFailureTarget): ReattachFailureHandle;

  /**
   * Executes the product original-key readback path (never a test-only readback) and returns typed `CoreWriteReadbackEvidence` (W8, X6).
   * Owner lane: **C1** (`control-store-worker-repair.ts` / `CoreWriteLostAckReconciler`, calling C2 product readback queries).
   */
  readbackByOriginalKey(request: ProductReadbackRequest): Promise<CoreWriteReadbackEvidence>;
}

/** Explicit lane ownership map for every `CoreWriteTestSeams` method and module entry point. */
export const CORE_WRITE_TEST_SEAM_OWNERS = Object.freeze({
  getCoreWriteTestSeams: 'C1',
  bindCoreWriteTestSeams: 'C1',
  pauseWorkerAt: 'C2',
  observeAck: 'C1',
  awaitWorkerExit: 'C1',
  isHostIsolated: 'C1',
  observeCoreSnapshot: 'C1',
  armKillAfterCommitBeforeReply: 'C2',
  holdSqliteLock: 'C1',
  seedNextCommandId: 'C1',
  armDropReplyKeepWorkerAlive: 'C2',
  armFailNextReattach: 'C1',
  readbackByOriginalKey: 'C1',
} as const satisfies Record<
  keyof CoreWriteTestSeams | 'getCoreWriteTestSeams' | 'bindCoreWriteTestSeams',
  CoreWriteTestSeamOwnerLane
>);

/** Typed error thrown (or rejected) when a test-seam method is called before C1 binds the live instance. */
export class CoreWriteTestSeamNotBoundError extends Error {
  readonly code = 'CORE_WRITE_TEST_SEAM_NOT_BOUND' as const;
  readonly seamName: keyof CoreWriteTestSeams;
  readonly ownerLane: CoreWriteTestSeamOwnerLane;

  constructor(seamName: keyof CoreWriteTestSeams, ownerLane: CoreWriteTestSeamOwnerLane) {
    super(
      `CoreWriteTestSeams.${seamName} is not bound yet (owner lane: ${ownerLane}; C1 binds the live instance to control-store-worker-client.ts).`
    );
    this.name = 'CoreWriteTestSeamNotBoundError';
    this.seamName = seamName;
    this.ownerLane = ownerLane;
  }
}

/** Inert C0 placeholder implementation failing with `CoreWriteTestSeamNotBoundError` until C1/C2 bind the live harness. */
export function createInertCoreWriteTestSeams(): CoreWriteTestSeams {
  const notBound = (seamName: keyof CoreWriteTestSeams): never => {
    throw new CoreWriteTestSeamNotBoundError(seamName, CORE_WRITE_TEST_SEAM_OWNERS[seamName]);
  };
  return Object.freeze({
    pauseWorkerAt: () => notBound('pauseWorkerAt'),
    observeAck: () => notBound('observeAck'),
    awaitWorkerExit: async () => notBound('awaitWorkerExit'),
    isHostIsolated: () => notBound('isHostIsolated'),
    observeCoreSnapshot: () => notBound('observeCoreSnapshot'),
    armKillAfterCommitBeforeReply: () => notBound('armKillAfterCommitBeforeReply'),
    holdSqliteLock: async () => notBound('holdSqliteLock'),
    seedNextCommandId: () => notBound('seedNextCommandId'),
    armDropReplyKeepWorkerAlive: () => notBound('armDropReplyKeepWorkerAlive'),
    armFailNextReattach: () => notBound('armFailNextReattach'),
    readbackByOriginalKey: async () => notBound('readbackByOriginalKey'),
  });
}

const INERT_CORE_WRITE_TEST_SEAMS: CoreWriteTestSeams = createInertCoreWriteTestSeams();
let activeBinding: { readonly token: symbol; readonly seams: CoreWriteTestSeams } | null = null;

/**
 * Returns the `CoreWriteTestSeams` instance bound to `control-store-worker-client.ts`.
 * Before C1 binds the live instance, returns the inert placeholder whose methods fail with `CoreWriteTestSeamNotBoundError`.
 * Owner lane: **C1** (`control-store-worker-client.ts`).
 */
export function getCoreWriteTestSeams(): CoreWriteTestSeams {
  return activeBinding?.seams ?? INERT_CORE_WRITE_TEST_SEAMS;
}

/**
 * Binds the live `CoreWriteTestSeams` instance to the control-store worker client and returns a per-binding disposer.
 * Each binding receives its own unique token, so re-binding even the same `seams` instance and invoking an older
 * disposer never clears the newer binding (C0 R2 note).
 * Owner lane: **C1** (`control-store-worker-client.ts`).
 */
export function bindCoreWriteTestSeams(seams: CoreWriteTestSeams): () => void {
  const token = Symbol('core-write-test-seam-binding');
  activeBinding = { token, seams };
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (activeBinding?.token === token) {
      activeBinding = null;
    }
  };
}

/**
 * Immutable plain-data observation emitted by the Core write entry and W8 readback path
 * for read-only test points (`core-write-test-points.ts`). Contains zero wire objects.
 */
export type CoreWriteEntryObservation =
  | {
      readonly kind: 'enqueue' | 'post';
      readonly operation: string;
      readonly databaseKey: string;
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly attemptId: number;
      readonly connectionGeneration?: number | undefined;
    }
  | {
      readonly kind: 'readback';
      readonly databaseKey: string;
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
    };

const entryObserverListeners = new Set<(event: CoreWriteEntryObservation) => void>();

/** Internal subscription backing `core-write-test-points.ts` (tests import only `core-write-test-points.ts`). */
export function subscribeCoreWriteEntryObserver(
  listener: (event: CoreWriteEntryObservation) => void
): () => void {
  entryObserverListeners.add(listener);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    entryObserverListeners.delete(listener);
  };
}

/** Emits a deeply frozen entry/readback observation when at least one test observer is attached. */
export function emitCoreWriteEntryObservation(event: CoreWriteEntryObservation): void {
  if (entryObserverListeners.size === 0) return;
  const frozenOriginalKey: CoreWriteOriginalKey = Object.freeze({
    kind: event.originalKey.kind,
    scope: event.originalKey.scope,
    key: event.originalKey.key,
  });
  const frozenEvent: CoreWriteEntryObservation =
    event.kind === 'readback'
      ? Object.freeze({
          kind: 'readback',
          databaseKey: event.databaseKey,
          originalKey: frozenOriginalKey,
          inputDigest: event.inputDigest,
        })
      : Object.freeze({
          kind: event.kind,
          operation: event.operation,
          databaseKey: event.databaseKey,
          originalKey: frozenOriginalKey,
          inputDigest: event.inputDigest,
          attemptId: event.attemptId,
          ...(event.connectionGeneration !== undefined
            ? { connectionGeneration: event.connectionGeneration }
            : {}),
        });
  for (const listener of entryObserverListeners) {
    try {
      listener(frozenEvent);
    } catch {
      // Read-only test observer errors must never alter production behavior.
    }
  }
}

export type CoreWriteDecisionTransitionState =
  | 'OPEN'
  | 'DECIDING'
  | 'REVOKED'
  | 'COMMITTED'
  | 'NOT_COMMITTED';

/**
 * Immutable plain-data decision-cell state transition event for S2 test observation (15:38Z SUP-ANSWER).
 * Serves A4, C1, DA06, DA17, RA13 without exposing decision-cell handles on any public API.
 */
export interface CoreWriteDecisionTransitionEvent {
  readonly attemptId: number;
  readonly operation: string;
  readonly databaseKey: string;
  readonly originalKey: CoreWriteOriginalKey;
  readonly state: CoreWriteDecisionTransitionState;
  readonly reason?: string | undefined;
}

const decisionTransitionListeners = new Set<(event: CoreWriteDecisionTransitionEvent) => void>();

/** Internal subscription backing `core-write-test-points.ts`. */
export function subscribeCoreWriteDecisionTransitions(
  listener: (event: CoreWriteDecisionTransitionEvent) => void
): () => void {
  decisionTransitionListeners.add(listener);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    decisionTransitionListeners.delete(listener);
  };
}

/** Emits a deeply frozen decision-cell state transition when at least one test observer is attached. */
export function emitCoreWriteDecisionTransition(event: CoreWriteDecisionTransitionEvent): void {
  if (decisionTransitionListeners.size === 0) return;
  const frozenOriginalKey: CoreWriteOriginalKey = Object.freeze({
    kind: event.originalKey.kind,
    scope: event.originalKey.scope,
    key: event.originalKey.key,
  });
  const frozenEvent: CoreWriteDecisionTransitionEvent = Object.freeze({
    attemptId: event.attemptId,
    operation: event.operation,
    databaseKey: event.databaseKey,
    originalKey: frozenOriginalKey,
    state: event.state,
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
  });
  for (const listener of decisionTransitionListeners) {
    try {
      listener(frozenEvent);
    } catch {
      // Read-only test observer errors must never alter production behavior.
    }
  }
}

/** Per-database worker execution counters observed on Main (S3 NEEDS-POINT: RB01, RB24, growth). */
export interface CoreWriteWorkerCounters {
  readonly coreWrites: number;
  readonly receiptInserts: number;
  readonly fullTransactions: number;
}

const workerCountersByDatabase = new Map<
  string,
  { coreWrites: number; receiptInserts: number; fullTransactions: number }
>();

/** Internal accumulation invoked by `core-write-entry.ts` when a worker reply arrives. */
export function recordCoreWriteWorkerCountersDelta(
  databaseKey: string,
  delta: CoreWriteWorkerCounters
): void {
  const existing = workerCountersByDatabase.get(databaseKey);
  if (existing) {
    existing.coreWrites += delta.coreWrites;
    existing.receiptInserts += delta.receiptInserts;
    existing.fullTransactions += delta.fullTransactions;
    return;
  }
  workerCountersByDatabase.set(databaseKey, {
    coreWrites: delta.coreWrites,
    receiptInserts: delta.receiptInserts,
    fullTransactions: delta.fullTransactions,
  });
}

/** Internal reader backing `core-write-test-points.ts`. */
export function readCoreWriteWorkerCountersInternal(databaseKey: string): CoreWriteWorkerCounters {
  const current = workerCountersByDatabase.get(databaseKey);
  return Object.freeze({
    coreWrites: current?.coreWrites ?? 0,
    receiptInserts: current?.receiptInserts ?? 0,
    fullTransactions: current?.fullTransactions ?? 0,
  });
}

/** Internal reset backing `core-write-test-points.ts`. */
export function resetCoreWriteWorkerCountersInternal(databaseKey?: string): void {
  if (databaseKey === undefined) {
    workerCountersByDatabase.clear();
    return;
  }
  workerCountersByDatabase.delete(databaseKey);
}

const frozenPayloadWeakRefs = new Map<string, WeakRef<object>>();
let frozenPayloadTrackingArmedCount = 0;

function retentionKey(originalKey: CoreWriteOriginalKey): string {
  return `${originalKey.kind}\0${originalKey.scope}\0${originalKey.key}`;
}

/** Arms frozen-payload WeakRef tracking for tests (16:20Z SUP-ANSWER); production stores nothing when disarmed. */
export function armFrozenPayloadRetentionInternal(): () => void {
  frozenPayloadTrackingArmedCount += 1;
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    frozenPayloadTrackingArmedCount = Math.max(0, frozenPayloadTrackingArmedCount - 1);
    if (frozenPayloadTrackingArmedCount === 0) {
      frozenPayloadWeakRefs.clear();
    }
  };
}

/** Holds ONLY a `WeakRef` to the frozen payload object while retention tracking is armed (15:37Z + 16:20Z). */
export function trackFrozenPayloadRetention(
  originalKey: CoreWriteOriginalKey,
  frozenPayload: unknown
): void {
  if (frozenPayloadTrackingArmedCount === 0) return;
  if (frozenPayload === null || typeof frozenPayload !== 'object') return;
  frozenPayloadWeakRefs.set(retentionKey(originalKey), new WeakRef(frozenPayload));
}

/** Read-only probe returning `true` iff the `WeakRef` for `originalKey` still resolves to a live object. */
export function isFrozenPayloadRetainedInternal(originalKey: CoreWriteOriginalKey): boolean {
  const key = retentionKey(originalKey);
  const ref = frozenPayloadWeakRefs.get(key);
  if (!ref) return false;
  const alive = ref.deref() !== undefined;
  if (!alive) {
    frozenPayloadWeakRefs.delete(key);
  }
  return alive;
}

/** Plain-data live writer host identity snapshot for read-only observation (zero Worker handles). */
export interface CoreWriteHostIdentitySnapshot {
  readonly hostIndex: 0 | 1 | 2 | 3 | 4;
  readonly hostIncarnation: string;
  readonly threadId: number;
}

/** Plain-data snapshot of entry queue/backing totals and live writer hosts (zero Map handles). */
export interface CoreWriteEntryQueueSnapshot {
  readonly maxInputBytes: number;
  readonly totalInputBytes: number;
  readonly maxMaterialBytes: number;
  readonly totalMaterialBytes: number;
  readonly maxOutstandingPerDatabase: number;
  readonly outstandingTotal: number;
  readonly pendingNativeRequests: number;
  readonly liveHosts: readonly CoreWriteHostIdentitySnapshot[];
}

/** Immutable plain-data runtime observation emitted at entry-owned state changes and host lifecycle transitions. */
export type CoreWriteEntryRuntimeObservation =
  | {
      readonly kind: 'queue-sample';
      readonly source: 'outstanding' | 'pending' | 'backing';
      readonly maxInputBytes: number;
      readonly totalInputBytes: number;
      readonly maxMaterialBytes: number;
      readonly totalMaterialBytes: number;
      readonly maxOutstandingPerDatabase: number;
      readonly outstandingTotal: number;
      readonly pendingNativeRequests: number;
    }
  | {
      readonly kind: 'host-started' | 'host-exited';
      readonly hostIndex: 0 | 1 | 2 | 3 | 4;
      readonly hostIncarnation: string;
      readonly threadId: number;
    };

const entryRuntimeObserverListeners = new Set<(event: CoreWriteEntryRuntimeObservation) => void>();
let activeRuntimeSnapshotBinding: {
  readonly token: symbol;
  readonly read: () => CoreWriteEntryQueueSnapshot;
} | null = null;

/** Fast check avoiding scalar aggregation when no runtime load observer is attached. */
export function hasCoreWriteEntryRuntimeObservers(): boolean {
  return entryRuntimeObserverListeners.size > 0;
}

/** Internal subscription backing `core-write-test-points.ts`. */
export function subscribeCoreWriteEntryRuntimeObserver(
  listener: (event: CoreWriteEntryRuntimeObservation) => void
): () => void {
  entryRuntimeObserverListeners.add(listener);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    entryRuntimeObserverListeners.delete(listener);
  };
}

/** Emits a deeply frozen entry runtime observation when at least one test observer is attached. */
export function emitCoreWriteEntryRuntimeObservation(
  event: CoreWriteEntryRuntimeObservation
): void {
  if (entryRuntimeObserverListeners.size === 0) return;
  const frozenEvent = Object.freeze({ ...event });
  for (const listener of entryRuntimeObserverListeners) {
    try {
      listener(frozenEvent);
    } catch {
      // Read-only test observer errors must never alter production behavior.
    }
  }
}

/** Binds the active entry's read-only queue/host snapshot reader; returns a token-pinned disposer. */
export function bindCoreWriteEntryRuntimeSnapshot(
  read: () => CoreWriteEntryQueueSnapshot
): () => void {
  const token = Symbol('core-write-entry-runtime-snapshot');
  activeRuntimeSnapshotBinding = { token, read };
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (activeRuntimeSnapshotBinding?.token === token) {
      activeRuntimeSnapshotBinding = null;
    }
  };
}

/** Reads an immutable snapshot of existing entry queue/backing totals and live host identities. */
export function readCoreWriteEntryQueueSnapshotInternal(): CoreWriteEntryQueueSnapshot | null {
  const binding = activeRuntimeSnapshotBinding;
  if (!binding) return null;
  const snapshot = binding.read();
  return Object.freeze({
    ...snapshot,
    liveHosts: Object.freeze(snapshot.liveHosts.map((host) => Object.freeze({ ...host }))),
  });
}
