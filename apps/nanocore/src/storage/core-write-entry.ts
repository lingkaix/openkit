import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { CoreOwnerModuleId } from '@openkit/protocol';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  deserializeStorageError,
  type OperationRefusalMapper,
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
 * Target SQLite database identity passed to `CoreStorageClient.openDb` / `write` / `read`.
 * Binds logical key, physical path, scope family, and monotonic generation (A-STO-10/14).
 */
export interface StorageDbTarget<TScope extends StorageScope = StorageScope> {
  readonly dbKey: string;
  readonly dbPath: string;
  readonly scope: TScope;
  readonly generation: number;
}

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
  return new OperationError(wire.code, wire.message, wire.status, {
    ...(wire.details === undefined ? {} : { details: wire.details }),
    ...(wire.path === undefined ? {} : { path: [...wire.path] }),
  });
};

function assertValidTarget(target: StorageDbTarget): void {
  if (
    !target.dbKey ||
    !target.dbPath ||
    !Number.isSafeInteger(target.generation) ||
    target.generation < 1
  ) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
}

/**
 * Single Main-thread client for the generic off-Main SQLite worker transport.
 *
 * Derived from `apps/nanocore/src/storage/core-write-entry.ts` at `ref/pre-clean-20261222`.
 * Guarantees:
 * - 100% of SQLite writes and reads execute off the NanoCore Main loop (p99 <= 20 ms, p99.9 <= 50 ms)
 *   through ONE generic typed wire envelope (`open`, `close`, `write`, `read`).
 * - Pending calls are isolated per worker instance; any unanswered already-posted mutating call
 *   whose worker dies, errors, is shut down, or exceeds its deadline rejects as typed `unknown`,
 *   never falsely as `not-committed` (`A-FLT-59`, `A-STO-17`).
 * - Holds block opens, writes, and reads uniformly (`A-STO-10/14`).
 */
export class CoreStorageClient {
  private activeWorker: WorkerSlot | undefined;
  private nextId = 1;
  private closed = false;
  private readonly holds = new Map<string, Promise<void>>();

  constructor(
    public readonly dataRoot: string,
    private readonly spawnWorker: () => Worker = spawnStorageWorker
  ) {}

  /** Opens or verifies one SQLite database handle on the off-Main worker thread. */
  async openDb(
    target: StorageDbTarget & { readonly create?: boolean | undefined },
    options: {
      readonly signal?: AbortSignal | undefined;
      readonly timeoutMs?: number | undefined;
    } = {}
  ): Promise<void> {
    assertValidTarget(target);
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    this.assertPreSendAvailable(options.signal, deadline);
    await this.waitForHoldBounded(target.dbKey, deadline, options.signal);
    this.assertPreSendAvailable(options.signal, deadline);
    await this.send(
      {
        id: this.allocateId(),
        kind: 'open',
        dbKey: target.dbKey,
        dbPath: target.dbPath,
        scope: target.scope,
        generation: target.generation,
        ...(target.create ? { create: true } : {}),
      },
      { mutating: target.create === true, deadline, signal: options.signal }
    );
  }

  /** Closes one SQLite database handle on the off-Main worker thread. */
  async closeDb(dbKey: string, options: { readonly checkpoint?: boolean } = {}): Promise<void> {
    if (!this.activeWorker) return;
    await this.send(
      {
        id: this.allocateId(),
        kind: 'close',
        dbKey,
        ...(options.checkpoint ? { checkpoint: true } : {}),
      },
      { mutating: false }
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
    if (!operation.families.includes(target.scope)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    this.assertPreSendAvailable(options.signal, deadline);
    await this.waitForHoldBounded(target.dbKey, deadline, options.signal);
    this.assertPreSendAvailable(options.signal, deadline);

    const reply = await this.send(
      {
        id: this.allocateId(),
        kind: 'write',
        dbKey: target.dbKey,
        dbPath: target.dbPath,
        scope: target.scope,
        generation: target.generation,
        op: operation.op,
        payload,
        ...(options.idempotency ? { idempotency: options.idempotency } : {}),
        ...(deadline
          ? { deadlineAtMs: deadline.deadlineMs, originBudgetMs: deadline.originBudgetMs }
          : {}),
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
    if (!operation.families.includes(target.scope)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    this.assertPreSendAvailable(options.signal, deadline);
    await this.waitForHoldBounded(target.dbKey, deadline, options.signal);
    this.assertPreSendAvailable(options.signal, deadline);

    const reply = await this.send(
      {
        id: this.allocateId(),
        kind: 'read',
        dbKey: target.dbKey,
        dbPath: target.dbPath,
        scope: target.scope,
        generation: target.generation,
        op: operation.op,
        payload,
        ...(deadline
          ? { deadlineAtMs: deadline.deadlineMs, originBudgetMs: deadline.originBudgetMs }
          : {}),
      },
      { mutating: false, deadline, signal: options.signal }
    );
    return reply.value as SyncValue<TResult>;
  }

  /**
   * Acquires an exclusive Main-side hold on `dbKey` blocking all opens, writes, and reads while
   * optionally checkpointing and closing the worker handle before running `fn`.
   */
  async withDatabaseHold<T>(
    dbKey: string,
    fn: () => Promise<T>,
    options: { readonly closeAndCheckpoint?: boolean } = {}
  ): Promise<T> {
    const previous = this.holds.get(dbKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((res) => {
      release = res;
    });
    const chained = previous.then(() => current);
    this.holds.set(dbKey, chained);
    await previous;
    try {
      if (options.closeAndCheckpoint) {
        await this.closeDb(dbKey, { checkpoint: true });
      }
      return await fn();
    } finally {
      release();
      if (this.holds.get(dbKey) === chained) {
        this.holds.delete(dbKey);
      }
    }
  }

  /**
   * Terminates the off-Main worker thread cleanly. Any already-posted mutating call that has not
   * yet received a reply rejects as typed `unknown`, never `not-committed` (`A-FLT-59`, `A-STO-17`).
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    const slot = this.activeWorker;
    this.activeWorker = undefined;
    if (!slot) return;
    this.settleWorkerPending(slot.pending);
    try {
      await slot.worker.terminate();
    } catch {
      // Ignore already-terminated worker.
    }
  }

  private allocateId(): number {
    return this.nextId++;
  }

  private resolveSubmissionDeadline(
    timeoutMs: number | undefined
  ): AbsoluteMonotonicDeadline | undefined {
    if (timeoutMs === undefined) return undefined;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const deadline = deadlineFromTimeoutMs(timeoutMs);
    if (!hasRemainingTime(deadline)) {
      throw new ControlStoreWorkerError('busy', 'not-committed');
    }
    return deadline;
  }

  private assertPreSendAvailable(
    signal: AbortSignal | undefined,
    deadline: AbsoluteMonotonicDeadline | undefined
  ): void {
    if (this.closed || signal?.aborted) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    if (deadline && !hasRemainingTime(deadline)) {
      throw new ControlStoreWorkerError('busy', 'not-committed');
    }
  }

  private async waitForHoldBounded(
    dbKey: string,
    deadline: AbsoluteMonotonicDeadline | undefined,
    signal: AbortSignal | undefined
  ): Promise<void> {
    while (this.holds.has(dbKey)) {
      const hold = this.holds.get(dbKey)!;
      if (!deadline && !signal) {
        await hold;
        continue;
      }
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
        if (deadline) {
          const remaining = remainingTimeMs(deadline);
          if (remaining <= 0) {
            finish(new ControlStoreWorkerError('busy', 'not-committed'));
            return;
          }
          timer = scheduleMonotonicTimer(() => {
            finish(new ControlStoreWorkerError('busy', 'not-committed'));
          }, Math.ceil(remaining));
        }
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

    const worker = this.spawnWorker();
    worker.unref();
    const pending = new Map<number, PendingCall>();
    const slot: WorkerSlot = { worker, pending };

    worker.on('message', (reply: StorageWorkerReply) => {
      const entry = pending.get(reply.id);
      if (!entry) return;
      pending.delete(reply.id);
      entry.cleanup();
      if (reply.ok) {
        entry.resolve(reply);
      } else {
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
      readonly deadline?: AbsoluteMonotonicDeadline | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  ): Promise<Extract<StorageWorkerReply, { ok: true }>> {
    this.assertPreSendAvailable(options.signal, options.deadline);
    const slot = this.ensureWorker();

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
      if (options.deadline) {
        const remaining = remainingTimeMs(options.deadline);
        timer = scheduleMonotonicTimer(
          () => {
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
          },
          Math.max(0, Math.ceil(remaining))
        );
      }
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
  }
}

function spawnStorageWorker(): Worker {
  if (import.meta.url.endsWith('.ts')) {
    const vitestBundle = join(
      tmpdir(),
      'nanocore-worker',
      'dist',
      'storage',
      'storage-worker-entry.mjs'
    );
    if (process.env.VITEST === 'true' && existsSync(vitestBundle)) {
      return new Worker(pathToFileURL(vitestBundle));
    }
    const require = createRequire(import.meta.url);
    const loader = pathToFileURL(require.resolve('tsx/esm/api')).href;
    const entryUrl = new URL('../storage-worker-entry.ts', import.meta.url).href;
    return new Worker(
      `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entryUrl)}); });`,
      { eval: true }
    );
  }
  return new Worker(new URL('./storage-worker-entry.bundle.mjs', import.meta.url));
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

/** Shuts down one data root's off-Main storage worker cleanly. */
export async function shutdownCoreStorageClient(dataRoot: string): Promise<void> {
  const key = resolve(dataRoot);
  const client = clientsByRoot.get(key);
  if (!client) return;
  clientsByRoot.delete(key);
  await client.shutdown();
}

/** Shuts down all active off-Main storage worker clients cleanly (process/test teardown). */
export async function shutdownAllCoreStorageClients(): Promise<void> {
  const clients = [...clientsByRoot.values()];
  clientsByRoot.clear();
  await Promise.all(clients.map((client) => client.shutdown()));
}
