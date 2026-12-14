import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import type {
  CoreWriteReadWorkerReply,
  CoreWriteReadWorkerRequest,
} from './core-write-c2a-read-worker.js';
import type { FrozenCoreWriteCommand } from './core-write-command.js';
import {
  type CommandFinalAck,
  type DecisionCellRef,
  type MultiStageDecisionPlan,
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
  CaptureGateReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
} from './core-write-reads.js';
import {
  CoreWriteTestSeamNotBoundError,
  type CoreWriteTestSeams,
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
} from './core-write-time.js';

/** Product readback delegate invoked by C1 off Main via the bounded read worker (W8, A5, A6, A21, 01:15Z SUP-ANSWER). */
export type ProductReadbackRouteExecutor = (input: {
  readonly databaseKey: string;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly originalCommand: FrozenCoreWriteCommand | null;
  readonly expectedProductDigest?: string | undefined;
  readonly workerRealExitObserved: boolean;
}) => Promise<CoreWriteReadbackEvidence>;

/** Host observation callbacks supplied by `ControlStoreWorkerClient` to `CoreWriteC1Reconciler`. */
export interface C1HostReconciliationHooks {
  readonly listPossiblyDeliveredCommandIds: (hostIndex: number) => readonly string[];
  readonly getHostIncarnation: (hostIndex: number) => string;
  readonly isHostExited: (hostIncarnation: string) => boolean;
  readonly awaitHostExit: (hostIncarnation: string) => Promise<void>;
  readonly hostIndexForDatabase: (databaseKey: string) => number | undefined;
  readonly executeProductReadback?: ProductReadbackRouteExecutor | undefined;
}

function originalKeySignature(databaseKey: string, originalKey: CoreWriteOriginalKey): string {
  return `${databaseKey}\0${originalKey.kind}\0${originalKey.scope}\0${originalKey.key}`;
}

function originalKeyDigestSignature(
  databaseKey: string,
  originalKey: CoreWriteOriginalKey,
  inputDigest: string
): string {
  return `${originalKeySignature(databaseKey, originalKey)}\0${inputDigest}`;
}

function extractAdmissionSpecFromFrozen(command: FrozenCoreWriteCommand | null): unknown {
  if (!command || command.operation !== 'core-journal') return undefined;
  const payload = command.payload as Record<string, unknown> | null | undefined;
  const input = payload?.input as Record<string, unknown> | null | undefined;
  if (!input || input.kind !== 'host-desired-objects') return undefined;
  const mutation = input.mutation as Record<string, unknown> | null | undefined;
  if (!mutation || mutation.kind !== 'upsert') return undefined;
  const obj = mutation.object as Record<string, unknown> | null | undefined;
  return obj?.spec;
}

function ackIdentityKey(ack: CommandFinalAck): string {
  return `${ack.hostIncarnation}\0${ack.commandId}\0${ack.operation}\0${ack.originalKey.kind}\0${ack.originalKey.scope}\0${ack.originalKey.key}`;
}

/**
 * Main-side W8 lost-ACK reconciler owned by Lane C1 (D1-W8, 01:15Z SUP-ANSWER).
 * - Isolates hosts immediately on lost reply or live-worker timeout (stopping conflicting posts).
 * - Never frees business holds or claims `proved-not-committed` before observing real worker exit.
 * - Retains original frozen commands keyed by `(databaseKey, originalKey)` so C1 routes them to
 *   C2b's product readback query (which recomputes product digests rather than comparing `frozen.inputDigest`).
 * - Deduplicates late valid ACKs so each settles at most once.
 */
export class CoreWriteC1Reconciler implements CoreWriteLostAckReconciler {
  private readonly isolatedHosts = new Map<number, IsolatedHostRecord>();
  private readonly reattachFailedHosts = new Set<number>();
  private readonly settledLateAcks = new Set<string>();
  private readonly retainedCommands = new Map<string, FrozenCoreWriteCommand>();
  private readonly retainedCommandsByDigest = new Map<string, FrozenCoreWriteCommand>();
  private readonly retainedDigestsByKey = new Map<string, Set<string>>();
  /** Bounded string-only metadata for settled commands (zero command payload retention; cleared on close — A5, A18). */
  private readonly settledMetadataByKey = new Map<
    string,
    {
      readonly databaseKey: string;
      readonly inputDigest: string;
      readonly expectedProductDigest?: string | undefined;
    }
  >();
  private productReadbackExecutor: ProductReadbackRouteExecutor | undefined;

  constructor(private readonly hooks: C1HostReconciliationHooks) {
    this.productReadbackExecutor = hooks.executeProductReadback;
  }

  /** Wires or replaces the product readback router (used when C2a/C2b worker readback queries attach). */
  setProductReadbackExecutor(executor: ProductReadbackRouteExecutor | undefined): void {
    this.productReadbackExecutor = executor;
  }

  /** Retains the original frozen command so C1 can route it to C2b product readback on W8 loss (01:15Z SUP-ANSWER). */
  retainFrozenCommand(command: FrozenCoreWriteCommand): void {
    const keySig = originalKeySignature(command.databaseKey, command.originalKey);
    const digestSig = originalKeyDigestSignature(
      command.databaseKey,
      command.originalKey,
      command.inputDigest
    );
    this.retainedCommands.set(keySig, command);
    this.retainedCommandsByDigest.set(digestSig, command);
    let digests = this.retainedDigestsByKey.get(keySig);
    if (!digests) {
      digests = new Set();
      this.retainedDigestsByKey.set(keySig, digests);
    }
    digests.add(digestSig);
  }

  /** Releases retained command payloads from EVERY index once settled and records bounded digest metadata (A5, A18). */
  releaseRetainedCommand(
    databaseKey: string,
    originalKey: CoreWriteOriginalKey,
    settled?: { readonly inputDigest: string; readonly committed: boolean }
  ): void {
    const keySig = originalKeySignature(databaseKey, originalKey);
    const existing = this.retainedCommands.get(keySig);
    if (settled?.committed && existing) {
      const spec = extractAdmissionSpecFromFrozen(existing);
      const expectedProductDigest = spec !== undefined ? sha256CanonicalJson(spec) : undefined;
      this.settledMetadataByKey.set(keySig, {
        databaseKey,
        inputDigest: settled.inputDigest,
        ...(expectedProductDigest !== undefined ? { expectedProductDigest } : {}),
      });
    }
    this.retainedCommands.delete(keySig);
    const digests = this.retainedDigestsByKey.get(keySig);
    if (digests) {
      for (const digestSig of digests) {
        this.retainedCommandsByDigest.delete(digestSig);
      }
      this.retainedDigestsByKey.delete(keySig);
    }
  }

  /** Releases all retained commands and bounded settled metadata owned by a closed database (A18). */
  releaseDatabase(databaseKey: string): void {
    const prefix = `${databaseKey}\0`;
    for (const keySig of [...this.retainedCommands.keys()]) {
      if (keySig.startsWith(prefix)) {
        this.retainedCommands.delete(keySig);
      }
    }
    for (const [keySig, digests] of [...this.retainedDigestsByKey.entries()]) {
      if (keySig.startsWith(prefix)) {
        for (const digestSig of digests) {
          this.retainedCommandsByDigest.delete(digestSig);
        }
        this.retainedDigestsByKey.delete(keySig);
      }
    }
    for (const digestSig of [...this.retainedCommandsByDigest.keys()]) {
      if (digestSig.startsWith(prefix)) {
        this.retainedCommandsByDigest.delete(digestSig);
      }
    }
    for (const [keySig, meta] of [...this.settledMetadataByKey.entries()]) {
      if (meta.databaseKey === databaseKey) {
        this.settledMetadataByKey.delete(keySig);
      }
    }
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

  async readbackByOriginalKey(input: {
    readonly databaseKey: string;
    readonly originalKey: CoreWriteOriginalKey;
    readonly inputDigest: string;
  }): Promise<CoreWriteReadbackEvidence> {
    const hostIndex = this.hooks.hostIndexForDatabase(input.databaseKey);
    if (hostIndex !== undefined) {
      if (this.reattachFailedHosts.has(hostIndex)) {
        return {
          kind: 'still-unknown',
          originalKey: input.originalKey,
          reason: 'reattach-failed',
        };
      }
      const isolated = this.isolatedHosts.get(hostIndex);
      if (isolated && !this.hooks.isHostExited(isolated.hostIncarnation)) {
        return {
          kind: 'still-unknown',
          originalKey: input.originalKey,
          reason: 'worker-alive',
        };
      }
    }
    const keySig = originalKeySignature(input.databaseKey, input.originalKey);
    const digestSig = originalKeyDigestSignature(
      input.databaseKey,
      input.originalKey,
      input.inputDigest
    );
    // Class 2 / A5 + Class 4 / A6: Never fall back across different input digests; always execute readback off Main.
    const exactCommand = this.retainedCommandsByDigest.get(digestSig) ?? null;
    const settledMeta = this.settledMetadataByKey.get(keySig);
    const spec = extractAdmissionSpecFromFrozen(exactCommand);
    const expectedProductDigest =
      spec !== undefined
        ? sha256CanonicalJson(spec)
        : settledMeta && settledMeta.inputDigest === input.inputDigest
          ? settledMeta.expectedProductDigest
          : undefined;
    const isolated = hostIndex !== undefined ? this.isolatedHosts.get(hostIndex) : undefined;
    const workerRealExitObserved =
      isolated === undefined ? true : this.hooks.isHostExited(isolated.hostIncarnation);
    if (!this.productReadbackExecutor) {
      return {
        kind: 'still-unknown',
        originalKey: input.originalKey,
        reason: 'incomplete-history',
      };
    }
    const evidence = await this.productReadbackExecutor({
      databaseKey: input.databaseKey,
      originalKey: input.originalKey,
      inputDigest: input.inputDigest,
      originalCommand: exactCommand,
      ...(expectedProductDigest !== undefined ? { expectedProductDigest } : {}),
      workerRealExitObserved,
    });
    // W8: missing row cannot be `proved-not-committed` unless real worker exit was observed.
    if (evidence.kind === 'proved-not-committed' && !workerRealExitObserved) {
      return {
        kind: 'still-unknown',
        originalKey: input.originalKey,
        reason: 'worker-alive',
      };
    }
    return evidence;
  }

  settleLateAckOnce(ack: CommandFinalAck): boolean {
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
    this.settledLateAcks.clear();
    this.retainedCommands.clear();
    this.retainedCommandsByDigest.clear();
    this.retainedDigestsByKey.clear();
    this.settledMetadataByKey.clear();
  }
}

/**
 * Main-thread connectionId -> active decision cells registry (A1, D1-W5, D1-W7).
 * C1 registers each Host-authority command's decision cell before posting; C3 calls `revokeConnectionCommands`
 * synchronously on transport session revocation to race W4 for every undecided command.
 */
export class CoreWriteC1ConnectionRegistry {
  private readonly byConnection = new Map<string, Set<DecisionCellRef | MultiStageDecisionPlan>>();
  private readonly revokedConnections = new Set<string>();

  isRevoked(connectionId: string): boolean {
    return this.revokedConnections.has(connectionId);
  }

  register(connectionId: string, cell: DecisionCellRef | MultiStageDecisionPlan): () => void {
    if (this.revokedConnections.has(connectionId)) {
      if ('stages' in cell) {
        tryMainRevokeStagePlan(cell);
      } else {
        tryMainRevoke(cell);
      }
      return () => {};
    }
    let set = this.byConnection.get(connectionId);
    if (!set) {
      set = new Set();
      this.byConnection.set(connectionId, set);
    }
    set.add(cell);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = this.byConnection.get(connectionId);
      if (!current) return;
      current.delete(cell);
      if (current.size === 0) this.byConnection.delete(connectionId);
    };
  }

  revoke(connectionId: string): number {
    this.revokedConnections.add(connectionId);
    const set = this.byConnection.get(connectionId);
    if (!set || set.size === 0) return 0;
    let revokedCount = 0;
    for (const target of set) {
      if ('stages' in target) {
        const res = tryMainRevokeStagePlan(target);
        if (res.revokedStages.length > 0) revokedCount += 1;
      } else {
        const res = tryMainRevoke(target);
        if (res.revoked) revokedCount += 1;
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
    const sqlite = new Database(dbPath);
    try {
      sqlite.exec(mode === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
    } catch (error) {
      sqlite.close();
      throw error;
    }
    let released = false;
    const handle: SqliteExternalLockHandle = {
      dbPath,
      mode,
      release: () => {
        if (released) return;
        released = true;
        this.activeSqliteLocks.delete(handle);
        try {
          if (sqlite.inTransaction) sqlite.exec('ROLLBACK');
        } finally {
          if (sqlite.open) sqlite.close();
        }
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
    return this.reconciler.readbackByOriginalKey(request);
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
    this.pauseWaiters.clear();
    this.killWaiters.clear();
    this.dropReplyWaiters.clear();
    this.armedReattachFaults = [];
    this.seededCommandId = null;
  }
}

/**
 * Dedicated off-Main bounded WAL snapshot read worker bridge (W6).
 * Kept outside `control-store-worker-client.ts` so the writer client maintains its single `.postMessage(` site (D1-W11-2).
 */
export class CoreWriteC1ReadWorkerClient {
  private worker: Worker | null = null;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    {
      resolve: (reply: CoreWriteReadWorkerReply) => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly registered = new Map<string, OpeningGeneration>();

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    let worker: Worker;
    if (import.meta.url.endsWith('.ts') && process.env.VITEST === 'true') {
      worker = new Worker(
        pathToFileURL(
          join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'core-write-c2a-read-worker.js')
        )
      );
    } else if (import.meta.url.endsWith('.ts')) {
      const require = createRequire(import.meta.url);
      const loader = pathToFileURL(require.resolve('tsx/esm/api')).href;
      const entry = new URL('./core-write-c2a-read-worker.ts', import.meta.url).href;
      worker = new Worker(
        `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entry)}); });`,
        { eval: true }
      );
    } else {
      worker = new Worker(new URL('./core-write-c2a-read-worker.js', import.meta.url));
    }
    const failAll = (reason: string) => {
      if (this.worker === worker) {
        this.worker = null;
      }
      this.registered.clear();
      const entries = [...this.pending.values()];
      this.pending.clear();
      for (const entry of entries) {
        entry.reject(new Error(reason));
      }
    };
    worker.on('message', (reply: CoreWriteReadWorkerReply) => {
      const entry = this.pending.get(reply.id);
      if (!entry) return;
      this.pending.delete(reply.id);
      entry.resolve(reply);
    });
    worker.on('messageerror', () => failAll('Bounded read worker messageerror.'));
    worker.on('error', (error) =>
      failAll(error instanceof Error ? error.message : 'Bounded read worker error.')
    );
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
    return new Promise<CoreWriteReadWorkerReply>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };
      const finishResolve = (reply: CoreWriteReadWorkerReply) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(reply);
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      if (deadline !== undefined) {
        const remaining = Math.max(0, Math.ceil(deadline.deadlineMs - nowMonotonicMs()));
        if (remaining <= 0) {
          finishReject(new Error('Read deadline expired.'));
          return;
        }
        timer = setTimeout(() => {
          this.pending.delete(id);
          finishReject(new Error('Read deadline expired.'));
        }, remaining);
        timer.unref?.();
      }
      if (signal) {
        onAbort = () => {
          this.pending.delete(id);
          finishReject(new Error('Read signal aborted.'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(id, { resolve: finishResolve, reject: finishReject });
      try {
        worker.postMessage(build(id));
      } catch (error) {
        this.pending.delete(id);
        finishReject(error instanceof Error ? error : new Error('Failed to post to read worker.'));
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
      const stat = lstatSync(opening.path, { bigint: true, throwIfNoEntry: false });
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
    await this.sendRequest(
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
    signal?: AbortSignal
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>> {
    try {
      const reg = await this.ensureRegistered(opening, request.deadline, signal);
      if (!reg.ok) return reg.result;
      const reply = await this.sendRequest(
        (id) => ({
          kind: 'read-snapshot',
          id,
          request,
        }),
        request.deadline,
        signal
      );
      if (reply.kind !== 'read-snapshot-reply') {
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
        return { state: 'unavailable', kind: 'closing', reason: 'Read signal aborted.' };
      }
      if (!hasRemainingTime(request.deadline, nowMonotonicMs())) {
        return { state: 'unavailable', kind: 'busy-timeout', reason: 'Read deadline expired.' };
      }
      return {
        state: 'unavailable',
        kind: 'recovery-required',
        reason: error instanceof Error ? error.message : 'Bounded read worker failed.',
      };
    }
  }

  /** Dispatches a bounded capture-gate read to the dedicated off-Main read worker (Class 4 / A15). */
  async readCaptureGate(
    opening: {
      readonly databaseKey: string;
      readonly path: string;
      readonly identity?: string | undefined;
      readonly openingGeneration: OpeningGeneration;
      readonly dataRoot?: string | undefined;
    },
    request: CaptureGateReadRequest,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap['nanohost.capture-gate']['result']>> {
    try {
      const reg = await this.ensureRegistered(opening, request.deadline, signal);
      if (!reg.ok) return reg.result;
      const reply = await this.sendRequest(
        (id) => ({
          kind: 'read-capture-gate',
          id,
          request,
        }),
        request.deadline,
        signal
      );
      if (reply.kind !== 'read-capture-gate-reply') {
        return {
          state: 'unavailable',
          kind: 'reader-pool-exhausted',
          reason: `Unexpected bounded read worker reply kind: ${reply.kind}.`,
        };
      }
      return reply.result;
    } catch (error) {
      if (signal?.aborted) {
        return {
          state: 'unavailable',
          kind: 'closing',
          reason: 'Capture-gate read signal aborted.',
        };
      }
      if (!hasRemainingTime(request.deadline, nowMonotonicMs())) {
        return {
          state: 'unavailable',
          kind: 'busy-timeout',
          reason: 'Capture-gate read deadline expired.',
        };
      }
      return {
        state: 'unavailable',
        kind: 'recovery-required',
        reason: error instanceof Error ? error.message : 'Bounded capture-gate read failed.',
      };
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

  /** Marks an opening closing on the read worker, drains queued reads, and unregisters that generation (Class 6 / A11). */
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
        kind: 'read-drain',
        id,
        databaseKey,
      }));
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
    this.worker = null;
    this.registered.clear();
    try {
      const id = ++this.nextId;
      await Promise.race([
        new Promise<void>((resolve) => {
          this.pending.set(id, {
            resolve: () => resolve(),
            reject: () => resolve(),
          });
          try {
            worker.postMessage({ kind: 'read-shutdown', id } satisfies CoreWriteReadWorkerRequest);
          } catch {
            this.pending.delete(id);
            resolve();
          }
        }),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000);
          timer.unref?.();
        }),
      ]);
    } finally {
      this.pending.clear();
      await worker.terminate().catch(() => undefined);
    }
  }
}
