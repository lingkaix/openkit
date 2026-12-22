import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { CoreOwnerModuleId } from '@openkit/protocol';
import { assertScopeAdmitted } from '../bootstrap/readiness.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  deserializeStorageError,
  type OperationRefusalMapper,
  type SerializedStorageError,
  type StorageReadOperationToken,
  type StorageScope,
  type StorageWriteIdempotency,
  type StorageWriteOperationToken,
  type SyncValue,
} from './core-write-operation-table.js';
import {
  type AbsoluteMonotonicDeadline,
  cancelMonotonicTimer,
  deadlineFromTimeoutMs,
  hasRemainingTime,
  remainingTimeMs,
  scheduleMonotonicTimer,
} from './core-write-time.js';
import type { StorageWorkerReply, StorageWorkerRequest } from './storage-worker.js';

/**
 * Tells the operator which check found stored records that cannot be used. The caller only learns
 * that recovery is required. The names come from a closed set and hold no stored content.
 */
function reportStoredDamage(error: SerializedStorageError): void {
  if (error.kind === 'OperationRefusal' && error.code === 'recovery_required') {
    const { owner, check, stage } = error.diagnostic ?? {};
    console.warn('Storage operation needs recovery.', {
      operation: error.operation,
      owner,
      check,
      stage,
    });
  }
}

/** Default bounded wait timeout applied when callers omit `timeoutMs` (CR-STORAGE-INV-1222 #6). */
export const DEFAULT_STORAGE_CALL_TIMEOUT_MS = 30_000;

/**
 * Target SQLite database identity passed to `CoreStorageClient.openDb` / `write` / `read`.
 * Versioned `workspace` targets carry a positive monotonic `generation`; unversioned scopes carry
 * no generation counter (CR-STORAGE-INV-1222 #1).
 */
export type StorageDbTarget<TScope extends StorageScope = StorageScope> = TScope extends 'workspace'
  ? {
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: 'workspace';
      readonly generation: number;
    }
  : {
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: Exclude<TScope, 'workspace'>;
      readonly generation?: undefined;
    };

/** Per-call options for `CoreStorageClient.write`. */
export interface CoreStorageWriteOptions {
  readonly idempotency?: StorageWriteIdempotency | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Per-call options for `CoreStorageClient.read`. */
export interface CoreStorageReadOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Options for `CoreStorageClient.withDatabaseHold`. */
export interface DatabaseHoldOptions {
  readonly closeAndCheckpoint?: boolean | undefined;
  /**
   * When `closeAndCheckpoint` is true, waiting pre-hold admissions are invalidated by default so
   * stale targets cannot resume after a generation switch. Pass `preserveSelection: true` ONLY for
   * a read-only checkpoint hold guaranteed not to alter active generation selection.
   */
  readonly preserveSelection?: boolean | undefined;
  /** Authoritative next generation announced on the worker queue before releasing the hold. */
  readonly nextGeneration?: number | null | undefined;
  /** Optional callback returning the newly selected generation after `fn` finishes. */
  readonly selectNextGeneration?: (() => number | null | undefined) | undefined;
}

/** Options for `CoreStorageClient.shutdown`. */
export interface CoreStorageShutdownOptions {
  /** Wait for in-flight operations to drain before issuing a verified clean close. */
  readonly drain?: boolean | undefined;
  /** Bounded wait for drain + clean close (defaults to 5_000 ms). */
  readonly drainTimeoutMs?: number | undefined;
}

interface PendingCall {
  readonly kind: StorageWorkerRequest['kind'];
  readonly mutating: boolean;
  readonly resolve: (reply: Extract<StorageWorkerReply, { ok: true }>) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

interface WorkerSlot {
  readonly worker: Worker;
  readonly pending: Map<number, PendingCall>;
}

const mapOperationRefusal: OperationRefusalMapper = (wire) => {
  if (wire.code === 'idempotency_key_conflict') {
    return new IdempotencyKeyConflictError();
  }
  return new OperationError(wire.code, wire.message, wire.status);
};

function assertValidTarget(target: StorageDbTarget): void {
  if (!target.dbKey || !target.dbPath) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  if (target.scope === 'workspace') {
    if (!Number.isSafeInteger(target.generation) || target.generation < 1) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
  } else if (target.generation !== undefined) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
}

/**
 * Refuses every use of a database that the start or a later check holds. A held file can still pass
 * the checks of an open, so the hold itself decides, for a direct target as for a list of targets.
 */
function assertTargetNotHeld(dataRoot: string, target: StorageDbTarget): void {
  if (target.scope === 'nanohost') {
    assertScopeAdmitted(dataRoot, 'extension', 'nanohost');
    return;
  }
  const [kind, id] = target.dbKey.split(':') as [string, string | undefined];
  if (id === undefined) return;
  assertScopeAdmitted(dataRoot, kind === 'user' ? 'user' : 'workspace', id);
}

/**
 * Single Main-thread client for the generic off-Main SQLite worker transport.
 *
 * Guarantees (CR-STORAGE-INV-1222 #1–#6):
 * - 100% of SQLite writes and reads execute off the NanoCore Main loop (p99 <= 20 ms, p99.9 <= 50 ms)
 *   through ONE generic typed wire envelope (`open`, `close`, `write`, `read`).
 * - Worker is bound to canonical `dataRoot`; selection-changing holds invalidate pre-hold waiting
 *   admissions rather than retargeting stale work (`A-STO-15/18`, `S-A1`).
 * - All waits are bounded by a monotonic deadline; any unanswered posted write whose worker dies,
 *   errors, stops, or times out rejects as typed `commit: 'unknown'`, never `not-committed`.
 * - Normal close drains in worker FIFO order and verifies clean WAL-free at-rest state.
 */
export class CoreStorageClient {
  private activeWorker: WorkerSlot | undefined;
  private nextId = 1;
  private closed = false;
  private readonly holds = new Map<string, Promise<void>>();
  private readonly selectionEpochs = new Map<string, number>();
  private readonly turnStreamReaders = new Map<string, Set<() => void>>();

  constructor(
    public readonly dataRoot: string,
    private readonly spawnWorker: (dataRoot: string) => Worker = spawnStorageWorker
  ) {}

  /** Opens and admits an existing SQLite database handle on the off-Main worker thread. */
  async openDb(
    target: StorageDbTarget,
    options: {
      readonly signal?: AbortSignal | undefined;
      readonly timeoutMs?: number | undefined;
    } = {}
  ): Promise<void> {
    assertValidTarget(target);
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    const startEpoch = this.selectionEpochs.get(target.dbKey) ?? 0;
    this.assertPreSendAvailable(options.signal, deadline);
    await this.waitForHoldBounded(target.dbKey, deadline, options.signal);
    this.assertSelectionEpochUnchanged(target.dbKey, startEpoch);
    assertTargetNotHeld(this.dataRoot, target);
    this.assertPreSendAvailable(options.signal, deadline);
    await this.send(
      {
        id: this.allocateId(),
        kind: 'open',
        dbKey: target.dbKey,
        dbPath: target.dbPath,
        scope: target.scope,
        ...(target.generation !== undefined ? { generation: target.generation } : {}),
      },
      { mutating: false, deadline, signal: options.signal }
    );
  }

  /**
   * Closes one SQLite database handle (or `'*'` for all open handles) in worker queue order.
   * Defaults to verified clean close (`checkpoint: true` -> WAL/SHM absent at rest).
   */
  async closeDb(
    dbKey: string,
    options: {
      readonly checkpoint?: boolean | undefined;
      readonly nextGeneration?: number | null | undefined;
      readonly timeoutMs?: number | undefined;
    } = {}
  ): Promise<void> {
    if (!this.activeWorker) {
      if (options.nextGeneration !== undefined) {
        this.bumpSelectionEpoch(dbKey);
      }
      return;
    }
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    await this.send(
      {
        id: this.allocateId(),
        kind: 'close',
        dbKey,
        checkpoint: options.checkpoint !== false,
        ...(options.nextGeneration !== undefined ? { nextGeneration: options.nextGeneration } : {}),
      },
      { mutating: false, deadline, allowWhileClosed: this.closed }
    );
  }

  /**
   * Executes one typed registered write transaction off the Main loop and returns the committed
   * result. The operation token binds owner, allowed scope family, payload, and synchronous result.
   */
  async write<
    TOp extends string,
    TOwner extends CoreOwnerModuleId,
    TScope extends StorageScope,
    TPayload,
    TResult,
  >(
    target: StorageDbTarget<TScope>,
    operation: StorageWriteOperationToken<TOp, TOwner, TScope, TPayload, TResult>,
    payload: TPayload,
    options: CoreStorageWriteOptions = {}
  ): Promise<{ readonly replayed: boolean; readonly value: SyncValue<TResult> }> {
    assertValidTarget(target);
    if (!(operation.families as readonly StorageScope[]).includes(target.scope)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    const startEpoch = this.selectionEpochs.get(target.dbKey) ?? 0;
    this.assertPreSendAvailable(options.signal, deadline);
    await this.waitForHoldBounded(target.dbKey, deadline, options.signal);
    this.assertSelectionEpochUnchanged(target.dbKey, startEpoch);
    assertTargetNotHeld(this.dataRoot, target);
    this.assertPreSendAvailable(options.signal, deadline);

    const reply = await this.send(
      {
        id: this.allocateId(),
        kind: 'write',
        dbKey: target.dbKey,
        dbPath: target.dbPath,
        scope: target.scope,
        ...(target.generation !== undefined ? { generation: target.generation } : {}),
        op: operation.op,
        payload,
        ...(options.idempotency ? { idempotency: options.idempotency } : {}),
        deadlineAtMs: deadline.deadlineMs,
        originBudgetMs: deadline.originBudgetMs,
      },
      { mutating: true, deadline, signal: options.signal }
    );
    return {
      replayed: reply.replayed === true,
      value: reply.value as SyncValue<TResult>,
    };
  }

  /**
   * Executes one typed registered bounded read transaction off the Main loop.
   * Respects active database holds and binds selected path, scope, and generation.
   */
  async read<
    TOp extends string,
    TOwner extends CoreOwnerModuleId,
    TScope extends StorageScope,
    TPayload,
    TResult,
  >(
    target: StorageDbTarget<TScope>,
    operation: StorageReadOperationToken<TOp, TOwner, TScope, TPayload, TResult>,
    payload: TPayload,
    options: CoreStorageReadOptions = {}
  ): Promise<SyncValue<TResult>> {
    assertValidTarget(target);
    if (!(operation.families as readonly StorageScope[]).includes(target.scope)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    const startEpoch = this.selectionEpochs.get(target.dbKey) ?? 0;
    this.assertPreSendAvailable(options.signal, deadline);
    await this.waitForHoldBounded(target.dbKey, deadline, options.signal);
    this.assertSelectionEpochUnchanged(target.dbKey, startEpoch);
    assertTargetNotHeld(this.dataRoot, target);
    this.assertPreSendAvailable(options.signal, deadline);

    const reply = await this.send(
      {
        id: this.allocateId(),
        kind: 'read',
        dbKey: target.dbKey,
        dbPath: target.dbPath,
        scope: target.scope,
        ...(target.generation !== undefined ? { generation: target.generation } : {}),
        op: operation.op,
        payload,
        deadlineAtMs: deadline.deadlineMs,
        originBudgetMs: deadline.originBudgetMs,
      },
      { mutating: false, deadline, signal: options.signal }
    );
    return reply.value as SyncValue<TResult>;
  }

  /**
   * Acquires an exclusive Main-side hold on `dbKey` blocking all opens, writes, and reads while
   * draining, checkpointing, and closing the worker handle before running `fn`.
   *
   * Any `closeAndCheckpoint` hold invalidates pre-hold waiting admissions by default so stale
   * targets are refused instead of silently retargeted or reopening retired generations.
   */
  async withDatabaseHold<T>(
    dbKey: string,
    fn: () => Promise<T>,
    options: DatabaseHoldOptions = {}
  ): Promise<T> {
    const previous = this.holds.get(dbKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((res) => {
      release = res;
    });
    const chained = previous.then(() => current);
    this.holds.set(dbKey, chained);
    await previous;
    const invalidatesSelection =
      options.nextGeneration !== undefined ||
      options.selectNextGeneration !== undefined ||
      (options.closeAndCheckpoint === true && options.preserveSelection !== true);
    try {
      if (options.closeAndCheckpoint) {
        await this.closeDb(dbKey, {
          checkpoint: true,
          ...(options.nextGeneration !== undefined
            ? { nextGeneration: options.nextGeneration }
            : {}),
        });
      }
      const result = await fn();
      const postGeneration = options.selectNextGeneration?.();
      if (postGeneration !== undefined) {
        await this.closeDb(dbKey, { checkpoint: true, nextGeneration: postGeneration });
      }
      if (invalidatesSelection) {
        this.bumpSelectionEpoch(dbKey);
      }
      return result;
    } finally {
      release();
      if (this.holds.get(dbKey) === chained) {
        this.holds.delete(dbKey);
      }
    }
  }

  /**
   * Shuts down the off-Main worker thread (CR-STORAGE-INV-1222 #1, #6, B3).
   *
   * - Stops new admissions immediately.
   * - When `drain: true` and calls remain in flight, waits up to `drainTimeoutMs`. If calls still
   *   remain, reports failed drain explicitly rather than resolving as a clean shutdown.
   * - When idle, issues a verified clean `close` for all open handles; any close failure surfaces
   *   explicitly on both default and drained shutdowns (never suppressed, never deleting sidecars).
   * - Any unanswered already-posted mutating call at termination rejects as typed `commit: 'unknown'`,
   *   never `not-committed` (`A-FLT-59`, `A-STO-17`).
   */
  async shutdown(options: CoreStorageShutdownOptions = {}): Promise<void> {
    this.closed = true;
    const slot = this.activeWorker;
    if (!slot) return;

    const drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
    let shutdownError: unknown;

    if (options.drain === true && slot.pending.size > 0) {
      await this.waitForPendingDrain(slot, drainTimeoutMs);
    }

    if (slot.pending.size > 0) {
      shutdownError = new ControlStoreWorkerError('busy', 'unknown');
    } else if (this.activeWorker === slot) {
      try {
        await this.closeDb('*', { checkpoint: true, timeoutMs: drainTimeoutMs });
      } catch (error) {
        shutdownError = error;
      }
    }

    if (this.activeWorker === slot) {
      this.activeWorker = undefined;
    }
    this.settleWorkerPending(slot.pending);
    try {
      await slot.worker.terminate();
    } catch {
      // Ignore already-terminated worker.
    }
    if (shutdownError !== undefined) {
      throw shutdownError;
    }
  }

  /**
   * Calls `wake` after each committed write that added events to one Turn's stream, whichever
   * module wrote it. It carries no content and no authority: the reader reads what is stored.
   *
   * @returns Function that ends the subscription.
   */
  onTurnStreamGrowth(turnId: string, wake: () => void): () => void {
    const readers = this.turnStreamReaders.get(turnId) ?? new Set();
    readers.add(wake);
    this.turnStreamReaders.set(turnId, readers);
    return () => {
      readers.delete(wake);
      if (readers.size === 0 && this.turnStreamReaders.get(turnId) === readers) {
        this.turnStreamReaders.delete(turnId);
      }
    };
  }

  private wakeTurnStreamReaders(turnIds: Iterable<string>): void {
    for (const turnId of turnIds) {
      for (const wake of [...(this.turnStreamReaders.get(turnId) ?? [])]) wake();
    }
  }

  private bumpSelectionEpoch(dbKey: string): void {
    this.selectionEpochs.set(dbKey, (this.selectionEpochs.get(dbKey) ?? 0) + 1);
  }

  private assertSelectionEpochUnchanged(dbKey: string, startEpoch: number): void {
    if ((this.selectionEpochs.get(dbKey) ?? 0) !== startEpoch) {
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
  }

  private waitForPendingDrain(slot: WorkerSlot, timeoutMs: number): Promise<void> {
    if (slot.pending.size === 0) return Promise.resolve();
    return new Promise((resolveDrain) => {
      const started = deadlineFromTimeoutMs(timeoutMs);
      const check = () => {
        if (slot.pending.size === 0 || this.activeWorker !== slot || !hasRemainingTime(started)) {
          resolveDrain();
          return;
        }
        scheduleMonotonicTimer(check, Math.min(10, Math.ceil(remainingTimeMs(started))));
      };
      check();
    });
  }

  private allocateId(): number {
    return this.nextId++;
  }

  private resolveSubmissionDeadline(timeoutMs: number | undefined): AbsoluteMonotonicDeadline {
    const effectiveMs = timeoutMs ?? DEFAULT_STORAGE_CALL_TIMEOUT_MS;
    if (!Number.isFinite(effectiveMs) || effectiveMs < 0) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const deadline = deadlineFromTimeoutMs(effectiveMs);
    if (!hasRemainingTime(deadline)) {
      throw new ControlStoreWorkerError('busy', 'not-committed');
    }
    return deadline;
  }

  private assertPreSendAvailable(
    signal: AbortSignal | undefined,
    deadline: AbsoluteMonotonicDeadline,
    allowWhileClosed = false
  ): void {
    if ((!allowWhileClosed && this.closed) || signal?.aborted) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    if (!hasRemainingTime(deadline)) {
      throw new ControlStoreWorkerError('busy', 'not-committed');
    }
  }

  private async waitForHoldBounded(
    dbKey: string,
    deadline: AbsoluteMonotonicDeadline,
    signal: AbortSignal | undefined
  ): Promise<void> {
    while (this.holds.has(dbKey)) {
      const hold = this.holds.get(dbKey)!;
      await new Promise<void>((resolveWait, rejectWait) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          finish(new ControlStoreWorkerError('unavailable', 'not-committed'));
        };
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          cancelMonotonicTimer(timer);
          signal?.removeEventListener('abort', onAbort);
          if (error) rejectWait(error);
          else resolveWait();
        };
        if (signal?.aborted) {
          finish(new ControlStoreWorkerError('unavailable', 'not-committed'));
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        const armHoldTimeout = () => {
          const remaining = remainingTimeMs(deadline);
          if (remaining <= 0) {
            finish(new ControlStoreWorkerError('busy', 'not-committed'));
            return;
          }
          timer = scheduleMonotonicTimer(armHoldTimeout, Math.max(1, Math.ceil(remaining)));
        };
        armHoldTimeout();
        hold.then(
          () => finish(),
          () => finish()
        );
      });
    }
  }

  private ensureWorker(): WorkerSlot {
    if (this.closed) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    if (this.activeWorker) return this.activeWorker;

    const worker = this.spawnWorker(this.dataRoot);
    worker.unref();
    const pending = new Map<number, PendingCall>();
    const slot: WorkerSlot = { worker, pending };

    worker.on('message', (reply: StorageWorkerReply) => {
      // The write is committed even when its caller stopped waiting for the answer.
      if (reply.ok && reply.grownTurnStreams) this.wakeTurnStreamReaders(reply.grownTurnStreams);
      const entry = pending.get(reply.id);
      if (!entry) return;
      pending.delete(reply.id);
      entry.cleanup();
      if (reply.ok) {
        entry.resolve(reply);
      } else {
        reportStoredDamage(reply.error);
        entry.reject(deserializeStorageError(reply.error, mapOperationRefusal));
      }
    });

    worker.on('error', () => {
      if (this.activeWorker === slot) this.activeWorker = undefined;
      this.settleWorkerPending(pending);
    });

    worker.on('exit', () => {
      if (this.activeWorker === slot) this.activeWorker = undefined;
      this.settleWorkerPending(pending);
    });

    this.activeWorker = slot;
    return slot;
  }

  private send(
    request: StorageWorkerRequest,
    options: {
      readonly mutating: boolean;
      readonly deadline: AbsoluteMonotonicDeadline;
      readonly signal?: AbortSignal | undefined;
      readonly allowWhileClosed?: boolean | undefined;
    }
  ): Promise<Extract<StorageWorkerReply, { ok: true }>> {
    this.assertPreSendAvailable(
      options.signal,
      options.deadline,
      options.allowWhileClosed === true
    );
    const slot = options.allowWhileClosed ? this.activeWorker : this.ensureWorker();
    if (!slot) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }

    return new Promise((resolvePromise, rejectPromise) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onPostDispatchAbort = () => {
        const entry = slot.pending.get(request.id);
        if (!entry) return;
        slot.pending.delete(request.id);
        entry.cleanup();
        entry.reject(
          new ControlStoreWorkerError('unavailable', options.mutating ? 'unknown' : 'not-committed')
        );
      };
      const cleanup = () => {
        cancelMonotonicTimer(timer);
        timer = undefined;
        options.signal?.removeEventListener('abort', onPostDispatchAbort);
      };

      slot.pending.set(request.id, {
        kind: request.kind,
        mutating: options.mutating,
        resolve: resolvePromise,
        reject: rejectPromise,
        cleanup,
      });

      try {
        slot.worker.postMessage(request);
      } catch (error) {
        slot.pending.delete(request.id);
        cleanup();
        // Synchronous postMessage throw proves the worker never received the request.
        rejectPromise(
          new ControlStoreWorkerError('unavailable', 'not-committed', undefined, undefined, null, {
            cause: error,
          })
        );
        return;
      }

      // From this point on, the request has been posted; stopping wait for a mutating request
      // NEVER claims rollback and always yields `unknown`.
      if (options.signal) {
        if (options.signal.aborted) {
          onPostDispatchAbort();
          return;
        }
        options.signal.addEventListener('abort', onPostDispatchAbort, { once: true });
      }
      const armTimeout = () => {
        const remaining = remainingTimeMs(options.deadline);
        if (remaining > 0) {
          timer = scheduleMonotonicTimer(armTimeout, Math.max(1, Math.ceil(remaining)));
          return;
        }
        const entry = slot.pending.get(request.id);
        if (!entry) return;
        slot.pending.delete(request.id);
        entry.cleanup();
        entry.reject(
          new ControlStoreWorkerError(
            options.mutating ? 'unavailable' : 'busy',
            options.mutating ? 'unknown' : 'not-committed'
          )
        );
      };
      armTimeout();
    });
  }

  private settleWorkerPending(pending: Map<number, PendingCall>): void {
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(
        new ControlStoreWorkerError('unavailable', entry.mutating ? 'unknown' : 'not-committed')
      );
    }
    // A lost worker may have committed a write that it could not report.
    this.wakeTurnStreamReaders([...this.turnStreamReaders.keys()]);
  }
}

function spawnStorageWorker(dataRoot: string): Worker {
  const workerData = { dataRoot: resolve(dataRoot) };
  if (import.meta.url.endsWith('.ts')) {
    const vitestBundle = join(
      tmpdir(),
      'nanocore-worker',
      'dist',
      'storage',
      'storage-worker-entry.mjs'
    );
    if (process.env.VITEST === 'true' && existsSync(vitestBundle)) {
      return new Worker(pathToFileURL(vitestBundle), { workerData });
    }
    const require = createRequire(import.meta.url);
    const loader = pathToFileURL(require.resolve('tsx/esm/api')).href;
    const entryUrl = new URL('../storage-worker-entry.ts', import.meta.url).href;
    return new Worker(
      `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entryUrl)}); });`,
      { eval: true, workerData }
    );
  }
  return new Worker(new URL('./storage-worker-entry.bundle.mjs', import.meta.url), { workerData });
}

const clientsByRoot = new Map<string, CoreStorageClient>();

/** Returns the single off-Main `CoreStorageClient` owning one data root. */
export function getCoreStorageClient(dataRoot: string): CoreStorageClient {
  const key = resolve(dataRoot);
  let client = clientsByRoot.get(key);
  if (!client) {
    client = new CoreStorageClient(key);
    clientsByRoot.set(key, client);
  }
  return client;
}

/**
 * Shuts down one data root's off-Main storage worker cleanly, keeping root ownership until
 * close completes (CR-STORAGE-INV-1222 #1).
 */
export async function shutdownCoreStorageClient(
  dataRoot: string,
  options?: CoreStorageShutdownOptions
): Promise<void> {
  const key = resolve(dataRoot);
  const client = clientsByRoot.get(key);
  if (!client) return;
  try {
    await client.shutdown(options);
  } finally {
    if (clientsByRoot.get(key) === client) {
      clientsByRoot.delete(key);
    }
  }
}

/** Shuts down all active off-Main storage worker clients cleanly (process/test teardown). */
export async function shutdownAllCoreStorageClients(
  options?: CoreStorageShutdownOptions
): Promise<void> {
  const entries = [...clientsByRoot.entries()];
  try {
    await Promise.all(entries.map(([, client]) => client.shutdown(options)));
  } finally {
    for (const [key, client] of entries) {
      if (clientsByRoot.get(key) === client) {
        clientsByRoot.delete(key);
      }
    }
  }
}
