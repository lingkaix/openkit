/**
 * Occupancy of a data root: admitted work may still change the root from the admission of a
 * mutating call until its reply, or until the storage client of the root observes the confirmed
 * exit of that worker (A-FLT-55, A-FLT-59, A-STO-17, A-STO-19, A-STO-24, A-STO-34).
 *
 * The cases go through the owner interface of the root: getCoreStorageClient,
 * shutdownCoreStorageClient and withoutFileWriters. The storage worker thread is the one test
 * double: this file replaces the Worker class of node:worker_threads with an in-process worker on
 * the real storage registry, whose replies, errors, exit and termination the case decides.
 */
import { EventEmitter } from 'node:events';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditStorageOperations, prepareAuditEvent } from '../audit-events.js';
import { configStorageOperations } from '../config/config-storage-operations.js';
import { storageOperationRegistry } from '../storage-worker-entry.js';
import {
  type CoreStorageClient,
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import { wireStorageWorker } from './storage-worker.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

const spawn = vi.hoisted(() => ({
  worker: undefined as undefined | ((dataRoot: string) => unknown),
}));

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  function Worker(url: string | URL, options?: { workerData?: { dataRoot?: string } }) {
    const dataRoot = options?.workerData?.dataRoot;
    if (spawn.worker && dataRoot) return spawn.worker(dataRoot);
    return new actual.Worker(url, options);
  }
  return { ...actual, Worker };
});

const MEMBER = 'usr_00000000-0000-7000-8000-000000000001';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type TerminateMode = 'exit' | 'reject' | 'wait';

/** What the next worker does; set by each case before the effect. */
interface Control {
  holdNextWrite: boolean;
  failClose: boolean;
  terminate: TerminateMode;
  readonly writePosted: ReturnType<typeof deferred>;
  readonly releaseWrite: ReturnType<typeof deferred>;
  readonly terminateStarted: ReturnType<typeof deferred>;
  readonly releaseTerminate: ReturnType<typeof deferred>;
  readonly workers: ControlledWorker[];
}

class ControlledWorker extends EventEmitter {
  private readonly channel = new MessageChannel();
  private exited = false;
  closeCalls = 0;
  terminateCalls = 0;

  constructor(
    dataRoot: string,
    private readonly control: Control
  ) {
    super();
    wireStorageWorker(this.channel.port2, storageOperationRegistry, { dataRoot });
    this.channel.port1.on('message', (reply) => this.emit('message', reply));
  }

  postMessage(message: { readonly id: number; readonly kind: string }): void {
    if (message.kind === 'close') this.closeCalls += 1;
    if (this.control.holdNextWrite && message.kind === 'write') {
      this.control.holdNextWrite = false;
      this.control.writePosted.resolve();
      void this.control.releaseWrite.promise.then(() => this.channel.port1.postMessage(message));
      return;
    }
    if (this.control.failClose && message.kind === 'close') {
      queueMicrotask(() =>
        this.emit('message', {
          id: message.id,
          ok: false,
          error: { kind: 'ControlStoreWorkerError', code: 'unavailable', commit: 'unknown' },
        })
      );
      return;
    }
    this.channel.port1.postMessage(message);
  }

  async terminate(): Promise<number> {
    this.terminateCalls += 1;
    this.control.terminateStarted.resolve();
    if (this.control.terminate === 'reject') throw new Error('The worker did not stop.');
    if (this.control.terminate === 'wait') await this.control.releaseTerminate.promise;
    this.exit();
    return 1;
  }

  /** The worker reports an error and keeps running. */
  fail(): void {
    this.emit('error', new Error('The worker failed.'));
  }

  /** The worker thread has ended. */
  exit(): void {
    if (this.exited) return;
    this.exited = true;
    this.channel.port1.close();
    this.channel.port2.close();
    this.emit('exit', 1);
  }

  unref(): this {
    return this;
  }

  ref(): this {
    return this;
  }
}

let control: Control;
let fixture: StorageFixture;

beforeEach(() => {
  control = {
    holdNextWrite: false,
    failClose: false,
    terminate: 'exit',
    writePosted: deferred(),
    releaseWrite: deferred(),
    terminateStarted: deferred(),
    releaseTerminate: deferred(),
    workers: [],
  };
  spawn.worker = (dataRoot) => {
    const worker = new ControlledWorker(dataRoot, control);
    control.workers.push(worker);
    return worker;
  };
  fixture = createStorageFixture([MEMBER]);
});

afterEach(async () => {
  control.terminate = 'exit';
  control.failClose = false;
  control.releaseWrite.resolve();
  control.releaseTerminate.resolve();
  await shutdownAllCoreStorageClients().catch(() => undefined);
  for (const worker of control.workers) worker.exit();
  await shutdownAllCoreStorageClients().catch(() => undefined);
  spawn.worker = undefined;
  fixture.workspace.close();
  fixture.core.close();
  await fixture.close();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function root(): CoreStorageClient {
  return getCoreStorageClient(fixture.dataRoot);
}

/** A counted file writer posts one write to the Core database. */
function postFileWrite(client: CoreStorageClient) {
  return client.asFileWriter(() =>
    client.write(coreTarget(fixture.dataRoot), auditStorageOperations.ops.record, {
      dbKey: 'core',
      event: prepareAuditEvent({ action: 'probe', outcome: 'succeeded', summary: 'Probe.' }),
    })
  );
}

function read(client: CoreStorageClient) {
  return client.read(coreTarget(fixture.dataRoot), auditStorageOperations.ops.list, {
    dbKey: 'core',
    caller: CORE_CALLER,
  });
}

function outcome(work: Promise<unknown>) {
  return work.then(
    () => 'resolved' as const,
    () => 'rejected' as const
  );
}

/** A backup started through the registered client of the root; it records whether it ran. */
function startBackup() {
  const state = { ran: false };
  const done = root()
    .withoutFileWriters(async () => {
      state.ran = true;
    })
    .catch(() => undefined);
  return { state, done };
}

describe('occupancy of a data root by posted storage work', () => {
  it('keeps a backup out after a worker error until the posted write replies', async () => {
    const client = root();
    control.holdNextWrite = true;
    const posted = postFileWrite(client);
    await control.writePosted.promise;
    control.workers[0]!.fail();
    await expect(posted).rejects.toMatchObject({ code: 'unavailable', commit: 'unknown' });

    const backup = startBackup();
    await settle();
    expect(backup.state.ran).toBe(false);
    control.releaseWrite.resolve();
    await backup.done;
    expect(backup.state.ran).toBe(true);
  });

  it('starts no second worker for a read after a worker error until the first worker exits', async () => {
    const client = root();
    control.holdNextWrite = true;
    const posted = outcome(postFileWrite(client));
    await control.writePosted.promise;
    control.workers[0]!.fail();
    const readAfterError = outcome(read(root()));
    await settle();
    expect(control.workers).toHaveLength(1);

    control.workers[0]!.exit();
    await readAfterError;
    expect(await outcome(read(root()))).toBe('resolved');
    expect(await posted).toBe('rejected');
  });

  it('keeps the root through a shutdown whose terminate is rejected, and serves it again after the exit', async () => {
    const client = root();
    control.holdNextWrite = true;
    control.terminate = 'reject';
    const posted = postFileWrite(client);
    await control.writePosted.promise;
    await expect(shutdownCoreStorageClient(fixture.dataRoot)).rejects.toBeTruthy();
    await expect(posted).rejects.toMatchObject({ commit: 'unknown' });
    expect(root()).toBe(client);

    const backup = startBackup();
    await settle();
    expect(backup.state.ran).toBe(false);
    expect(control.workers).toHaveLength(1);

    control.terminate = 'exit';
    control.workers[0]!.exit();
    await backup.done;
    expect(await outcome(read(root()))).toBe('resolved');
    const after = startBackup();
    await after.done;
    expect(after.state.ran).toBe(true);
  });

  it('starts no second worker after terminate is rejected without exit, even with no posted work', async () => {
    const client = root();
    await read(client);
    control.terminate = 'reject';
    await expect(shutdownCoreStorageClient(fixture.dataRoot)).rejects.toBeTruthy();

    const readBeforeExit = outcome(read(root()));
    await settle();
    expect(control.workers).toHaveLength(1);

    control.terminate = 'exit';
    control.workers[0]!.exit();
    await readBeforeExit;
    expect(await outcome(read(root()))).toBe('resolved');
  });

  it('counts an ordinary posted mutation: after abort, worker error and rejected terminate a backup stays out until the exit', async () => {
    const client = root();
    const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
      access: 'write',
    });
    control.holdNextWrite = true;
    control.terminate = 'reject';
    const abort = new AbortController();
    const posted = client.write(
      target,
      configStorageOperations.ops.recordTurnConfigRefs,
      {
        workspaceId: fixture.workspaceId,
        turnId: 'trn_00000000-0000-7000-8000-000000000001',
        refs: [
          {
            key: {
              scopeKind: 'workspace',
              ownerId: fixture.workspaceId,
              kind: 'workspace.settings',
              instanceId: 'default',
            },
            revisionId: 'rev_00000000-0000-7000-8000-000000000001',
            documentDigest: '0'.repeat(64),
          },
        ],
      },
      { signal: abort.signal }
    );
    await control.writePosted.promise;
    abort.abort();
    await expect(posted).rejects.toMatchObject({ commit: 'unknown' });

    // While the client is still open, the aborted posted mutation alone must keep backups out.
    const backupBeforeShutdown = startBackup();
    await settle();
    expect(backupBeforeShutdown.state.ran).toBe(false);

    control.workers[0]!.fail();
    await expect(shutdownCoreStorageClient(fixture.dataRoot)).rejects.toBeTruthy();
    expect(root()).toBe(client);
    expect(backupBeforeShutdown.state.ran).toBe(false);

    const backup = startBackup();
    await settle();
    expect(backup.state.ran).toBe(false);
    expect(control.workers).toHaveLength(1);

    control.terminate = 'exit';
    control.workers[0]!.exit();
    await Promise.all([backupBeforeShutdown.done, backup.done]);
    expect(backupBeforeShutdown.state.ran).toBe(false);
    const after = startBackup();
    await after.done;
    expect(after.state.ran).toBe(true);
  });

  it('keeps a backup out while a second shutdown waits on a pending terminate', async () => {
    const client = root();
    control.holdNextWrite = true;
    control.terminate = 'wait';
    const posted = outcome(postFileWrite(client));
    await control.writePosted.promise;
    const first = outcome(shutdownCoreStorageClient(fixture.dataRoot));
    await control.terminateStarted.promise;
    let secondSettled = false;
    const second = outcome(shutdownCoreStorageClient(fixture.dataRoot)).finally(() => {
      secondSettled = true;
    });
    expect(root()).toBe(client);
    const backup = startBackup();
    await settle();
    expect(secondSettled).toBe(false);
    expect(backup.state.ran).toBe(false);
    expect(control.workers).toHaveLength(1);

    control.releaseTerminate.resolve();
    await Promise.all([first, second, posted, backup.done]);
    const after = startBackup();
    await after.done;
    expect(after.state.ran).toBe(true);
  });

  it('serves a healthy root again after a failed close once the worker has exited', async () => {
    const client = root();
    await read(client);
    control.failClose = true;
    await expect(shutdownCoreStorageClient(fixture.dataRoot)).rejects.toMatchObject({
      code: 'unavailable',
      commit: 'unknown',
    });
    expect(control.workers[0]!.closeCalls).toBe(1);
    expect(control.workers[0]!.terminateCalls).toBe(1);

    // Close fixture handles so the replacement worker proves clean at-rest shutdown on its own.
    fixture.workspace.close();
    fixture.core.close();
    control.failClose = false;
    const successor = root();
    expect(successor).not.toBe(client);
    expect(await outcome(read(successor))).toBe('resolved');
    await expect(shutdownCoreStorageClient(fixture.dataRoot)).resolves.toBeUndefined();
  });

  it('never reports a clean shutdown after the worker failed before a verified close', async () => {
    await read(root());
    control.workers[0]!.fail();
    await expect(shutdownCoreStorageClient(fixture.dataRoot)).rejects.toBeTruthy();
  });

  it('never reports a clean shutdown when the worker exits while shutdown drains a posted write', async () => {
    const client = root();
    control.holdNextWrite = true;
    const posted = postFileWrite(client);
    await control.writePosted.promise;
    let shutdownSettled = false;
    const shutdown = shutdownCoreStorageClient(fixture.dataRoot, { drain: true }).finally(() => {
      shutdownSettled = true;
    });
    await settle();
    expect(shutdownSettled).toBe(false);
    expect(control.workers[0]!.terminateCalls).toBe(0);
    control.workers[0]!.exit();
    await expect(posted).rejects.toMatchObject({ commit: 'unknown' });
    await expect(shutdown).rejects.toMatchObject({ code: 'unavailable', commit: 'unknown' });
  });

  it('reports a shutdown whose terminate never settles as failed within the drain budget', async () => {
    fixture.workspace.close();
    fixture.core.close();
    await read(root());
    control.terminate = 'wait';
    const started = performance.now();
    const result = await Promise.race([
      outcome(shutdownCoreStorageClient(fixture.dataRoot, { drainTimeoutMs: 50 })),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 300)),
    ]);
    const elapsed = performance.now() - started;
    expect(result).toBe('rejected');
    expect(elapsed).toBeGreaterThanOrEqual(45);
    expect(elapsed).toBeLessThan(300);
  });
});
