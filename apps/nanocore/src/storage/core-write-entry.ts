import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  deserializeStorageError,
  type StorageScope,
  type StorageWriteIdempotency,
} from './core-write-operation-table.js';
import type { StorageWorkerReply, StorageWorkerRequest } from './storage-worker.js';

/** Target SQLite database identity passed to `CoreStorageClient.write` / `read`. */
export interface StorageDbTarget {
  readonly dbKey: string;
  readonly dbPath: string;
  readonly scope: StorageScope;
}

/** Per-call options for `CoreStorageClient.write`. */
export interface CoreStorageWriteOptions {
  readonly idempotency?: StorageWriteIdempotency | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Per-call options for `CoreStorageClient.read`. */
export interface CoreStorageReadOptions {
  readonly signal?: AbortSignal | undefined;
}

interface PendingCall {
  readonly resolve: (reply: Extract<StorageWorkerReply, { ok: true }>) => void;
  readonly reject: (error: Error) => void;
}

/**
 * Single Main-thread client for the generic off-Main SQLite worker transport.
 *
 * Derived from `apps/nanocore/src/storage/core-write-entry.ts` at `ref/pre-clean-20261222`.
 * Keeps 100% of SQLite writes and reads off the NanoCore main loop (p99 <= 20 ms, p99.9 <= 50 ms)
 * through ONE generic typed worker envelope (`open`, `close`, `write`, `read`) with zero
 * per-domain message kinds and zero in-process lost-reply machinery.
 */
export class CoreStorageClient {
  private worker: Worker | undefined;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCall>();
  private readonly holds = new Map<string, Promise<void>>();

  constructor(public readonly dataRoot: string) {}

  /** Opens or ensures one SQLite database handle on the off-Main worker thread. */
  async openDb(target: StorageDbTarget & { readonly create?: boolean }): Promise<void> {
    await this.waitForHold(target.dbKey);
    await this.send({
      id: this.allocateId(),
      kind: 'open',
      dbKey: target.dbKey,
      dbPath: target.dbPath,
      scope: target.scope,
      ...(target.create ? { create: true } : {}),
    });
  }

  /** Closes one SQLite database handle on the off-Main worker thread. */
  async closeDb(dbKey: string, options: { readonly checkpoint?: boolean } = {}): Promise<void> {
    if (!this.worker) return;
    await this.send({
      id: this.allocateId(),
      kind: 'close',
      dbKey,
      ...(options.checkpoint ? { checkpoint: true } : {}),
    });
  }

  /** Executes one registered write transaction off the Main loop and returns the committed result. */
  async write<TPayload, TResult>(
    target: StorageDbTarget,
    op: string,
    payload: TPayload,
    options: CoreStorageWriteOptions = {}
  ): Promise<{ readonly replayed: boolean; readonly value: TResult }> {
    if (options.signal?.aborted) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    await this.waitForHold(target.dbKey);
    const reply = await this.send({
      id: this.allocateId(),
      kind: 'write',
      dbKey: target.dbKey,
      dbPath: target.dbPath,
      scope: target.scope,
      op,
      payload,
      ...(options.idempotency ? { idempotency: options.idempotency } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    return {
      replayed: reply.replayed === true,
      value: reply.value as TResult,
    };
  }

  /** Executes one registered bounded read transaction off the Main loop. */
  async read<TPayload, TResult>(
    target: StorageDbTarget,
    op: string,
    payload: TPayload,
    options: CoreStorageReadOptions = {}
  ): Promise<TResult> {
    if (options.signal?.aborted) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    const reply = await this.send({
      id: this.allocateId(),
      kind: 'read',
      dbKey: target.dbKey,
      dbPath: target.dbPath,
      scope: target.scope,
      op,
      payload,
    });
    return reply.value as TResult;
  }

  /**
   * Acquires an exclusive Main-side write hold on `dbKey` (used by backup capture/restore cuts),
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

  /** Terminates the off-Main worker thread cleanly and releases all pending handles. */
  async shutdown(): Promise<void> {
    this.closed = true;
    const worker = this.worker;
    this.worker = undefined;
    this.failAllPending(new ControlStoreWorkerError('unavailable', 'not-committed'));
    if (!worker) return;
    try {
      await worker.terminate();
    } catch {
      // Ignore already-terminated worker.
    }
  }

  private allocateId(): number {
    return this.nextId++;
  }

  private async waitForHold(dbKey: string): Promise<void> {
    while (this.holds.has(dbKey)) {
      await this.holds.get(dbKey);
    }
  }

  private ensureWorker(): Worker {
    if (this.closed) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    if (this.worker) return this.worker;
    const worker = spawnStorageWorker();
    worker.unref();
    worker.on('message', (reply: StorageWorkerReply) => {
      const entry = this.pending.get(reply.id);
      if (!entry) return;
      this.pending.delete(reply.id);
      if (reply.ok) {
        entry.resolve(reply);
      } else {
        entry.reject(deserializeStorageError(reply.error));
      }
    });
    worker.on('error', (error) => {
      if (this.worker === worker) this.worker = undefined;
      this.failAllPending(error instanceof Error ? error : new Error(String(error)));
    });
    worker.on('exit', () => {
      if (this.worker === worker) this.worker = undefined;
      this.failAllPending(new ControlStoreWorkerError('unavailable', 'unknown'));
    });
    this.worker = worker;
    return worker;
  }

  private send(request: StorageWorkerRequest): Promise<Extract<StorageWorkerReply, { ok: true }>> {
    const worker = this.ensureWorker();
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(request.id, { resolve: resolvePromise, reject: rejectPromise });
      try {
        worker.postMessage(request);
      } catch (error) {
        this.pending.delete(request.id);
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private failAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
  }
}

function spawnStorageWorker(): Worker {
  if (import.meta.url.endsWith('.ts')) {
    const vitestBundle = join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'storage-worker.mjs');
    if (process.env.VITEST === 'true' && existsSync(vitestBundle)) {
      return new Worker(pathToFileURL(vitestBundle));
    }
    const require = createRequire(import.meta.url);
    const loader = pathToFileURL(require.resolve('tsx/esm/api')).href;
    const entryUrl = new URL('./storage-worker.ts', import.meta.url).href;
    return new Worker(
      `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entryUrl)}); });`,
      { eval: true }
    );
  }
  return new Worker(new URL('./storage-worker.bundle.mjs', import.meta.url));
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
