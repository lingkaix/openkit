import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { CoreOwnerModuleId } from '@openkit/protocol';
import { assertScopeAdmitted } from '../bootstrap/readiness.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import {
  type ColdDatabase,
  canonicalDatabasesAreAtRest,
  canonicalPathForDbKey,
  databasePathIsAtRest,
  findColdDatabases,
  findUncleanDatabaseScopes,
  workspaceDatabasesAreAtRest,
} from './cold-databases.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  deserializeStorageError,
  type OperationRefusalMapper,
  type SerializedStorageError,
  type StorageReadOperationToken,
  type StorageScope,
  type StorageWriteOperationToken,
  type SyncValue,
  workspaceIdOf,
} from './core-write-operation-table.js';
import {
  type AbsoluteMonotonicDeadline,
  cancelMonotonicTimer,
  deadlineFromTimeoutMs,
  hasRemainingTime,
  remainingTimeMs,
  scheduleMonotonicTimer,
} from './core-write-time.js';
import {
  invalidateWorkspaceLifecycleProjection,
  replaceWorkspaceLifecycleProjection,
} from './db.js';
import type {
  DatabaseHeldCheck,
  StorageWorkerReply,
  StorageWorkerRequest,
} from './storage-worker.js';

const DATABASE_HELD_CHECK: DatabaseHeldCheck = 'database-held';
const SAFE_HOLD_SCOPE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function isHoldableDbKey(dbKey: string): boolean {
  if (dbKey === 'core' || dbKey === 'nanohost' || dbKey === 'server-knowledge') return true;
  return dbKey.startsWith('user:') && SAFE_HOLD_SCOPE_ID.test(dbKey.slice('user:'.length));
}

function databaseHeldKeyOf(error: unknown): string | undefined {
  if (
    error instanceof ControlStoreWorkerError &&
    error.code === 'frozen' &&
    error.commit === 'not-committed' &&
    error.diagnostic?.check === DATABASE_HELD_CHECK &&
    typeof error.diagnostic.stage === 'string' &&
    error.diagnostic.stage.length > 0
  ) {
    return error.diagnostic.stage;
  }
  return undefined;
}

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
 * A Workspace and its Light Apps carry the `generation` of the Workspace; other scopes have none (CR-STORAGE-INV-1222 #1).
 */
export type StorageDbTarget<TScope extends StorageScope = StorageScope> = TScope extends
  | 'workspace'
  | 'app'
  ? {
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: Extract<TScope, 'workspace' | 'app'>;
      readonly generation: number;
    }
  : {
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: Exclude<TScope, 'workspace' | 'app'>;
      readonly generation?: undefined;
    };

/** Per-call options for `CoreStorageClient.write`. */
export interface CoreStorageWriteOptions {
  readonly failOnFrozen?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Per-call options for `CoreStorageClient.read`. */
export interface CoreStorageReadOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Options for `CoreStorageClient.withWorkspaceFreeze`. */
export interface WorkspaceFreezeOptions {
  /** The freeze that the caller already runs in. The work then joins it and closes nothing again. */
  readonly within?: WorkspaceFreeze | undefined;
  /** Bounds the wait for the work inside the Workspace. */
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Allows overwrite-restore to inspect and replace a corrupt cold database instead of failing freeze on integrity. */
  readonly tolerateCorruptCold?: boolean | undefined;
}

/**
 * Names the freeze that a caller holds. Only the client issues one, after the Workspace is closed, and
 * it counts only until its callback ends.
 */
export interface WorkspaceFreeze {
  readonly workspaceId: string;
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
  readonly invalidatesLifecycleOnUnknown?: boolean | undefined;
  readonly resolve: (reply: Extract<StorageWorkerReply, { ok: true }>) => void;
  readonly reject: (error: Error) => void;
  readonly stopWaiting: () => void;
  readonly cleanup: () => void;
}

interface WorkerSlot {
  readonly worker: Worker;
  readonly pending: Map<number, PendingCall>;
  exited: boolean;
  /** True after a worker error. Replacement stays forbidden until confirmed exit. */
  failed: boolean;
}

const mapOperationRefusal: OperationRefusalMapper = (wire) => {
  if (wire.code === 'idempotency_key_conflict') {
    return new IdempotencyKeyConflictError();
  }
  return new OperationError(wire.code, wire.message, wire.status, {
    ...(wire.diagnostic?.check ? { storageCheck: wire.diagnostic.check } : {}),
  });
};

function assertValidTarget(target: StorageDbTarget): void {
  if (!target.dbKey || !target.dbPath) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  if (target.scope === 'workspace' || target.scope === 'app') {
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
  if (target.scope === 'server-knowledge') {
    assertScopeAdmitted(dataRoot, 'service', 'server-knowledge');
    return;
  }
  const [kind, id] = target.dbKey.split(':') as [string, string | undefined];
  if (id === undefined) return;
  assertScopeAdmitted(dataRoot, kind === 'user' ? 'user' : 'workspace', id);
}

/** Counts the work of `asFileWriter`, beside the ids of the Workspaces. */
const FILE_WRITERS = 'server';
/** How long a copy of the whole deployment waits for work that began before it. Others wait meanwhile. */
const FILE_WRITERS_END_MS = 10_000;
/** The counted work that the current code is part of. It is over when that work ended. */
const fileWriter = new AsyncLocalStorage<{ readonly client: object; isOver: boolean }>();

/**
 * Single Main-thread client for the generic off-Main SQLite worker transport.
 *
 * Guarantees (CR-STORAGE-INV-1222 #1–#6):
 * - 100% of SQLite writes and reads execute off the NanoCore Main loop (lateness p99 <= 5 ms, p99.9 <= 10 ms)
 *   through ONE generic typed wire envelope (`open`, `close`, `write`, `read`).
 * - Worker is bound to canonical `dataRoot`; it compares each Workspace target with the selection in
 *   Core, so work that waited for a change of generation is refused and never retargeted (`A-STO-15/18`).
 * - All waits are bounded by a monotonic deadline; any unanswered posted write whose worker dies,
 *   errors, stops, or times out rejects as typed `commit: 'unknown'`, never `not-committed`.
 * - Normal close drains in worker FIFO order and verifies clean WAL-free at-rest state.
 */
export class CoreStorageClient {
  private activeWorker: WorkerSlot | undefined;
  /** Every worker incarnation that has not confirmed exit. Occupancy is read from these slots. */
  private readonly liveSlots = new Set<WorkerSlot>();
  private shutdownInFlight: Promise<void> | undefined;
  private nextId = 1;
  private closed = false;
  /** True while disk proof is running or the last proof left the root unproved. */
  private atRestProofPending = false;
  /** True while an offline replacement holds exclusive same-process admission on this root. */
  private excludedForReplacement = false;
  private readonly holds = new Map<string, Promise<void>>();
  /** Non-Workspace databases held closed on the worker; a new worker learns them before any other call. */
  private readonly heldDbs = new Set<string>();
  /** Workspaces that the worker keeps closed; a new worker learns them before any other call. */
  private readonly frozen = new Set<string>();
  /** The freeze that holds each Workspace now. */
  private readonly freezes = new Map<string, WorkspaceFreeze>();
  /** File work inside each Workspace and outside of them, and the freezes that wait for it or hold. */
  private readonly inside = new Map<string, { entries: number; freezes: number }>();
  /** How many copies of the whole deployment wait for the file work to end, or hold it. */
  private pauses = 0;
  private readonly turnStreamReaders = new Map<string, Set<() => void>>();
  private readonly pendingRequestReaders = new Set<() => void>();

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
    await this.dispatch(target, { kind: 'open' }, options);
  }

  /** Attempts one truncating checkpoint after earlier commits, without waiting on a reader. */
  async checkpoint(
    target: StorageDbTarget,
    options: CoreStorageReadOptions = {}
  ): Promise<boolean> {
    return (await this.dispatch(target, { kind: 'checkpoint' }, options)).value === true;
  }

  /** Closes one SQLite database handle (or `'*'` for all) in worker queue order, by default clean. */
  async closeDb(
    dbKey: string,
    options: {
      readonly checkpoint?: boolean | undefined;
      readonly timeoutMs?: number | undefined;
    } = {}
  ): Promise<void> {
    if (!this.activeWorker) return;
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    await this.send(
      {
        id: this.allocateId(),
        kind: 'close',
        dbKey,
        checkpoint: options.checkpoint !== false,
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
    if (!(operation.families as readonly StorageScope[]).includes(target.scope)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const submit = () =>
      this.dispatch(target, { kind: 'write', op: operation.op, payload }, options);
    const reply = operation.joinsBackupPause
      ? await this.asFileWriter(submit, options.signal)
      : await submit();
    return {
      replayed: reply.replayed === true,
      value: reply.value as SyncValue<TResult>,
    };
  }

  /**
   * Answers a command that already ran, or `null` when it did not. The runner applies every rule of
   * `write` to it, but stops before the handler and stores nothing. An owner that must prepare files or
   * Git objects asks this first, so that a repeat prepares nothing. Only `write` decides afterwards.
   */
  async findReplay<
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
  ): Promise<{ readonly value: SyncValue<TResult> } | null> {
    if (!(operation.families as readonly StorageScope[]).includes(target.scope)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const reply = await this.dispatch(
      target,
      {
        kind: 'write',
        op: operation.op,
        payload,
        replayOnly: true,
      },
      options
    );
    return reply.replayed === true ? { value: reply.value as SyncValue<TResult> } : null;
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
    if (!(operation.families as readonly StorageScope[]).includes(target.scope)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const reply = await this.dispatch(target, { kind: 'read', op: operation.op, payload }, options);
    return reply.value as SyncValue<TResult>;
  }

  /**
   * Closes the Core, User, NanoHost, or Server Knowledge database clean and keeps every direct,
   * indirect, and maintenance open of it excluded on the worker while `fn` runs. A Workspace needs
   * `withWorkspaceFreeze`, which covers its Light Apps as well.
   */
  async withDatabaseHold<T>(dbKey: string, fn: () => Promise<T>): Promise<T> {
    this.assertOpenForAdmission();
    if (workspaceIdOf(dbKey) !== null) throw new Error('A Workspace is held by a freeze.');
    if (!isHoldableDbKey(dbKey) || canonicalPathForDbKey(this.dataRoot, dbKey) === undefined) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const deadline = this.resolveSubmissionDeadline(undefined);
    while (this.isHeld(dbKey)) {
      await this.waitForHold(dbKey, deadline, undefined);
      this.assertOpenForAdmission();
    }
    this.assertOpenForAdmission();
    const release = this.hold(dbKey);
    try {
      this.heldDbs.add(dbKey);
      if (this.activeWorker) {
        await this.send(
          { id: this.allocateId(), kind: 'hold', dbKey },
          { mutating: false, deadline }
        );
      }
      await this.proveDatabaseAtRest(dbKey);
      return await fn();
    } finally {
      this.heldDbs.delete(dbKey);
      await this.releaseHeldDb(dbKey);
      release();
    }
  }

  /**
   * Excludes all use of one Workspace while `fn` runs: its database, the databases of its Light Apps,
   * and its files. It first closes the entrance, then waits for the work inside, then closes every
   * database clean, also one that nobody opened since the start. Storage calls wait for the end of the
   * freeze; the worker then compares their target with the selection in Core.
   *
   * It ends only after the worker answered behind the last call, also when `fn` failed. No write whose
   * answer got lost can still be running then.
   */
  async withWorkspaceFreeze<T>(
    workspaceId: string,
    fn: (freeze: WorkspaceFreeze) => Promise<T>,
    options: WorkspaceFreezeOptions = {}
  ): Promise<T> {
    this.assertOpenForAdmission();
    if (options.within) {
      if (this.freezes.get(workspaceId) !== options.within)
        throw new Error('This freeze does not cover the Workspace.');
      return fn(options.within);
    }
    const key = `workspace:${workspaceId}`;
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    const inside = this.insideOf(workspaceId);
    inside.freezes += 1;
    try {
      for (;;) {
        while (inside.entries > 0 || this.isHeld(key) || this.isHeld('core')) {
          if (this.isHeld(key)) await this.waitForHold(key, deadline, options.signal);
          else if (this.isHeld('core')) await this.waitForHold('core', deadline, options.signal);
          else await this.waitUntil(() => inside.entries === 0, deadline, options.signal);
          this.assertOpenForAdmission();
        }
        this.assertOpenForAdmission();
        const release = this.hold(key);
        let retryAfterCoreHold = false;
        try {
          this.frozen.add(workspaceId);
          const take = async (step: 'close' | 'hold' | ColdDatabase) =>
            await this.send(
              { id: this.allocateId(), kind: 'freeze', workspaceId, step },
              { mutating: false, deadline, signal: options.signal }
            );
          // After this answer nothing opens a database of the Workspace, so the search finds each one
          // that is not clean. One call for each lets the work of other Workspaces run between them.
          let selected: number | null = null;
          try {
            selected = (await take('close')).value as number | null;
          } catch (error) {
            if (databaseHeldKeyOf(error) === 'core') {
              retryAfterCoreHold = true;
            } else {
              throw error;
            }
          }
          if (!retryAfterCoreHold) {
            for await (const cold of findColdDatabases(this.dataRoot, workspaceId, selected)) {
              for (;;) {
                try {
                  await take(cold);
                  break;
                } catch (error) {
                  if (databaseHeldKeyOf(error) === 'core') {
                    await this.waitForHold('core', deadline, options.signal);
                    this.assertOpenForAdmission();
                    continue;
                  }
                  if (
                    !(
                      options.tolerateCorruptCold &&
                      error instanceof ControlStoreWorkerError &&
                      error.code === 'integrity'
                    )
                  ) {
                    throw error;
                  }
                  break;
                }
              }
            }
            await take('hold');
            if (!(await workspaceDatabasesAreAtRest(this.dataRoot, workspaceId))) {
              throw atRestUnproved([`workspace:${workspaceId}`]);
            }
            const freeze: WorkspaceFreeze = Object.freeze({ workspaceId });
            this.freezes.set(workspaceId, freeze);
            return await fn(freeze);
          }
        } finally {
          this.freezes.delete(workspaceId);
          await this.thaw(workspaceId);
          release();
        }
        await this.waitForHold('core', deadline, options.signal);
        this.assertOpenForAdmission();
      }
    } finally {
      inside.freezes -= 1;
      this.dropInside(workspaceId, inside);
      this.releaseClosedClientIfIdle();
    }
  }

  /**
   * Admits one writer of files in a Workspace and returns the function that ends its work. It refuses
   * while a freeze waits or holds. A writer inside may still use the databases; the freeze waits for it.
   *
   * A freeze can end with another selected generation. So the writer resolves the Workspace target
   * after it entered, never before; the worker compares it with Core at each use.
   */
  enterWorkspace(workspaceId: string): () => void {
    this.assertOpenForAdmission();
    if (!this.isWorkspaceOpen(workspaceId))
      throw new OperationError('workspace_frozen', 'Workspace is temporarily frozen.', 409);
    return this.enter(workspaceId);
  }

  /**
   * Runs one change of files as `enterWorkspace` admits it, but waits for the end of a freeze. Every
   * Workspace is frozen for its daily backup, and work that no person can simply repeat must not fail
   * from that. A freeze waits for each change inside, so a change must not start another one with this.
   */
  async inWorkspace<T>(
    workspaceId: string,
    change: () => Promise<T>,
    options: { readonly signal?: AbortSignal | undefined } = {}
  ): Promise<T> {
    this.assertOpenForAdmission();
    const deadline = this.resolveSubmissionDeadline(undefined);
    const mayEnter = () => this.isWorkspaceOpen(workspaceId) || !hasRemainingTime(deadline);
    // The last look and the entry are one step, so no freeze can begin between them.
    while (!mayEnter()) await this.waitUntil(mayEnter, deadline, options.signal);
    return this.runCounted(this.enterWorkspace(workspaceId), change);
  }

  private isWorkspaceOpen(workspaceId: string): boolean {
    const isPaused = this.pauses > 0 && !this.isInFileWriter();
    return !isPaused && !(this.inside.get(workspaceId)?.freezes ?? 0);
  }

  /**
   * Runs work that changes files, together with all that the change still owes to a database, so that a
   * copy of the whole deployment holds all of it or nothing. The work waits to begin while such a copy
   * is made. Work that is part of counted work does not wait, because the copy waits for it.
   */
  async asFileWriter<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.assertOpenForAdmission();
    const deadline = this.resolveSubmissionDeadline(undefined);
    // The last look at the pauses and the entry are one step, so no copy can begin between them.
    while (this.pauses > 0 && !this.isInFileWriter()) {
      await this.waitUntil(() => this.pauses === 0, deadline, signal);
      this.assertOpenForAdmission();
    }
    this.assertOpenForAdmission();
    return this.runCounted(this.enter(FILE_WRITERS), fn);
  }

  private async runCounted<T>(leave: () => void, fn: () => Promise<T>): Promise<T> {
    const work = { client: this, isOver: false };
    try {
      return await fileWriter.run(work, fn);
    } finally {
      work.isOver = true;
      leave();
    }
  }

  private isInFileWriter(): boolean {
    const work = fileWriter.getStore();
    return work?.client === this && !work.isOver;
  }

  /**
   * Keeps every writer of files out of the deployment while `fn` runs. It first closes all entrances
   * and lets the work inside come to its end, while the databases still answer that work. Only then
   * `fn` may hold them. It refuses when the work does not end in time.
   */
  async withoutFileWriters<T>(fn: () => Promise<T>): Promise<T> {
    this.assertOpenForAdmission();
    const deadline = this.resolveSubmissionDeadline(FILE_WRITERS_END_MS);
    this.pauses += 1;
    try {
      const isQuiet = () =>
        [...this.inside.values()].every(({ entries }) => entries === 0) && !this.holdsOccupancy();
      await this.waitUntil(isQuiet, deadline, undefined);
      this.assertOpenForAdmission();
      return await fn();
    } finally {
      this.pauses -= 1;
      this.releaseClosedClientIfIdle();
    }
  }

  private enter(key: string): () => void {
    const inside = this.insideOf(key);
    inside.entries += 1;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      inside.entries -= 1;
      this.dropInside(key, inside);
      this.releaseClosedClientIfIdle();
    };
  }

  /**
   * Sends one bounded `release` or `thaw` cleanup request to the active worker under a single
   * non-renewed deadline. If acknowledgement never arrives while the worker has not confirmed exit,
   * marks that worker incarnation failed so confirmed-exit occupancy and exclusion hold until exit,
   * while allowing Main accounting to unwind and preserving the primary callback outcome.
   */
  private async settleWorkerExclusionCleanup(
    request:
      | { readonly kind: 'release'; readonly dbKey: string }
      | { readonly kind: 'thaw'; readonly workspaceId: string }
  ): Promise<void> {
    const slot = this.activeWorker;
    if (!slot || slot.failed || slot.exited || this.closed || this.atRestProofPending) {
      return;
    }
    const deadline = this.resolveSubmissionDeadline(undefined);
    try {
      await this.send({ id: this.allocateId(), ...request }, { mutating: false, deadline });
    } catch {
      if (!slot.exited) {
        slot.failed = true;
        // Unacknowledged exclusion cleanup is not confirmed exit: keep occupancy and block
        // further work or replacement until this worker incarnation confirms exit.
        this.settleWorkerPending(slot.pending, { confirmedExit: false });
      }
    }
  }

  /** Orders the end of a non-Workspace database hold behind every earlier call. A lost worker ended it. */
  private async releaseHeldDb(dbKey: string): Promise<void> {
    await this.settleWorkerExclusionCleanup({ kind: 'release', dbKey });
  }

  /** Orders the end of a freeze behind every earlier call. A lost worker has ended them all. */
  private async thaw(workspaceId: string): Promise<void> {
    this.frozen.delete(workspaceId);
    await this.settleWorkerExclusionCleanup({ kind: 'thaw', workspaceId });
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
    if (this.excludedForReplacement) {
      throw new ControlStoreWorkerError('unavailable', 'unknown');
    }
    this.closed = true;
    this.atRestProofPending = true;
    // A second shutdown during a pending terminate must see the same occupancy, not an idle root.
    if (this.shutdownInFlight) return this.shutdownInFlight;
    this.shutdownInFlight = this.runShutdown(options).finally(() => {
      this.shutdownInFlight = undefined;
    });
    return this.shutdownInFlight;
  }

  private async runShutdown(options: CoreStorageShutdownOptions): Promise<void> {
    const drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
    const drainDeadline = deadlineFromTimeoutMs(drainTimeoutMs);
    if (options.drain === true && this.hasCountedActivity()) {
      await this.waitForCountedActivityDrain(drainDeadline);
    }
    let shutdownError: unknown = this.hasCountedActivity()
      ? new ControlStoreWorkerError('busy', 'unknown')
      : undefined;
    const slots = [...this.liveSlots];
    if (slots.length > 0) {
      const workerError = await this.closeAndTerminateWorkers(slots, {
        drain: options.drain === true,
        drainTimeoutMs: Math.max(1, Math.ceil(remainingTimeMs(drainDeadline))),
      });
      shutdownError ??= workerError;
    }
    if (this.keepsRoot()) {
      this.atRestProofPending = false;
      throw shutdownError ?? new ControlStoreWorkerError('unavailable', 'unknown');
    }
    // Confirmed exit ends occupancy. Clean close is proved only from the databases on disk.
    try {
      await this.proveRootAtRest();
    } finally {
      this.releaseClosedClientIfIdle();
    }
  }

  /** Shared worker close and confirmed-exit settlement used by both shutdown and replacement exclusion. */
  private async closeAndTerminateWorkers(
    slots: readonly WorkerSlot[],
    options: { readonly drain: boolean; readonly drainTimeoutMs: number }
  ): Promise<unknown> {
    let closeError: unknown;
    for (const slot of slots) {
      if (options.drain && slot.pending.size > 0) {
        await this.waitForPendingDrain(slot, options.drainTimeoutMs);
      }
      if (slot.pending.size > 0) {
        closeError ??= new ControlStoreWorkerError('busy', 'unknown');
      } else if (this.activeWorker === slot && !slot.failed) {
        try {
          await this.closeDb('*', { checkpoint: true, timeoutMs: options.drainTimeoutMs });
        } catch (error) {
          closeError ??= error;
        }
      }
      let terminateConfirmed = false;
      try {
        terminateConfirmed = await this.waitForTerminate(slot, options.drainTimeoutMs);
      } catch (error) {
        if (!slot.exited && closeError === undefined) {
          closeError = new ControlStoreWorkerError(
            'unavailable',
            'unknown',
            undefined,
            undefined,
            null,
            { cause: error }
          );
        }
      }
      const confirmedExit = slot.exited || terminateConfirmed;
      this.settleWorkerPending(slot.pending, { confirmedExit });
      if (confirmedExit) this.observeWorkerExit(slot);
    }
    return closeError;
  }

  /** Verify-only: a sidecar or an inspection error leaves the root unproved. */
  private async proveRootAtRest(): Promise<void> {
    this.atRestProofPending = true;
    try {
      if (!(await canonicalDatabasesAreAtRest(this.dataRoot))) {
        const unsettled = await findUncleanDatabaseScopes(this.dataRoot);
        throw atRestUnproved(unsettled);
      }
    } finally {
      this.atRestProofPending = false;
    }
  }

  private async proveDatabaseAtRest(dbKey: string): Promise<void> {
    const path = canonicalPathForDbKey(this.dataRoot, dbKey);
    if (path === undefined) return;
    if (!(await databasePathIsAtRest(path))) throw atRestUnproved([dbKey]);
  }

  /** Bound terminate so a hung stop reports unknown occupancy instead of waiting without end. */
  private async waitForTerminate(slot: WorkerSlot, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        slot.worker.terminate().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Calls `wake` after each committed write that added events to one Turn's stream, whichever
   * module wrote it. Passing `'*'` subscribes to growth on any Turn stream. It carries no content
   * and no authority: the reader always re-admits and reads what is stored.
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

  /** One post-commit hint for a write that raises a Gate, whichever operation raised it. */
  onPendingRequest(wake: () => void): () => void {
    this.pendingRequestReaders.add(wake);
    return () => {
      this.pendingRequestReaders.delete(wake);
    };
  }

  private wakeTurnStreamReaders(turnIds: Iterable<string>): void {
    const list = [...turnIds];
    for (const turnId of list) {
      if (turnId === '*') continue;
      for (const wake of [...(this.turnStreamReaders.get(turnId) ?? [])]) wake();
    }
    if (list.length > 0) {
      for (const wake of [...(this.turnStreamReaders.get('*') ?? [])]) wake();
    }
  }

  /**
   * Sends one call for a database as soon as nothing holds it. A Core operation can also read the
   * database of a frozen Workspace; the worker then refuses before it starts, and the call waits too.
   */
  private async dispatch(
    target: StorageDbTarget,
    call:
      | { readonly kind: 'open' | 'checkpoint' }
      | { readonly kind: 'read'; readonly op: string; readonly payload: unknown }
      | {
          readonly kind: 'write';
          readonly op: string;
          readonly payload: unknown;
          readonly replayOnly?: true | undefined;
        },
    options: CoreStorageReadOptions & Pick<CoreStorageWriteOptions, 'failOnFrozen'>
  ): Promise<Extract<StorageWorkerReply, { ok: true }>> {
    assertValidTarget(target);
    const deadline = this.resolveSubmissionDeadline(options.timeoutMs);
    for (;;) {
      this.assertPreSendAvailable(options.signal, deadline);
      while (this.isHeld(target.dbKey))
        await this.waitForHold(target.dbKey, deadline, options.signal);
      assertTargetNotHeld(this.dataRoot, target);
      this.assertPreSendAvailable(options.signal, deadline);
      try {
        const coreMode = coreModeByRoot.get(this.dataRoot);
        return await this.send(
          {
            id: this.allocateId(),
            dbKey: target.dbKey,
            dbPath: target.dbPath,
            scope: target.scope,
            ...(target.generation !== undefined ? { generation: target.generation } : {}),
            ...call,
            ...(call.kind !== 'open' && call.kind !== 'checkpoint' && coreMode !== undefined
              ? { coreMode }
              : {}),
            ...(call.kind === 'open' || call.kind === 'checkpoint'
              ? {}
              : { deadlineAtMs: deadline.deadlineMs, originBudgetMs: deadline.originBudgetMs }),
          },
          {
            mutating: call.kind === 'write' && call.replayOnly !== true,
            invalidatesLifecycleOnUnknown:
              target.scope === 'core' && call.kind === 'write' && call.replayOnly !== true,
            deadline,
            signal: options.signal,
          }
        );
      } catch (error) {
        if (
          !(error instanceof ControlStoreWorkerError) ||
          error.code !== 'frozen' ||
          error.commit !== 'not-committed'
        ) {
          throw error;
        }
        const heldDbKey = databaseHeldKeyOf(error);
        if (heldDbKey !== undefined) {
          await this.waitForHold(heldDbKey, deadline, options.signal);
          continue;
        }
        if (options.failOnFrozen) {
          throw error;
        }
        if (this.holds.size > 0)
          await this.waitFor(Promise.race(this.holds.values()), deadline, options.signal);
      }
    }
  }

  /** The Light Apps of a Workspace share its hold. */
  private holdKey(dbKey: string): string {
    const workspaceId = workspaceIdOf(dbKey);
    return workspaceId === null ? dbKey : `workspace:${workspaceId}`;
  }

  private isHeld(dbKey: string): boolean {
    return this.holds.has(this.holdKey(dbKey));
  }

  /** The caller checks `isHeld` in the same turn of the event loop, so no other caller comes between. */
  private hold(dbKey: string): () => void {
    let settle!: () => void;
    this.holds.set(
      dbKey,
      new Promise<void>((resolveHold) => {
        settle = resolveHold;
      })
    );
    return () => {
      this.holds.delete(dbKey);
      settle();
      this.releaseClosedClientIfIdle();
    };
  }

  private insideOf(workspaceId: string): { entries: number; freezes: number } {
    let inside = this.inside.get(workspaceId);
    if (!inside) {
      inside = { entries: 0, freezes: 0 };
      this.inside.set(workspaceId, inside);
    }
    return inside;
  }

  private dropInside(workspaceId: string, inside: { entries: number; freezes: number }): void {
    if (inside.entries === 0 && inside.freezes === 0) this.inside.delete(workspaceId);
  }

  private assertOpenForAdmission(): void {
    if (this.closed || this.excludedForReplacement || this.atRestProofPending) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
  }

  private async waitUntil(
    isDone: () => boolean,
    deadline: AbsoluteMonotonicDeadline,
    signal: AbortSignal | undefined
  ): Promise<void> {
    while (!isDone()) {
      this.assertPreSendAvailable(signal, deadline);
      await new Promise<void>((resolveWait) => scheduleMonotonicTimer(resolveWait, 5));
    }
    this.assertPreSendAvailable(signal, deadline);
  }

  private waitForCountedActivityDrain(deadline: AbsoluteMonotonicDeadline): Promise<void> {
    if (!this.hasCountedActivity()) return Promise.resolve();
    return new Promise((resolveDrain) => {
      const check = () => {
        if (!this.hasCountedActivity() || !hasRemainingTime(deadline)) {
          resolveDrain();
          return;
        }
        scheduleMonotonicTimer(check, Math.min(10, Math.ceil(remainingTimeMs(deadline))));
      };
      check();
    });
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
    if (
      (!allowWhileClosed && this.closed) ||
      (this.atRestProofPending && !allowWhileClosed) ||
      signal?.aborted
    ) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    if (!hasRemainingTime(deadline)) {
      throw new ControlStoreWorkerError('busy', 'not-committed');
    }
  }

  private async waitForHold(
    dbKey: string,
    deadline: AbsoluteMonotonicDeadline,
    signal: AbortSignal | undefined
  ): Promise<void> {
    const hold = this.holds.get(this.holdKey(dbKey));
    if (hold) await this.waitFor(hold, deadline, signal);
  }

  private waitFor(
    event: Promise<void>,
    deadline: AbsoluteMonotonicDeadline,
    signal: AbortSignal | undefined
  ): Promise<void> {
    return new Promise<void>((resolveWait, rejectWait) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error) => {
        cancelMonotonicTimer(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) rejectWait(error);
        else resolveWait();
      };
      const onAbort = () => finish(new ControlStoreWorkerError('unavailable', 'not-committed'));
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const armTimeout = () => {
        const remaining = remainingTimeMs(deadline);
        if (remaining <= 0) return finish(new ControlStoreWorkerError('busy', 'not-committed'));
        timer = scheduleMonotonicTimer(armTimeout, Math.max(1, Math.ceil(remaining)));
      };
      armTimeout();
      void event.then(() => finish());
    });
  }

  private ensureWorker(): WorkerSlot {
    if (this.closed) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    if (this.activeWorker && !this.activeWorker.failed && !this.activeWorker.exited) {
      return this.activeWorker;
    }
    // A-FLT-55: start a replacement only after confirmed exit of the previous incarnation.
    for (const slot of this.liveSlots) {
      if (!slot.exited) {
        throw new ControlStoreWorkerError('unavailable', 'not-committed');
      }
    }

    const worker = this.spawnWorker(this.dataRoot);
    worker.unref();
    const pending = new Map<number, PendingCall>();
    const slot: WorkerSlot = { worker, pending, exited: false, failed: false };

    worker.on('message', (reply: StorageWorkerReply) => {
      // The write is committed even when its caller stopped waiting for the answer (D4).
      if (reply.ok && reply.lifecycleProjections) {
        replaceWorkspaceLifecycleProjection(this.dataRoot, reply.lifecycleProjections);
      } else if (reply.invalidateLifecycleProjection) {
        invalidateWorkspaceLifecycleProjection(this.dataRoot);
      }
      if (reply.ok && reply.grownTurnStreams) this.wakeTurnStreamReaders(reply.grownTurnStreams);
      if (reply.ok && reply.pendingRequest) {
        for (const wake of this.pendingRequestReaders) {
          try {
            wake();
          } catch {
            // Losing a hint must not change the reply to the committed write.
          }
        }
      }
      const entry = pending.get(reply.id);
      if (!entry) return;
      pending.delete(reply.id);
      entry.cleanup();
      if (reply.ok) {
        entry.resolve(reply);
      } else {
        if (
          entry.invalidatesLifecycleOnUnknown &&
          reply.error.kind === 'ControlStoreWorkerError' &&
          reply.error.commit !== 'not-committed'
        ) {
          invalidateWorkspaceLifecycleProjection(this.dataRoot);
        }
        reportStoredDamage(reply.error);
        entry.reject(deserializeStorageError(reply.error, mapOperationRefusal));
      }
    });

    worker.on('error', () => {
      slot.failed = true;
      // Error is not exit: keep occupancy and refuse a replacement until confirmed exit.
      this.settleWorkerPending(pending, { confirmedExit: slot.exited });
    });

    worker.on('exit', () => {
      this.settleWorkerPending(pending, { confirmedExit: true });
      this.observeWorkerExit(slot);
    });

    for (const workspaceId of this.frozen) {
      // A new worker has nothing open; restore freeze exclusion without opening Core.
      worker.postMessage({
        id: this.allocateId(),
        kind: 'freeze',
        workspaceId,
        step: this.freezes.has(workspaceId) ? 'restore-held' : 'restore-closing',
      } satisfies StorageWorkerRequest);
    }
    for (const dbKey of this.heldDbs) {
      worker.postMessage({
        id: this.allocateId(),
        kind: 'hold',
        dbKey,
      } satisfies StorageWorkerRequest);
    }
    this.liveSlots.add(slot);
    this.activeWorker = slot;
    return slot;
  }

  private send(
    request: StorageWorkerRequest,
    options: {
      readonly mutating: boolean;
      readonly invalidatesLifecycleOnUnknown?: boolean | undefined;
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
      // A cancelled caller stops waiting. A posted mutation still belongs to the backup
      // drain until its actual reply or the end of this worker.
      const leave =
        options.mutating && this.isInFileWriter() ? this.enter(FILE_WRITERS) : undefined;
      const stopWaiting = () => {
        cancelMonotonicTimer(timer);
        timer = undefined;
        options.signal?.removeEventListener('abort', onPostDispatchAbort);
      };
      const onPostDispatchAbort = () => {
        if (!slot.pending.has(request.id)) return;
        if (!options.mutating) slot.pending.delete(request.id);
        stopWaiting();
        if (options.invalidatesLifecycleOnUnknown) {
          invalidateWorkspaceLifecycleProjection(this.dataRoot);
        }
        rejectPromise(
          new ControlStoreWorkerError('unavailable', options.mutating ? 'unknown' : 'not-committed')
        );
      };
      const cleanup = () => {
        stopWaiting();
        leave?.();
      };
      slot.pending.set(request.id, {
        kind: request.kind,
        mutating: options.mutating,
        ...(options.invalidatesLifecycleOnUnknown ? { invalidatesLifecycleOnUnknown: true } : {}),
        resolve: resolvePromise,
        reject: rejectPromise,
        stopWaiting,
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
        if (!options.mutating) slot.pending.delete(request.id);
        stopWaiting();
        if (options.invalidatesLifecycleOnUnknown) {
          invalidateWorkspaceLifecycleProjection(this.dataRoot);
        }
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

  private settleWorkerPending(
    pending: Map<number, PendingCall>,
    options: { readonly confirmedExit: boolean }
  ): void {
    const entries = [...pending.entries()];
    if (options.confirmedExit) {
      pending.clear();
    }
    for (const [id, entry] of entries) {
      if (options.confirmedExit || !entry.mutating) {
        pending.delete(id);
        entry.cleanup();
      } else {
        // Worker error or rejected termination is not settlement: bound the caller
        // with unknown and keep occupancy until reply or confirmed exit.
        entry.stopWaiting();
      }
      if (entry.invalidatesLifecycleOnUnknown) {
        invalidateWorkspaceLifecycleProjection(this.dataRoot);
      }
      entry.reject(
        new ControlStoreWorkerError('unavailable', entry.mutating ? 'unknown' : 'not-committed')
      );
    }
    // A lost worker may have committed a write that it could not report.
    this.wakeTurnStreamReaders([...this.turnStreamReaders.keys()]);
  }

  /** True while admitted work may still change this root. */
  private holdsOccupancy(): boolean {
    for (const slot of this.liveSlots) {
      for (const entry of slot.pending.values()) {
        if (entry.mutating) return true;
      }
    }
    return false;
  }

  /** True while counted file/Workspace work, holds, freezes, or backup pauses remain active on this root. */
  private hasCountedActivity(): boolean {
    if (
      this.holds.size > 0 ||
      this.heldDbs.size > 0 ||
      this.pauses > 0 ||
      this.frozen.size > 0 ||
      this.freezes.size > 0
    ) {
      return true;
    }
    for (const entry of this.inside.values()) {
      if (entry.entries > 0 || entry.freezes > 0) return true;
    }
    return false;
  }

  /** True after shutdown closed admission on this client. */
  isClosed(): boolean {
    return this.closed;
  }

  /** The registry keeps this client while occupancy, counted activity, replacement exclusion, or an unexited worker remains. */
  keepsRoot(): boolean {
    if (this.excludedForReplacement) return true;
    if (this.holdsOccupancy()) return true;
    if (this.hasCountedActivity()) return true;
    for (const slot of this.liveSlots) {
      if (!slot.exited) return true;
    }
    return false;
  }

  /** Creates a closed sentinel client that excludes same-process admission during offline replacement. */
  static createReplacementExclusion(dataRoot: string): CoreStorageClient {
    const client = new CoreStorageClient(dataRoot);
    client.closed = true;
    client.excludedForReplacement = true;
    return client;
  }

  /**
   * Transitions an existing registered client into replacement exclusion after proving no active
   * work, hold, freeze, pause, pending shutdown, failed worker, or unexited worker remains.
   * Never weakens `shutdown()` or certifies a damaged predecessor on disk as clean at rest.
   */
  async excludeForReplacement(
    options: { readonly drainTimeoutMs?: number | undefined } = {}
  ): Promise<void> {
    if (this.excludedForReplacement) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    if (this.shutdownInFlight || this.atRestProofPending) {
      throw new ControlStoreWorkerError('unavailable', 'unknown');
    }
    if (this.holdsOccupancy() || this.hasCountedActivity()) {
      throw new ControlStoreWorkerError('busy', 'not-committed');
    }
    const slots = [...this.liveSlots];
    for (const slot of slots) {
      if (slot.failed) {
        throw new ControlStoreWorkerError('unavailable', 'unknown');
      }
      if (slot.pending.size > 0) {
        throw new ControlStoreWorkerError('busy', 'not-committed');
      }
    }
    this.closed = true;
    this.excludedForReplacement = true;
    if (slots.length === 0) return;

    const drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
    try {
      const closeError = await this.closeAndTerminateWorkers(slots, {
        drain: false,
        drainTimeoutMs,
      });
      if (this.liveSlots.size > 0 || this.holdsOccupancy() || this.hasCountedActivity()) {
        throw closeError ?? new ControlStoreWorkerError('unavailable', 'unknown');
      }
      if (closeError !== undefined) {
        throw closeError;
      }
    } catch (error) {
      this.excludedForReplacement = false;
      this.releaseClosedClientIfIdle();
      throw error;
    }
  }

  /** Releases same-process replacement exclusion after the swap or rollback completes. */
  releaseReplacementExclusion(): void {
    this.excludedForReplacement = false;
    this.releaseClosedClientIfIdle();
  }

  /** Confirmed exit ends occupancy for that incarnation and permits a later replacement. */
  private observeWorkerExit(slot: WorkerSlot): void {
    slot.exited = true;
    this.liveSlots.delete(slot);
    if (this.activeWorker === slot) this.activeWorker = undefined;
    this.releaseClosedClientIfIdle();
  }

  /** After confirmed exit, a closed client must not block ordinary reuse of a healthy root. */
  private releaseClosedClientIfIdle(): void {
    if (!this.closed || this.keepsRoot() || this.atRestProofPending) return;
    const key = resolve(this.dataRoot);
    if (clientsByRoot.get(key) === this) clientsByRoot.delete(key);
  }

  keepsUnprovedRoot(): boolean {
    return this.atRestProofPending;
  }
}

function spawnStorageWorker(dataRoot: string): Worker {
  const workerData = { dataRoot: resolve(dataRoot) };
  if (import.meta.url.endsWith('.ts')) {
    if (process.env.VITEST === 'true') {
      return new Worker(
        join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'storage-worker-entry.bundle.mjs'),
        { workerData }
      );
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

const AT_REST_UNPROVED = 'databases not proved closed at rest; the next start recovers them';

function atRestUnproved(unsettledScopes?: readonly string[] | null): ControlStoreWorkerError {
  const error = new ControlStoreWorkerError('unavailable', 'unknown', undefined, undefined, null, {
    cause: new Error(AT_REST_UNPROVED),
  });
  if (unsettledScopes && unsettledScopes.length > 0) {
    error.message = `${AT_REST_UNPROVED} (${unsettledScopes.join(', ')})`;
  }
  return error;
}

const clientsByRoot = new Map<string, CoreStorageClient>();
const coreModeByRoot = new Map<string, 'local' | 'server'>();

/**
 * Registers the authoritative running Core mode (`local` | `server`) for one data root at boot so
 * off-Main storage operations can verify local-deployment authority without trusting caller inputs.
 */
export function configureCoreStorageMode(dataRoot: string, mode: 'local' | 'server'): void {
  coreModeByRoot.set(resolve(dataRoot), mode);
}

/** Returns the single off-Main `CoreStorageClient` owning one data root. */
export function getCoreStorageClient(dataRoot: string): CoreStorageClient {
  const key = resolve(dataRoot);
  let client = clientsByRoot.get(key);
  if (client?.isClosed() && !client.keepsRoot() && !client.keepsUnprovedRoot()) {
    clientsByRoot.delete(key);
    client = undefined;
  }
  if (!client) {
    client = new CoreStorageClient(key);
    clientsByRoot.set(key, client);
  }
  return client;
}

/**
 * Excludes same-process storage admission for `dataRoot` in the single client registry while an
 * offline restore replaces the target directory. Refuses busy, shutting-down, failed, or unexited
 * owners without weakening `shutdownCoreStorageClient` or certifying a damaged predecessor as
 * clean at rest.
 */
export async function withDataRootReplacementExclusion<T>(
  dataRoot: string,
  fn: () => Promise<T>,
  options?: { readonly drainTimeoutMs?: number | undefined }
): Promise<T> {
  const key = resolve(dataRoot);
  const existing = clientsByRoot.get(key);
  let sentinel: CoreStorageClient;
  if (existing) {
    if (existing.isClosed() && !existing.keepsRoot() && !existing.keepsUnprovedRoot()) {
      clientsByRoot.delete(key);
      sentinel = CoreStorageClient.createReplacementExclusion(key);
      clientsByRoot.set(key, sentinel);
    } else {
      await existing.excludeForReplacement(options);
      sentinel = existing;
    }
  } else {
    sentinel = CoreStorageClient.createReplacementExclusion(key);
    clientsByRoot.set(key, sentinel);
  }
  try {
    return await fn();
  } finally {
    coreModeByRoot.delete(key);
    sentinel.releaseReplacementExclusion();
  }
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
  let client = clientsByRoot.get(key);
  if (!client) {
    // Inspection without a registered owner lets a successor open mid-proof.
    client = new CoreStorageClient(key);
    clientsByRoot.set(key, client);
  }
  try {
    await client.shutdown(options);
  } finally {
    // Keep the client while occupancy remains, proof is running, or the root is unproved.
    if (clientsByRoot.get(key) === client && !client.keepsRoot() && !client.keepsUnprovedRoot()) {
      clientsByRoot.delete(key);
    }
    coreModeByRoot.delete(key);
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
      // Dropping the client while occupancy remains or a worker has not exited lets a successor start too early.
      if (clientsByRoot.get(key) === client && !client.keepsRoot() && !client.keepsUnprovedRoot()) {
        clientsByRoot.delete(key);
      }
      coreModeByRoot.delete(key);
    }
  }
}
