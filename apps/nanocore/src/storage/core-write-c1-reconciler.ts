import { lstat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type {
  CoreWriteReadWorkerReply,
  CoreWriteReadWorkerRequest,
} from './core-write-c2a-read-worker.js';
import { type FrozenCoreWriteCommand, freezePlainEntryValue } from './core-write-command.js';
import {
  type CommandFinalAck,
  type DecisionCellRef,
  type MultiStageDecisionPlan,
  readDecisionWord,
  tryMainRevoke,
  tryMainRevokeStagePlan,
} from './core-write-decision-word.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import type {
  CoreWriteLostAckReconciler,
  CoreWriteOriginalKey,
  CoreWriteReadbackEvidence,
  IsolatedHostRecord,
} from './core-write-original-key.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
  RetainedReadCut,
} from './core-write-reads.js';
import {
  CoreWriteTestSeamNotBoundError,
  type CoreWriteTestSeams,
  emitCoreWriteEntryObservation,
  type LostReplyLiveWorkerHandle,
  type LostReplyLiveWorkerObservation,
  type PostCommitKillHandle,
  type PostCommitKillObservation,
  type ProductReadbackRequest,
  type ReattachFailureHandle,
  type ReattachFailureObservation,
  type ReattachFailureTarget,
  type SqliteExternalLockHandle,
  type SqliteExternalLockMode,
  type WorkerPauseCutpoint,
  type WorkerPauseHandle,
  type WorkerPauseObservation,
  type WorkerSeamTarget,
} from './core-write-test-seams.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  hasRemainingTime,
  nowMonotonicMs,
  scheduleMonotonicTimer,
} from './core-write-time.js';

/** Product readback delegate invoked by C1 off Main via the bounded read worker (W8, A5, A6, A21, 01:15Z SUP-ANSWER). */
export type ProductReadbackRouteExecutor = (input: {
  readonly databaseKey: string;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly originalCommand: FrozenCoreWriteCommand | null;
  readonly expectedProductDigest?: string | undefined;
  readonly workerRealExitObserved: boolean;
  readonly attemptStartedAtMs?: number | undefined;
  /** The remaining allowance of the operation being answered; the read never starts its own. */
  readonly deadline: AbsoluteMonotonicDeadline;
}) => Promise<CoreWriteReadbackEvidence>;

/** Host observation callbacks supplied by `ControlStoreWorkerClient` to `CoreWriteC1Reconciler`. */
export interface C1HostReconciliationHooks {
  readonly listPossiblyDeliveredCommandIds: (hostIndex: number) => readonly string[];
  readonly getHostIncarnation: (hostIndex: number) => string;
  readonly isHostExited: (hostIncarnation: string) => boolean;
  readonly awaitHostExit: (hostIncarnation: string) => Promise<void>;
  readonly hostIndexForDatabase: (databaseKey: string) => number | undefined;
  readonly hasLiveInFlight?: (
    hostIndex: number,
    databaseKey: string,
    originalKey: CoreWriteOriginalKey
  ) => boolean;
  readonly executeProductReadback?: ProductReadbackRouteExecutor | undefined;
}

function ackIdentityKey(ack: CommandFinalAck): string {
  return `${ack.hostIncarnation}\0${ack.commandId}\0${ack.operation}\0${ack.originalKey.kind}\0${ack.originalKey.scope}\0${ack.originalKey.key}`;
}

function postedIncarnationKey(databaseKey: string, originalKey: CoreWriteOriginalKey): string {
  return JSON.stringify([databaseKey, originalKey.kind, originalKey.scope, originalKey.key]);
}

const MAX_POSTED_INCARNATION_KEYS = 10_000;

/**
 * Main-side W8 lost-ACK reconciler (A-P4, A-P5, Static Rule 6).
 * - Isolates hosts immediately on lost reply or live-worker timeout (stopping conflicting posts).
 * - Never retains frozen command bodies or settled metadata caches on Main (D5, A18).
 * - Never proves non-commit while a writer is live or before observing genuine worker exit (D3, D15).
 * - Deduplicates late valid ACKs so each settles at most once.
 */
export class CoreWriteC1Reconciler implements CoreWriteLostAckReconciler {
  private readonly isolatedHosts = new Map<number, IsolatedHostRecord>();
  private readonly reattachFailedHosts = new Set<number>();
  private readonly postedAttemptsByKey = new Map<
    string,
    Array<{
      readonly hostIncarnation: string;
      readonly startedAtMs: number;
      readonly decisionCell?: DecisionCellRef | undefined;
      readonly stagePlan?: MultiStageDecisionPlan | null | undefined;
      readonly inputDigest?: string | undefined;
    }>
  >();
  private readonly settledLateAcks = new Set<string>();
  private readonly settledLateAckCells = new WeakSet<object>();
  private readonly completeHistoryDatabases = new Set<string>();
  private readonly incompleteHistoryDatabases = new Set<string>();
  private productReadbackExecutor: ProductReadbackRouteExecutor | undefined;

  constructor(private readonly hooks: C1HostReconciliationHooks) {
    this.productReadbackExecutor = hooks.executeProductReadback;
  }

  /**
   * Records which exact writer incarnation received a posted command's original key (WA4/DA19/A12, K8/UB10).
   * Appends each attempt without replacing earlier attempts so a later failed retry can NEVER overwrite
   * the original attempt's start time or decision cell.
   */
  recordPostedIncarnation(
    databaseKey: string,
    originalKey: CoreWriteOriginalKey,
    hostIncarnation: string,
    attempt?: {
      readonly decisionCell: DecisionCellRef;
      readonly stagePlan: MultiStageDecisionPlan | null;
      readonly inputDigest: string;
    }
  ): void {
    const key = postedIncarnationKey(databaseKey, originalKey);
    const existing = this.postedAttemptsByKey.get(key);
    const record = {
      hostIncarnation,
      startedAtMs: Date.now(),
      ...(attempt
        ? {
            decisionCell: attempt.decisionCell,
            stagePlan: attempt.stagePlan,
            inputDigest: attempt.inputDigest,
          }
        : {}),
    };
    if (existing) {
      existing.push(record);
      return;
    }
    if (this.postedAttemptsByKey.size >= MAX_POSTED_INCARNATION_KEYS) {
      const oldest = this.postedAttemptsByKey.keys().next().value;
      if (oldest !== undefined) this.postedAttemptsByKey.delete(oldest);
      // C3 (A3 / R6): Once any earlier attempt record is evicted from memory, this client no longer
      // holds complete pre-prune history and must fail closed to persisted prune-horizon facts.
      this.completeHistoryDatabases.clear();
    }
    this.postedAttemptsByKey.set(key, [record]);
  }

  /**
   * Records whether a database opened with any pre-existing deciding receipts or prune horizon (C3 / A3 / R6).
   * After a client restart (or reopen of a database with prior receipt history), in-memory retry start
   * timestamps cannot override the persisted prune horizon to fabricate `proved-not-committed`.
   */
  recordDatabaseOpen(databaseKey: string, input: { readonly priorReceiptHistory: boolean }): void {
    if (input.priorReceiptHistory) {
      this.completeHistoryDatabases.delete(databaseKey);
      this.incompleteHistoryDatabases.add(databaseKey);
      return;
    }
    if (!this.incompleteHistoryDatabases.has(databaseKey)) {
      this.completeHistoryDatabases.add(databaseKey);
    }
  }

  /** Wires or replaces the product readback router (off-Main read worker). */
  setProductReadbackExecutor(executor: ProductReadbackRouteExecutor | undefined): void {
    this.productReadbackExecutor = executor;
  }

  /** Clears continuous-history eligibility when a database closes (zero Main payload retention — D5, A18, C3). */
  releaseDatabase(databaseKey: string): void {
    this.completeHistoryDatabases.delete(databaseKey);
  }

  /** Returns whether `hostIndex` is currently isolated and must reject new conflicting posts. */
  isHostIsolated(hostIndex: number): boolean {
    return this.isolatedHosts.has(hostIndex) || this.reattachFailedHosts.has(hostIndex);
  }

  /** Returns whether `hostIndex` failed reattach and requires Boot recovery after process stop (F200). */
  isReattachFailed(hostIndex: number): boolean {
    return this.reattachFailedHosts.has(hostIndex);
  }

  /** Returns the current isolation record for `hostIndex`, if any. */
  getIsolationRecord(hostIndex: number): IsolatedHostRecord | undefined {
    return this.isolatedHosts.get(hostIndex);
  }

  isolateHost(hostIndex: number, _reason: string): IsolatedHostRecord {
    const existing = this.isolatedHosts.get(hostIndex);
    const currentIds = this.hooks.listPossiblyDeliveredCommandIds(hostIndex);
    if (existing) {
      const merged = Array.from(new Set([...existing.possiblyDeliveredCommandIds, ...currentIds]));
      const updated: IsolatedHostRecord = Object.freeze({
        ...existing,
        possiblyDeliveredCommandIds: Object.freeze(merged),
      });
      this.isolatedHosts.set(hostIndex, updated);
      return updated;
    }
    const record: IsolatedHostRecord = Object.freeze({
      hostIndex,
      hostIncarnation: this.hooks.getHostIncarnation(hostIndex),
      isolatedAtMs: nowMonotonicMs(),
      possiblyDeliveredCommandIds: Object.freeze([...currentIds]),
    });
    this.isolatedHosts.set(hostIndex, record);
    return record;
  }

  async awaitWorkerExit(hostIncarnation: string): Promise<void> {
    await this.hooks.awaitHostExit(hostIncarnation);
  }

  /** Marks host reattach succeeded strictly after real worker exit, lifting isolation for the new incarnation. */
  markHostReattached(hostIndex: number, previousHostIncarnation: string): void {
    if (!this.hooks.isHostExited(previousHostIncarnation)) {
      throw new Error('Cannot reattach host before observing real worker exit (W8).');
    }
    this.isolatedHosts.delete(hostIndex);
    this.reattachFailedHosts.delete(hostIndex);
  }

  /** Marks host reattach failed, pinning Boot-recovery state without fabricating non-commit (F200). */
  markHostReattachFailed(hostIndex: number): void {
    this.reattachFailedHosts.add(hostIndex);
  }

  /** Lifts live-worker isolation once all withheld/late ACKs on `hostIndex` have arrived and settled cleanly (D1-W8). */
  clearLiveHostIsolationOnLateAck(hostIndex: number): void {
    if (this.reattachFailedHosts.has(hostIndex)) return;
    this.isolatedHosts.delete(hostIndex);
  }

  async readbackByOriginalKey(rawInput: {
    readonly databaseKey: string;
    readonly originalKey: CoreWriteOriginalKey;
    readonly inputDigest: string;
    readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  }): Promise<CoreWriteReadbackEvidence> {
    const input = freezePlainEntryValue(rawInput);
    emitCoreWriteEntryObservation({
      kind: 'readback',
      databaseKey: input.databaseKey,
      originalKey: input.originalKey,
      inputDigest: input.inputDigest,
    });
    if (typeof input.inputDigest !== 'string' || input.inputDigest.trim().length === 0) {
      return {
        kind: 'still-unknown',
        originalKey: input.originalKey,
        reason: 'incomplete-history',
      };
    }
    const hostIndex = this.hooks.hostIndexForDatabase(input.databaseKey);
    const reattachFailed = hostIndex !== undefined && this.reattachFailedHosts.has(hostIndex);
    const isolated = hostIndex !== undefined ? this.isolatedHosts.get(hostIndex) : undefined;
    const isolatedWorkerAlive =
      isolated !== undefined && !this.hooks.isHostExited(isolated.hostIncarnation);
    const liveInFlight =
      hostIndex !== undefined &&
      this.hooks.hasLiveInFlight?.(hostIndex, input.databaseKey, input.originalKey) === true;
    const attempts =
      this.postedAttemptsByKey.get(postedIncarnationKey(input.databaseKey, input.originalKey)) ??
      [];
    const originalAttempt = attempts[0];
    const workerRealExitObserved =
      !liveInFlight &&
      attempts.length > 0 &&
      attempts.every((attempt) => this.hooks.isHostExited(attempt.hostIncarnation));
    const attemptCells: DecisionCellRef[] = [];
    let anyReachedDecidingOrCommitted = false;
    let allEndedWithoutDeciding = attempts.length > 0;
    let allAttemptsEnded = attempts.length > 0;
    let anyFinalizedCommitted = false;
    for (const attempt of attempts) {
      const cells = attempt.stagePlan
        ? attempt.stagePlan.stages.map((stage) => stage.cell)
        : attempt.decisionCell
          ? [attempt.decisionCell]
          : [];
      const states = cells.map((cell) => readDecisionWord(cell).state);
      const exited = !liveInFlight && this.hooks.isHostExited(attempt.hostIncarnation);
      attemptCells.push(...cells);
      if (states.some((s) => s === 'DECIDING' || s === 'COMMITTED' || s === 'UNKNOWN')) {
        anyReachedDecidingOrCommitted = true;
      }
      const attemptEndedWithoutDeciding =
        states.length > 0 &&
        states.every((s) => s === 'NOT_COMMITTED' || (exited && (s === 'OPEN' || s === 'REVOKED')));
      const attemptFinalizedCommitted = states.length > 0 && states.every((s) => s === 'COMMITTED');
      if (attemptFinalizedCommitted) {
        anyFinalizedCommitted = true;
      }
      if (!attemptEndedWithoutDeciding) {
        allEndedWithoutDeciding = false;
      }
      if (!exited && !attemptEndedWithoutDeciding && !attemptFinalizedCommitted) {
        allAttemptsEnded = false;
      }
    }
    const allFinalizedCommitted = anyFinalizedCommitted && allAttemptsEnded;
    // Ruling 4a (16:50Z / 17:19Z): Read receipt + prune horizon FIRST; a durable receipt answers
    // committed/input-conflict even while an isolated worker is alive. An isolated live worker only
    // means attempt-running when its cell is still OPEN (or absent in-process); a final cell is ended.
    const isolatedAttemptRunning =
      isolatedWorkerAlive && !allEndedWithoutDeciding && !allFinalizedCommitted;
    const attemptEnded =
      !isolatedAttemptRunning &&
      (workerRealExitObserved ||
        allEndedWithoutDeciding ||
        allFinalizedCommitted ||
        (attempts.length === 0 && !liveInFlight));
    if (!this.productReadbackExecutor) {
      return {
        kind: 'still-unknown',
        originalKey: input.originalKey,
        reason: reattachFailed
          ? 'reattach-failed'
          : liveInFlight || isolatedAttemptRunning
            ? 'attempt-running'
            : 'incomplete-history',
      };
    }
    // The product read spends only the answered operation's remaining allowance (W8).
    if (input.deadline === undefined || !hasRemainingTime(input.deadline)) {
      return {
        kind: 'still-unknown',
        originalKey: input.originalKey,
        reason: 'incomplete-history',
      };
    }
    const evidence = await this.productReadbackExecutor({
      deadline: input.deadline,
      databaseKey: input.databaseKey,
      originalKey: input.originalKey,
      inputDigest: input.inputDigest,
      originalCommand: null,
      workerRealExitObserved: attemptEnded && !liveInFlight,
      attemptStartedAtMs: this.completeHistoryDatabases.has(input.databaseKey)
        ? originalAttempt?.startedAtMs
        : undefined,
    });
    // Ruling 4a Step 1 & 2 results (committed, input-conflict, pruned-history) return directly.
    if (
      evidence.kind === 'committed' ||
      evidence.kind === 'input-conflict' ||
      (evidence.kind === 'still-unknown' && evidence.reason === 'pruned-history')
    ) {
      return evidence;
    }
    if (reattachFailed) {
      return {
        kind: 'still-unknown',
        originalKey: input.originalKey,
        reason: 'reattach-failed',
      };
    }
    // Ruling 4a Step 3: No receipt and horizon does not cover, but cell reached DECIDING/COMMITTED -> decided-without-receipt.
    if (anyReachedDecidingOrCommitted) {
      return {
        kind: 'still-unknown',
        originalKey: input.originalKey,
        reason: 'decided-without-receipt',
      };
    }
    // Ruling 4a Step 4 & 5: Missing receipt proves non-commit ONLY when the attempt ended without reaching DECIDING
    // (or cell is gone after restart) and inputDigest binds to the posted attempt.
    if (evidence.kind === 'still-unknown' && evidence.reason === 'worker-alive') {
      return {
        kind: 'still-unknown',
        originalKey: input.originalKey,
        reason: 'attempt-running',
      };
    }
    if (evidence.kind === 'proved-not-committed') {
      if (liveInFlight || !attemptEnded) {
        return {
          kind: 'still-unknown',
          originalKey: input.originalKey,
          reason: 'attempt-running',
        };
      }
      if (
        originalAttempt?.inputDigest !== undefined &&
        originalAttempt.inputDigest !== input.inputDigest
      ) {
        return {
          kind: 'still-unknown',
          originalKey: input.originalKey,
          reason: 'incomplete-history',
        };
      }
    }
    return evidence;
  }

  settleLateAckOnce(ack: CommandFinalAck, attemptCell?: object): boolean {
    if (attemptCell !== undefined) {
      if (this.settledLateAckCells.has(attemptCell)) {
        return false;
      }
      this.settledLateAckCells.add(attemptCell);
      return true;
    }
    const key = ackIdentityKey(ack);
    if (this.settledLateAcks.has(key)) {
      return false;
    }
    this.settledLateAcks.add(key);
    return true;
  }

  clear(): void {
    this.isolatedHosts.clear();
    this.reattachFailedHosts.clear();
    this.postedAttemptsByKey.clear();
    this.settledLateAcks.clear();
  }
}

/**
 * Main-thread connectionId -> active decision cells registry (A1, D1-W5, D1-W7).
 * C1 registers each Host-authority command's decision cell before posting; C3 calls `revokeConnectionCommands`
 * synchronously on transport session revocation to race W4 for every undecided command.
 */
export class CoreWriteC1ConnectionRegistry {
  private readonly byConnection = new Map<
    string,
    Set<{
      readonly target: DecisionCellRef | MultiStageDecisionPlan;
      readonly onRevoked?: (() => void) | undefined;
    }>
  >();
  private readonly revokedConnections = new Set<string>();

  isRevoked(connectionId: string): boolean {
    return this.revokedConnections.has(connectionId);
  }

  register(
    connectionId: string,
    cell: DecisionCellRef | MultiStageDecisionPlan,
    onRevoked?: () => void
  ): () => void {
    if (this.revokedConnections.has(connectionId)) {
      if ('stages' in cell) {
        if (tryMainRevokeStagePlan(cell, 'connection-revoked').revokedStages.length > 0)
          onRevoked?.();
      } else {
        if (tryMainRevoke(cell, 'connection-revoked').revoked) onRevoked?.();
      }
      return () => {};
    }
    let set = this.byConnection.get(connectionId);
    if (!set) {
      set = new Set();
      this.byConnection.set(connectionId, set);
    }
    const record = { target: cell, onRevoked };
    set.add(record);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = this.byConnection.get(connectionId);
      if (!current) return;
      current.delete(record);
      if (current.size === 0) this.byConnection.delete(connectionId);
    };
  }

  revoke(connectionId: string): number {
    this.revokedConnections.add(connectionId);
    const set = this.byConnection.get(connectionId);
    if (!set || set.size === 0) return 0;
    let revokedCount = 0;
    for (const record of set) {
      if ('stages' in record.target) {
        const res = tryMainRevokeStagePlan(record.target, 'connection-revoked');
        if (res.revokedStages.length > 0) {
          revokedCount += 1;
          record.onRevoked?.();
        }
      } else {
        const res = tryMainRevoke(record.target, 'connection-revoked');
        if (res.revoked) {
          revokedCount += 1;
          record.onRevoked?.();
        }
      }
    }
    return revokedCount;
  }

  activeCount(connectionId: string): number {
    return this.byConnection.get(connectionId)?.size ?? 0;
  }

  clear(): void {
    this.byConnection.clear();
    this.revokedConnections.clear();
  }
}

/** Worker-side control dispatch hooks wired by `ControlStoreWorkerClient` for C2a/C2b test seams. */
export interface C1WorkerTestSeamDispatch {
  readonly sendPauseArm?: (
    armId: string,
    cutpoint: WorkerPauseCutpoint,
    gateBuffer: SharedArrayBuffer,
    target?: WorkerSeamTarget
  ) => void;
  readonly sendPauseRelease?: (armId: string) => void;
  readonly sendPauseDisarm?: (armId: string) => void;
  readonly sendKillArm?: (armId: string, target: WorkerSeamTarget) => void;
  readonly sendKillDisarm?: (armId: string) => void;
  readonly sendDropReplyArm?: (armId: string, target: WorkerSeamTarget) => void;
  readonly sendDropReplyDeliver?: (armId: string) => void;
  readonly sendDropReplyDisarm?: (armId: string) => void;
  readonly postLockRelease?: (worker: Worker) => void;
}

interface ArmedReattachFault {
  readonly target: ReattachFailureTarget | undefined;
  readonly deferred: PromiseWithResolvers<ReattachFailureObservation>;
  disarmed: boolean;
}

/**
 * Live `CoreWriteTestSeams` controller bound by Lane C1 to `ControlStoreWorkerClient` (C0 R1/R2).
 * Directly executes all C1-owned seams (`observeAck`, `holdSqliteLock`, `seedNextCommandId`,
 * `armFailNextReattach`, `readbackByOriginalKey`) and bridges C2-owned worker seams over the client's
 * worker control channel.
 */
export class CoreWriteC1TestSeamController implements CoreWriteTestSeams {
  private readonly ackListeners = new Set<(ack: CommandFinalAck) => void>();
  readonly #snapshotListeners = new Set<(read: { readonly queryName: string }) => void>();
  private readonly pauseWaiters = new Map<string, PromiseWithResolvers<WorkerPauseObservation>>();
  private readonly pauseGates = new Map<string, Int32Array<SharedArrayBuffer>>();
  private readonly killWaiters = new Map<string, PromiseWithResolvers<PostCommitKillObservation>>();
  private readonly dropReplyWaiters = new Map<
    string,
    PromiseWithResolvers<LostReplyLiveWorkerObservation>
  >();
  private readonly activeSqliteLocks = new Set<SqliteExternalLockHandle>();
  private armedReattachFaults: ArmedReattachFault[] = [];
  private seededCommandId: number | null = null;
  private armCounter = 0;

  constructor(
    private readonly reconciler: CoreWriteC1Reconciler,
    private readonly workerDispatch: C1WorkerTestSeamDispatch = {}
  ) {}

  /** Consumes an armed command-id seed if present; returns `null` to use sequential allocation. */
  consumeSeededCommandId(): number | null {
    const value = this.seededCommandId;
    this.seededCommandId = null;
    return value;
  }

  /** Emits a correlated `CommandFinalAck` to all registered observers without altering settlement. */
  emitAck(ack: CommandFinalAck): void {
    for (const listener of this.ackListeners) {
      try {
        listener(ack);
      } catch {
        // Test observer failure must never corrupt Main settlement.
      }
    }
  }

  /** Delivers a worker pause observation arriving over the private control channel (C2 -> C1). */
  notifyWorkerPaused(armId: string, observation: WorkerPauseObservation): void {
    this.pauseWaiters.get(armId)?.resolve(observation);
  }

  /** Delivers a post-COMMIT worker kill observation arriving over the private control channel (C2 -> C1). */
  notifyWorkerKilled(armId: string, observation: PostCommitKillObservation): void {
    const waiter = this.killWaiters.get(armId);
    if (!waiter) return;
    this.killWaiters.delete(armId);
    waiter.resolve(observation);
  }

  /** Delivers a lost-reply-live-worker observation arriving over the private control channel (C2 -> C1). */
  notifyReplyDropped(armId: string, observation: LostReplyLiveWorkerObservation): void {
    this.dropReplyWaiters.get(armId)?.resolve(observation);
  }

  /**
   * Checks whether an armed `armFailNextReattach` fault matches `(hostIndex, databaseKey)` and consumes it.
   * Returns the failure reason when armed, or `null` when normal reattach should proceed.
   */
  consumeReattachFailure(input: {
    readonly hostIndex: 0 | 1 | 2 | 3 | 4;
    readonly failedHostIncarnation: string;
    readonly databaseKey: string;
  }): string | null {
    const index = this.armedReattachFaults.findIndex((fault) => {
      if (fault.disarmed) return false;
      if (fault.target?.hostIndex !== undefined && fault.target.hostIndex !== input.hostIndex) {
        return false;
      }
      if (
        fault.target?.databaseKey !== undefined &&
        fault.target.databaseKey !== input.databaseKey
      ) {
        return false;
      }
      return true;
    });
    if (index === -1) return null;
    const [fault] = this.armedReattachFaults.splice(index, 1);
    const reason = fault!.target?.reason ?? 'injected-reattach-failure';
    fault!.deferred.resolve({
      hostIndex: input.hostIndex,
      failedHostIncarnation: input.failedHostIncarnation,
      databaseKey: input.databaseKey,
      failedAtMs: nowMonotonicMs(),
      reason,
    });
    return reason;
  }

  pauseWorkerAt(cutpoint: WorkerPauseCutpoint, target?: WorkerSeamTarget): WorkerPauseHandle {
    if (!this.workerDispatch.sendPauseArm) {
      throw new CoreWriteTestSeamNotBoundError('pauseWorkerAt', 'C2');
    }
    const armId = `pause-${++this.armCounter}`;
    const deferred = Promise.withResolvers<WorkerPauseObservation>();
    const gateBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const gateView = new Int32Array(gateBuffer);
    Atomics.store(gateView, 0, 0);
    this.pauseWaiters.set(armId, deferred);
    this.pauseGates.set(armId, gateView);
    this.workerDispatch.sendPauseArm(armId, cutpoint, gateBuffer, target);
    let closed = false;
    const wakeGate = () => {
      const view = this.pauseGates.get(armId);
      if (!view) return;
      this.pauseGates.delete(armId);
      Atomics.store(view, 0, 1);
      Atomics.notify(view, 0);
    };
    return {
      reached: deferred.promise,
      release: () => {
        if (closed) return;
        closed = true;
        this.pauseWaiters.delete(armId);
        wakeGate();
        this.workerDispatch.sendPauseRelease?.(armId);
      },
      disarm: () => {
        if (closed) return;
        closed = true;
        this.pauseWaiters.delete(armId);
        wakeGate();
        this.workerDispatch.sendPauseDisarm?.(armId);
      },
    };
  }

  awaitWorkerExit(hostIncarnation: string): Promise<void> {
    return this.reconciler.awaitWorkerExit(hostIncarnation);
  }
  isHostIsolated(hostIndex: number): boolean {
    return this.reconciler.isHostIsolated(hostIndex);
  }
  observeCoreSnapshot(listener: (read: { readonly queryName: string }) => void): () => void {
    this.#snapshotListeners.add(listener);
    return () => {
      this.#snapshotListeners.delete(listener);
    };
  }
  /** Only the verb crosses the observation boundary, after a successful physical post. */
  notifyCoreSnapshot(queryName: CoreWriteReadQueryName): void {
    if (!this.#snapshotListeners.size) return;
    const observation = Object.freeze({ queryName });
    for (const listener of [...this.#snapshotListeners]) {
      try {
        listener(observation);
      } catch {
        // A posted request must keep its physical flight even if an observer throws.
      }
    }
  }

  observeAck(listener: (ack: CommandFinalAck) => void): () => void {
    this.ackListeners.add(listener);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.ackListeners.delete(listener);
    };
  }

  armKillAfterCommitBeforeReply(target: WorkerSeamTarget): PostCommitKillHandle {
    if (!this.workerDispatch.sendKillArm) {
      throw new CoreWriteTestSeamNotBoundError('armKillAfterCommitBeforeReply', 'C2');
    }
    const armId = `kill-${++this.armCounter}`;
    const deferred = Promise.withResolvers<PostCommitKillObservation>();
    this.killWaiters.set(armId, deferred);
    this.workerDispatch.sendKillArm(armId, target);
    let disarmed = false;
    return {
      killed: deferred.promise,
      disarm: () => {
        if (disarmed) return;
        disarmed = true;
        this.killWaiters.delete(armId);
        this.workerDispatch.sendKillDisarm?.(armId);
      },
    };
  }

  async holdSqliteLock(
    dbPath: string,
    mode: SqliteExternalLockMode = 'immediate'
  ): Promise<SqliteExternalLockHandle> {
    const workerScript = [
      "const { parentPort, workerData } = require('node:worker_threads');",
      "const { createRequire } = require('node:module');",
      'const req = createRequire(workerData.resolveFrom);',
      "const Database = req('better-sqlite3');",
      'const sqlite = new Database(workerData.dbPath);',
      'try {',
      "  sqlite.exec(workerData.mode === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');",
      '  parentPort.postMessage({ ok: true });',
      '} catch (error) {',
      '  try { sqlite.close(); } catch {}',
      "  parentPort.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error), code: error && typeof error === 'object' ? error.code : undefined });",
      '  process.exit(0);',
      '}',
      "parentPort.on('message', (msg) => {",
      "  if (msg === 'release') {",
      "    try { if (sqlite.inTransaction) sqlite.exec('ROLLBACK'); } finally { try { if (sqlite.open) sqlite.close(); } catch {} process.exit(0); }",
      '  }',
      '});',
    ].join('\n');
    const worker = new Worker(workerScript, {
      eval: true,
      workerData: { dbPath, mode, resolveFrom: import.meta.url },
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onMessage = (msg: { ok: boolean; message?: string; code?: string }) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (msg.ok) {
          resolve();
        } else {
          const err = new Error(msg.message ?? 'Failed to acquire external SQLite lock.');
          if (msg.code) (err as Error & { code?: string }).code = msg.code;
          void worker.terminate();
          reject(err);
        }
      };
      const onError = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onExit = (code: number) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`SQLite lock worker exited before acquiring lock (${code}).`));
      };
      const cleanup = () => {
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
      };
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
    });
    let released = false;
    const handle: SqliteExternalLockHandle = {
      dbPath,
      mode,
      release: () => {
        if (released) return;
        released = true;
        this.activeSqliteLocks.delete(handle);
        try {
          if (this.workerDispatch.postLockRelease) {
            this.workerDispatch.postLockRelease(worker);
          } else {
            void worker.terminate();
          }
        } catch {
          void worker.terminate();
        }
        worker.unref();
      },
    };
    this.activeSqliteLocks.add(handle);
    return handle;
  }

  seedNextCommandId(nextId: number | bigint): () => void {
    const numeric = typeof nextId === 'bigint' ? Number(nextId) : nextId;
    if (!Number.isSafeInteger(numeric) || numeric < 0) {
      throw new RangeError(
        `Command id seed must be a non-negative safe integer (received ${String(nextId)}).`
      );
    }
    this.seededCommandId = numeric;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.seededCommandId === numeric) {
        this.seededCommandId = null;
      }
    };
  }

  armDropReplyKeepWorkerAlive(target: WorkerSeamTarget): LostReplyLiveWorkerHandle {
    if (!this.workerDispatch.sendDropReplyArm) {
      throw new CoreWriteTestSeamNotBoundError('armDropReplyKeepWorkerAlive', 'C2');
    }
    const armId = `drop-reply-${++this.armCounter}`;
    const deferred = Promise.withResolvers<LostReplyLiveWorkerObservation>();
    this.dropReplyWaiters.set(armId, deferred);
    this.workerDispatch.sendDropReplyArm(armId, target);
    let disarmed = false;
    return {
      dropped: deferred.promise,
      deliverLateReply: () => {
        if (disarmed) return;
        this.workerDispatch.sendDropReplyDeliver?.(armId);
      },
      disarm: () => {
        if (disarmed) return;
        disarmed = true;
        this.dropReplyWaiters.delete(armId);
        this.workerDispatch.sendDropReplyDisarm?.(armId);
      },
    };
  }

  armFailNextReattach(target?: ReattachFailureTarget): ReattachFailureHandle {
    const entry: ArmedReattachFault = {
      target,
      deferred: Promise.withResolvers<ReattachFailureObservation>(),
      disarmed: false,
    };
    this.armedReattachFaults.push(entry);
    return {
      failed: entry.deferred.promise,
      disarm: () => {
        entry.disarmed = true;
        this.armedReattachFaults = this.armedReattachFaults.filter((item) => item !== entry);
      },
    };
  }

  readbackByOriginalKey(request: ProductReadbackRequest): Promise<CoreWriteReadbackEvidence> {
    // A test inspection answers no operation, so it grants its own read allowance. Descriptors are
    // copied so that the reconciler, not this seam, decides how caller accessors are read.
    return this.reconciler.readbackByOriginalKey(
      Object.defineProperties(
        { deadline: deadlineFromTimeoutMs(5_000) } as ProductReadbackRequest & {
          readonly deadline: AbsoluteMonotonicDeadline;
        },
        Object.getOwnPropertyDescriptors(request)
      )
    );
  }

  /** Releases all active external SQLite locks, wakes any paused worker gates, and resets test-seam state during client shutdown. */
  dispose(): void {
    for (const view of this.pauseGates.values()) {
      Atomics.store(view, 0, 1);
      Atomics.notify(view, 0);
    }
    this.pauseGates.clear();
    for (const lock of [...this.activeSqliteLocks]) lock.release();
    this.ackListeners.clear();
    this.#snapshotListeners.clear();
    this.pauseWaiters.clear();
    this.killWaiters.clear();
    this.dropReplyWaiters.clear();
    this.armedReattachFaults = [];
    this.seededCommandId = null;
  }
}

/** Maximum concurrent ordinary snapshot reads admitted by the client before returning `reader-pool-exhausted`. */
export const CORE_WRITE_READ_CLIENT_MAX_ORDINARY_INFLIGHT = 64;

/**
 * Dedicated off-Main bounded WAL snapshot read worker bridge (W6).
 * Kept outside `control-store-worker-client.ts` so the writer client maintains its single `.postMessage(` site (D1-W11-2).
 */
export class CoreWriteC1ReadWorkerClient {
  private worker: Worker | null = null;
  private stopping = false;
  private nextId = 0;
  private inFlightOrdinaryReads = 0;
  private readonly pending = new Map<
    number,
    {
      resolve: (reply: CoreWriteReadWorkerReply) => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly registered = new Map<string, OpeningGeneration>();

  constructor(
    private readonly postToWorker: (worker: Worker, message: CoreWriteReadWorkerRequest) => void,
    private readonly maxInFlightOrdinaryReads: number = CORE_WRITE_READ_CLIENT_MAX_ORDINARY_INFLIGHT
  ) {}

  private ensureWorker(): Worker {
    if (this.stopping) throw new Error('Bounded read worker is stopping.');
    if (this.worker) return this.worker;
    let worker: Worker;
    if (import.meta.url.endsWith('.ts') && process.env.VITEST === 'true') {
      worker = new Worker(
        pathToFileURL(
          join(
            tmpdir(),
            'nanocore-worker',
            'dist',
            'storage',
            'core-write-c2a-read-worker.bundle.mjs'
          )
        )
      );
    } else if (import.meta.url.endsWith('.ts')) {
      const require = createRequire(import.meta.url);
      const loader = pathToFileURL(require.resolve('tsx/esm/api')).href;
      const entry = new URL('./core-write-c2a-read-worker-entry.ts', import.meta.url).href;
      worker = new Worker(
        `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entry)}); });`,
        { eval: true }
      );
    } else {
      worker = new Worker(new URL('./core-write-c2a-read-worker.bundle.mjs', import.meta.url));
    }
    const failAll = (reason: string) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.stopping = false;
      this.registered.clear();
      const entries = [...this.pending.values()];
      this.pending.clear();
      for (const entry of entries) {
        entry.reject(new Error(reason));
      }
    };
    worker.on('message', (reply: CoreWriteReadWorkerReply) => {
      if (this.worker !== worker) return;
      const entry = this.pending.get(reply.id);
      if (!entry) return;
      this.pending.delete(reply.id);
      entry.resolve(reply);
    });
    const stop = () => {
      if (this.worker !== worker || this.stopping) return;
      this.stopping = true;
      void worker.terminate();
    };
    worker.on('messageerror', stop);
    worker.on('error', stop);
    worker.on('exit', () => failAll('Bounded read worker exited.'));
    this.worker = worker;
    return worker;
  }

  private sendRequest(
    build: (id: number) => CoreWriteReadWorkerRequest,
    deadline?: AbsoluteMonotonicDeadline,
    signal?: AbortSignal
  ): Promise<CoreWriteReadWorkerReply> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Read signal aborted.'));
    }
    const worker = this.ensureWorker();
    const id = ++this.nextId;
    if (deadline && deadline.deadlineMs <= nowMonotonicMs()) {
      return Promise.reject(new Error('Read deadline expired.'));
    }
    // A-6: after post, only this worker's matching reply or its real exit ends the flight.
    // The entry supervises the caller's deadline and signal independently of this promise.
    return new Promise<CoreWriteReadWorkerReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.postToWorker(worker, build(id));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private async ensureRegistered(
    opening: {
      readonly databaseKey: string;
      readonly path: string;
      readonly identity?: string | undefined;
      readonly openingGeneration: OpeningGeneration;
      readonly dataRoot?: string | undefined;
    },
    deadline: AbsoluteMonotonicDeadline,
    signal?: AbortSignal
  ): Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly result: AsyncReadResult<never>;
      }
  > {
    if (this.registered.get(opening.databaseKey) === opening.openingGeneration) {
      return { ok: true };
    }
    let identity = opening.identity;
    if (!identity) {
      const stat = await lstat(opening.path, { bigint: true }).catch(() => undefined);
      if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
        return {
          ok: false,
          result: {
            state: 'unavailable',
            kind: 'recovery-required',
            reason: `Unable to verify physical file identity for ${opening.path}.`,
          },
        };
      }
      identity = `${stat.dev}:${stat.ino}`;
    }
    const reply = await this.sendRequest(
      (id) => ({
        kind: 'read-register-opening',
        id,
        opening: {
          databaseKey: opening.databaseKey,
          path: opening.path,
          identity,
          openingGeneration: opening.openingGeneration,
          ...(opening.dataRoot ? { dataRoot: opening.dataRoot } : {}),
        },
      }),
      deadline,
      signal
    );
    if (
      reply.kind !== 'read-register-opening-ok' ||
      reply.databaseKey !== opening.databaseKey ||
      reply.openingGeneration !== opening.openingGeneration
    )
      return {
        ok: false,
        result: {
          state: 'unavailable',
          kind: 'opening-mismatch',
          reason: 'The read worker did not acknowledge the requested opening.',
        },
      };
    this.registered.set(opening.databaseKey, opening.openingGeneration);
    return { ok: true };
  }

  async readSnapshot<QueryName extends CoreWriteReadQueryName>(
    opening: {
      readonly databaseKey: string;
      readonly path: string;
      readonly identity?: string | undefined;
      readonly openingGeneration: OpeningGeneration;
      readonly dataRoot?: string | undefined;
    },
    request: BoundedSnapshotReadRequest<QueryName>,
    signal?: AbortSignal,
    peers: readonly import('./nanohost-core-reads.js').VerifiedReadOpening[] = [],
    cut?: RetainedReadCut
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>> {
    if (this.inFlightOrdinaryReads >= this.maxInFlightOrdinaryReads) {
      return {
        state: 'unavailable',
        kind: 'reader-pool-exhausted',
        reason: `Bounded read client exceeded max in-flight ordinary reads (${this.maxInFlightOrdinaryReads}).`,
      };
    }
    this.inFlightOrdinaryReads += 1;
    try {
      for (const peerOpening of peers) {
        const peer = await this.ensureRegistered(peerOpening, request.deadline, signal);
        if (!peer.ok) return peer.result;
      }
      const reg = await this.ensureRegistered(opening, request.deadline, signal);
      if (!reg.ok) return reg.result;
      const reply = await this.sendRequest(
        (id) =>
          request.queryName === 'nanohost.capture-gate'
            ? {
                kind: 'read-capture-gate',
                id,
                peers,
                cut,
                request: {
                  commandClass: 'read',
                  databaseKey: request.databaseKey,
                  expectedOpeningGeneration: request.expectedOpeningGeneration,
                  deadline: request.deadline,
                  input: request.params as CoreWriteReadQueryMap['nanohost.capture-gate']['params'],
                },
              }
            : { kind: 'read-snapshot', id, request, peers, cut },
        request.deadline,
        signal
      );
      if (reply.kind !== 'read-snapshot-reply' && reply.kind !== 'read-capture-gate-reply') {
        return {
          state: 'unavailable',
          kind: 'reader-pool-exhausted',
          reason: `Unexpected bounded read worker reply kind: ${reply.kind}.`,
        };
      }
      if (
        request.queryName === 'nanohost.object-blob' &&
        reply.result.state === 'value' &&
        reply.result.value !== null
      ) {
        const blob = reply.result.value as {
          readonly digest: string;
          readonly byteLength: number;
          readonly body: Uint8Array;
        };
        const body = Buffer.isBuffer(blob.body)
          ? blob.body
          : Buffer.from(blob.body.buffer, blob.body.byteOffset, blob.body.byteLength);
        return {
          ...reply.result,
          value: { ...blob, body },
        } as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
      }
      return reply.result as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
    } catch (error) {
      if (signal?.aborted) {
        try {
          logRedactedErrorCause('replaced_error', error);
        } catch {
          // A cause log cannot replace the fixed result.
        }
        return { state: 'unavailable', kind: 'closing', reason: 'Read signal aborted.' };
      }
      if (!hasRemainingTime(request.deadline, nowMonotonicMs())) {
        try {
          logRedactedErrorCause('replaced_error', error);
        } catch {
          // A cause log cannot replace the fixed result.
        }
        return { state: 'unavailable', kind: 'busy-timeout', reason: 'Read deadline expired.' };
      }
      return {
        state: 'unavailable',
        kind: 'recovery-required',
        reason: error instanceof Error ? error.message : 'Bounded read worker failed.',
      };
    } finally {
      this.inFlightOrdinaryReads -= 1;
    }
  }

  /** Dispatches original-key product readback completely off Main using a verified opening (A-P2, A-P5, A5, A6, A21). */
  async readProductReadback(input: {
    readonly opening?:
      | {
          readonly databaseKey: string;
          readonly path: string;
          readonly identity?: string | undefined;
          readonly openingGeneration: OpeningGeneration;
          readonly dataRoot?: string | undefined;
        }
      | undefined;
    readonly databaseKey: string;
    readonly originalKey: CoreWriteOriginalKey;
    readonly inputDigest: string;
    readonly frozenCommand?: unknown;
    readonly expectedProductDigest?: string | undefined;
    readonly writerRealEndObserved: boolean;
    readonly attemptStartedAtMs?: number | undefined;
    readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  }): Promise<CoreWriteReadbackEvidence> {
    try {
      if (input.opening) {
        const reg = await this.ensureRegistered(
          input.opening,
          input.deadline ?? deadlineFromTimeoutMs(5_000)
        );
        if (!reg.ok) {
          return {
            kind: 'still-unknown',
            originalKey: input.originalKey,
            reason: 'reattach-failed',
          };
        }
      }
      const reply = await this.sendRequest(
        (id) => ({
          kind: 'read-product-readback',
          id,
          databaseKey: input.databaseKey,
          originalKey: input.originalKey,
          inputDigest: input.inputDigest,
          ...(input.frozenCommand !== undefined ? { frozenCommand: input.frozenCommand } : {}),
          ...(input.expectedProductDigest !== undefined
            ? { expectedProductDigest: input.expectedProductDigest }
            : {}),
          writerRealEndObserved: input.writerRealEndObserved,
          ...(input.attemptStartedAtMs !== undefined
            ? { attemptStartedAtMs: input.attemptStartedAtMs }
            : {}),
        }),
        input.deadline
      );
      if (reply.kind !== 'read-product-readback-reply') {
        return {
          kind: 'still-unknown',
          originalKey: input.originalKey,
          reason: 'incomplete-history',
        };
      }
      return reply.evidence;
    } catch {
      return {
        kind: 'still-unknown',
        originalKey: input.originalKey,
        reason: 'incomplete-history',
      };
    }
  }

  /** The Worker handles requests serially: the generation-bound unregister is the drain barrier. */
  async drainAndUnregisterOpening(
    databaseKey: string,
    openingGeneration: OpeningGeneration
  ): Promise<void> {
    if (!this.worker) {
      if (this.registered.get(databaseKey) === openingGeneration) {
        this.registered.delete(databaseKey);
      }
      return;
    }
    try {
      await this.sendRequest((id) => ({
        kind: 'read-unregister-opening',
        id,
        databaseKey,
        openingGeneration,
      }));
    } catch {
      // Read worker exited or closed concurrently; registration is cleared below.
    } finally {
      if (this.registered.get(databaseKey) === openingGeneration) {
        this.registered.delete(databaseKey);
      }
    }
  }

  async shutdown(): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    this.stopping = true;
    try {
      const id = ++this.nextId;
      await Promise.race([
        new Promise<void>((resolve) => {
          this.pending.set(id, {
            resolve: () => resolve(),
            reject: () => resolve(),
          });
          try {
            this.postToWorker(worker, {
              kind: 'read-shutdown',
              id,
            } satisfies CoreWriteReadWorkerRequest);
          } catch {
            this.pending.delete(id);
            resolve();
          }
        }),
        new Promise<void>((resolve) => {
          const timer = scheduleMonotonicTimer(resolve, 1_000);
          timer.unref?.();
        }),
      ]);
    } finally {
      await worker.terminate();
    }
  }
}
