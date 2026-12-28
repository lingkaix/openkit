/**
 * At-rest close of a data root: after every earlier storage worker has confirmed exit, a clean
 * shutdown, hold, freeze or backup is proved only from the databases on disk. A canonical live
 * database with a -wal, -shm or -journal sidecar, an orphan sidecar, or an inspection error is
 * unproved. Shutdown verifies and does not run a further close pass.
 *
 * The cases go through the registered storage client, shutdown of that client, Core start and stop,
 * and a worker-loss seam that replaces the Worker class of node:worker_threads. Sidecars and damage
 * may be written directly, because these are damage cases.
 */
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditStorageOperations, prepareAuditEvent } from '../audit-events.js';
import { recordShutdownAuditEvent } from '../bootstrap/audit.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { storageOperationRegistry } from '../storage-worker-entry.js';
import { disposeCores, seedTeam, startCore } from '../test-support/core-process.js';
import { sealDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from './core-write-entry.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
import { wireStorageWorker } from './storage-worker.js';
import {
  declareShutdownRejection,
  finishDeclaredShutdown,
} from './test-support/declared-shutdown-rejection.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { coreTarget, userTarget, workspaceTarget } from './workspace-target.js';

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
const UNPROVED = { code: 'unavailable', commit: 'unknown' };

interface Control {
  dropCloseReply: boolean;
  terminate: 'exit' | 'wait';
  readonly workers: ControlledWorker[];
}

class ControlledWorker extends EventEmitter {
  private readonly channel = new MessageChannel();
  private readonly kinds = new Map<number, string>();
  private exited = false;

  constructor(
    dataRoot: string,
    private readonly control: Control
  ) {
    super();
    wireStorageWorker(this.channel.port2, storageOperationRegistry, { dataRoot });
    this.channel.port1.on('message', (reply: { readonly id?: number; readonly ok?: boolean }) => {
      if (
        this.control.dropCloseReply &&
        reply.ok === true &&
        typeof reply.id === 'number' &&
        this.kinds.get(reply.id) === 'close'
      ) {
        this.control.dropCloseReply = false;
        this.exit();
        return;
      }
      this.emit('message', reply);
    });
  }

  postMessage(message: { readonly id: number; readonly kind: string }): void {
    this.kinds.set(message.id, message.kind);
    this.channel.port1.postMessage(message);
  }

  async terminate(): Promise<number> {
    if (this.control.terminate === 'wait') {
      await new Promise(() => undefined);
    }
    this.exit();
    return 1;
  }

  fail(): void {
    this.emit('error', new Error('The worker failed.'));
  }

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
const pinned: Database.Database[] = [];
const lockedDirs: string[] = [];

beforeEach(() => {
  control = { dropCloseReply: false, terminate: 'exit', workers: [] };
  spawn.worker = (dataRoot) => {
    const worker = new ControlledWorker(dataRoot, control);
    control.workers.push(worker);
    return worker;
  };
  fixture = createStorageFixture([MEMBER]);
  fixture.workspace.close();
  fixture.core.close();
});

afterEach(async () => {
  for (const db of pinned.splice(0)) db.close();
  for (const dir of lockedDirs.splice(0)) chmodSync(dir, 0o755);
  control.terminate = 'exit';
  for (const worker of control.workers) worker.exit();
  await finishDeclaredShutdown(fixture.dataRoot, [
    () => shutdownAllCoreStorageClients({ drain: true }),
    () => fixture.close(),
  ]);
  spawn.worker = undefined;
  await disposeCores();
});

function root() {
  return getCoreStorageClient(fixture.dataRoot);
}

function readCore() {
  return root().read(coreTarget(fixture.dataRoot), auditStorageOperations.ops.list, {
    dbKey: 'core',
    caller: CORE_CALLER,
  });
}

async function readWorkspace(): Promise<void> {
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'read' });
  await root().read(target, configStorageOperations.ops.listHeads, {
    scopeKind: 'workspace',
    ownerId: fixture.workspaceId,
    includeRemoved: true,
  });
}

function writeCore() {
  return root().write(coreTarget(fixture.dataRoot), auditStorageOperations.ops.record, {
    dbKey: 'core',
    event: prepareAuditEvent({ action: 'probe', outcome: 'succeeded', summary: 'Probe.' }),
  });
}

function workspacePath(generation = 1): string {
  return workspaceGenerationPath(
    join(fixture.dataRoot, 'workspaces', fixture.workspaceId),
    fixture.workspaceId,
    generation
  );
}

function pinWal(path: string): void {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(
    'CREATE TABLE IF NOT EXISTS at_rest_pin (id INTEGER PRIMARY KEY); INSERT INTO at_rest_pin DEFAULT VALUES;'
  );
  pinned.push(db);
}

function loseWorker(): void {
  control.workers[0]!.fail();
  control.workers[0]!.exit();
}

function listCopiedFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(full.slice(dir.length));
    }
  };
  walk(dir);
  return found.sort();
}

async function expectUnprovedShutdown(): Promise<void> {
  await expect(shutdownCoreStorageClient(fixture.dataRoot, { drain: true })).rejects.toMatchObject(
    UNPROVED
  );
  declareShutdownRejection(fixture.dataRoot);
}

describe('at-rest close after a lost storage worker', () => {
  it('rejects shutdown after a lost worker leaves a Workspace sidecar and Audit starts a replacement that opens only Core', async () => {
    await readWorkspace();
    loseWorker();
    pinWal(workspacePath());
    await recordShutdownAuditEvent({
      dataRoot: fixture.dataRoot,
      bootId: 'boot_at_rest_audit',
      reason: 'SIGTERM',
      stepsCompleted: ['storage.close'],
      deadlineForcedExit: false,
    });
    expect(control.workers.length).toBeGreaterThan(1);
    await expectUnprovedShutdown();
    expect(existsSync(`${workspacePath()}-wal`)).toBe(true);
  });

  it('rejects shutdown after a Core request opened a Workspace and the lost worker left that Workspace sidecar', async () => {
    await readCore();
    await readWorkspace();
    loseWorker();
    pinWal(workspacePath());
    await readCore();
    expect(control.workers.length).toBeGreaterThan(1);
    await expectUnprovedShutdown();
    expect(existsSync(`${workspacePath()}-wal`)).toBe(true);
  });

  it('rejects shutdown after a lost worker leaves a Core sidecar and no replacement starts', async () => {
    await writeCore();
    loseWorker();
    pinWal(coreDbPath(fixture.dataRoot));
    expect(control.workers).toHaveLength(1);
    await expectUnprovedShutdown();
    expect(existsSync(`${coreDbPath(fixture.dataRoot)}-wal`)).toBe(true);
  });

  it('accepts shutdown after a lost close reply when the disk has no sidecar', async () => {
    await readCore();
    control.dropCloseReply = true;
    await expect(root().closeDb('*', { checkpoint: true })).rejects.toBeTruthy();
    expect(existsSync(`${coreDbPath(fixture.dataRoot)}-wal`)).toBe(false);
    expect(existsSync(`${coreDbPath(fixture.dataRoot)}-shm`)).toBe(false);
    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).resolves.toBeUndefined();
  });

  it('rejects shutdown while a pinned Workspace sidecar remains, keeps the sidecar, and still rejects a second shutdown', async () => {
    await readWorkspace();
    pinWal(workspacePath());
    const client = root();
    let shutdownSettled = false;
    const shutdown = shutdownCoreStorageClient(fixture.dataRoot, { drain: true }).finally(() => {
      shutdownSettled = true;
    });
    const secondShutdown = shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    const openedDuringProof = readCore().then(
      () => shutdownSettled,
      () => true
    );
    await expect(shutdown).rejects.toMatchObject(UNPROVED);
    await expect(secondShutdown).rejects.toMatchObject(UNPROVED);
    expect(await openedDuringProof).toBe(true);
    expect(client.keepsRoot()).toBe(false);
    expect(existsSync(`${workspacePath()}-wal`)).toBe(true);
    await expect(readCore()).resolves.toBeDefined();
    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).rejects.toMatchObject(UNPROVED);
    declareShutdownRejection(fixture.dataRoot);
  });

  it('keeps rejecting reuse shutdown until the pinned sidecar is gone and a later close can prove the disk', async () => {
    await readWorkspace();
    pinWal(workspacePath());
    await expectUnprovedShutdown();
    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).rejects.toMatchObject(UNPROVED);
    for (const db of pinned.splice(0)) db.close();
    await readWorkspace();
    await root().closeDb(`workspace:${fixture.workspaceId}`);
    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).resolves.toBeUndefined();
  });

  it('rejects shutdown of a dirty database with an unsupported journal and leaves the files untouched', async () => {
    await readWorkspace();
    loseWorker();
    const path = workspacePath();
    pinWal(path);
    const journal = new Database(path);
    try {
      journal.exec(
        `CREATE TABLE IF NOT EXISTS __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash text NOT NULL, created_at numeric)`
      );
      journal.exec(
        `INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future-hash', 9999999999999)`
      );
    } finally {
      journal.close();
    }
    const before = readFileSync(path);
    await expectUnprovedShutdown();
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(existsSync(`${path}-wal`)).toBe(true);
  });

  it('rejects shutdown of a dirty database with corrupt pages and leaves the files untouched', async () => {
    await readWorkspace();
    loseWorker();
    const path = workspacePath();
    writeFileSync(path, 'not a database, and long enough to have content');
    writeFileSync(`${path}-wal`, 'wal');
    const damaged = readFileSync(path);
    await expectUnprovedShutdown();
    expect(readFileSync(path).equals(damaged)).toBe(true);
    expect(existsSync(`${path}-wal`)).toBe(true);
  });

  it('rejects shutdown of a dirty database with a missing main file and leaves the sidecar untouched', async () => {
    await readWorkspace();
    loseWorker();
    const path = workspacePath();
    writeFileSync(`${path}-wal`, 'wal');
    unlinkSync(path);
    await expectUnprovedShutdown();
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(`${path}-wal`, 'utf8')).toBe('wal');
  });

  it('refuses a hold when a lost worker left a User sidecar', async () => {
    addUserDatabase(fixture, MEMBER);
    const user = userTarget(fixture.dataRoot, MEMBER);
    await root().read(user, auditStorageOperations.ops.list, {
      dbKey: user.dbKey,
      caller: CORE_CALLER,
    });
    loseWorker();
    pinWal(userDbPath(fixture.dataRoot, MEMBER));
    await readCore();
    let held = false;
    await expect(
      root().withDatabaseHold(user.dbKey, async () => {
        held = true;
      })
    ).rejects.toMatchObject(UNPROVED);
    expect(held).toBe(false);
    expect(existsSync(`${userDbPath(fixture.dataRoot, MEMBER)}-wal`)).toBe(true);
    await expectUnprovedShutdown();
  });

  it('refuses a backup before copying when a Workspace sidecar remains', async () => {
    spawn.worker = undefined;
    const team = await seedTeam();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const liveWorkspace = workspaceGenerationPath(
        join(team.dataRoot, 'workspaces', team.workspaceId),
        team.workspaceId,
        1
      );
      const leftover = workspaceGenerationPath(
        join(team.dataRoot, 'workspaces', team.workspaceId),
        team.workspaceId,
        2
      );
      copyFileSync(liveWorkspace, leftover);
      pinWal(leftover);
      const backups = `${team.dataRoot}.backups`;
      const before = listCopiedFiles(backups);
      const backup = await core.call('backup.create', {}, team.administrator.session);
      expect(backup.status).toBe(400);
      expect(backup.body).toMatchObject({ code: 'data_root_backup_failed' });
      expect(listCopiedFiles(backups)).toEqual(before);
      expect(existsSync(`${leftover}-wal`)).toBe(true);
    } finally {
      await core.stop();
    }
  });

  it('refuses the backup seal when a captured database has paired WAL and SHM sidecars', async () => {
    spawn.worker = undefined;
    const team = await seedTeam();
    const backupRoot = join(team.dataRoot, '..', `seal-${team.workspaceId}`);
    mkdirSync(backupRoot, { recursive: true });
    const captured = await captureDataRoot({
      dataRoot: team.dataRoot,
      backupRoot,
      earlier: null,
      isHeld: true,
    });
    const coreCopy = coreDbPath(backupRoot);
    writeFileSync(`${coreCopy}-wal`, 'wal');
    writeFileSync(`${coreCopy}-shm`, 'shm');
    await expect(
      sealDataRootBackup({
        backupId: 'drb_00000000-0000-7000-8000-000000000001',
        backupRoot,
        captured,
        startedAt: '2026-12-28T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
  });

  it('fails closed when a User database directory cannot be inspected', async () => {
    addUserDatabase(fixture, MEMBER);
    await readCore();
    loseWorker();
    const dir = dirname(userDbPath(fixture.dataRoot, MEMBER));
    chmodSync(dir, 0);
    lockedDirs.push(dir);
    await expectUnprovedShutdown();
    let held = false;
    chmodSync(dir, 0o755);
    lockedDirs.pop();
    await readCore();
    chmodSync(dir, 0);
    lockedDirs.push(dir);
    await expect(
      root().withDatabaseHold(`user:${MEMBER}`, async () => {
        held = true;
      })
    ).rejects.toBeTruthy();
    expect(held).toBe(false);
  });

  it('refuses a freeze that tolerates corrupt cold databases when an orphan journal remains for a missing generation', async () => {
    await readWorkspace();
    const orphan = `${workspacePath(2)}-journal`;
    mkdirSync(dirname(orphan), { recursive: true });
    writeFileSync(orphan, 'orphan-journal');
    let ran = false;
    await expect(
      root().withWorkspaceFreeze(
        fixture.workspaceId,
        async () => {
          ran = true;
        },
        { tolerateCorruptCold: true }
      )
    ).rejects.toMatchObject(UNPROVED);
    expect(ran).toBe(false);
    expect(existsSync(orphan)).toBe(true);
    await expectUnprovedShutdown();
  });

  it('does not turn a damaged database with no sidecar into a shutdown refusal', async () => {
    await readWorkspace();
    await shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    const path = workspacePath();
    writeFileSync(path, 'not a database, and long enough to have content');
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);
    expect(existsSync(`${path}-journal`)).toBe(false);
    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).resolves.toBeUndefined();
    expect(
      await getCoreStorageClient(fixture.dataRoot).withWorkspaceFreeze(
        fixture.workspaceId,
        async () => 'ran'
      )
    ).toBe('ran');
    expect(readFileSync(path, 'utf8')).toContain('not a database');
  });

  it('never reports a clean shutdown when the worker failed and exited before a verified close', async () => {
    await readCore();
    loseWorker();
    pinWal(coreDbPath(fixture.dataRoot));
    await expectUnprovedShutdown();
  });
});
