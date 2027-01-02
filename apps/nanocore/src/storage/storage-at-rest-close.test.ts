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
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditStorageOperations, prepareAuditEvent } from '../audit-events.js';
import { recordShutdownAuditEvent } from '../bootstrap/audit.js';
import { configStorageOperations } from '../config/config-storage-operations.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import {
  admitPolicyWriteOffMain,
  type PolicyWriteAdmitInput,
  type PolicyWriteAdmitResult,
  readPolicyReviewedGenerationOffMain,
} from '../policy/policy-storage.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { storageOperationRegistry } from '../storage-worker-entry.js';
import { disposeCores, seedTeam } from '../test-support/core-process.js';
import {
  declareShutdownRejection,
  finishDeclaredShutdown,
} from '../test-support/declared-shutdown.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { createDataRootAdminOperationImplementations } from '../workspace/data-root-admin-operations.js';
import { sealDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { prepareDatabases } from './boot-preparation.js';
import { databasePathIsAtRest } from './cold-databases.js';
import { controlStoreFor, executeRunnerStatement } from './control-store.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from './core-write-entry.js';
import { bindCoreSqlite } from './db.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { withReadOnlySqliteInWorker } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { wireStorageWorker } from './storage-worker.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './test-support/local-user.js';
import {
  addUserDatabase,
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { coreTarget, userTarget, workspaceTarget } from './workspace-target.js';

const spawn = vi.hoisted(() => ({
  worker: undefined as undefined | ((dataRoot: string) => unknown),
}));

const inspection = vi.hoisted(() => ({
  pauseRoot: undefined as string | undefined,
  entered: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
}));

const backupWitness = vi.hoisted(() => ({
  capture: false,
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

vi.mock('./cold-databases.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cold-databases.js')>();
  return {
    ...actual,
    canonicalDatabasesAreAtRest: async (dataRoot: string) => {
      if (inspection.pauseRoot === dataRoot && inspection.wait) {
        inspection.entered?.();
        await inspection.wait;
      }
      return actual.canonicalDatabasesAreAtRest(dataRoot);
    },
  };
});

vi.mock('./file-worker-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./file-worker-client.js')>();
  return {
    ...actual,
    fileWorkerCaptureDataRoot: (input: Parameters<typeof actual.fileWorkerCaptureDataRoot>[0]) => {
      backupWitness.capture = true;
      return actual.fileWorkerCaptureDataRoot(input);
    },
  };
});

const MEMBER = FIXTURE_LOCAL_USER_ID;
const UNPROVED = { code: 'unavailable', commit: 'unknown' };
const ADMISSION_REFUSED = { code: 'unavailable', commit: 'not-committed' };

interface Control {
  dropCloseReply: boolean;
  terminate: 'exit' | 'wait';
  readonly workers: ControlledWorker[];
}

class ControlledWorker extends EventEmitter {
  private readonly channel = new MessageChannel();
  private readonly kinds = new Map<number, string>();
  private exited = false;
  private portClosed = false;
  private readonly closed: Promise<void>;
  readonly posted: Array<{ readonly kind: string; readonly dbKey?: string }> = [];
  terminateAt = -1;

  constructor(
    dataRoot: string,
    private readonly control: Control
  ) {
    super();
    let resolveClosed!: () => void;
    this.closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    wireStorageWorker(this.channel.port2, storageOperationRegistry, { dataRoot });
    this.channel.port2.on('close', () => {
      this.portClosed = true;
      resolveClosed();
    });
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

  postMessage(message: {
    readonly id: number;
    readonly kind: string;
    readonly dbKey?: string;
  }): void {
    this.kinds.set(message.id, message.kind);
    this.posted.push(
      message.dbKey === undefined
        ? { kind: message.kind }
        : { kind: message.kind, dbKey: message.dbKey }
    );
    this.channel.port1.postMessage(message);
  }

  async terminate(): Promise<number> {
    this.terminateAt = this.posted.length;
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

  async quiesce(): Promise<void> {
    if (!this.portClosed) await this.closed;
    await settle();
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
const extraRoots: string[] = [];

beforeEach(() => {
  control = { dropCloseReply: false, terminate: 'exit', workers: [] };
  inspection.pauseRoot = undefined;
  inspection.entered = undefined;
  inspection.wait = undefined;
  backupWitness.capture = false;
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
  inspection.pauseRoot = undefined;
  inspection.wait = undefined;
  for (const db of pinned.splice(0)) db.close();
  for (const dir of lockedDirs.splice(0)) chmodSync(dir, 0o755);
  control.terminate = 'exit';
  for (const worker of control.workers) worker.exit();
  try {
    await finishDeclaredShutdown(fixture.dataRoot, [
      () => shutdownAllCoreStorageClients({ drain: true }),
      () => fixture.close(),
    ]);
  } finally {
    rmSync(fixture.dataRoot, { recursive: true, force: true });
    for (const root of extraRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
  spawn.worker = undefined;
  await disposeCores();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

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

function arrangePolicyActor(): void {
  const sqlite = new Database(coreDbPath(fixture.dataRoot));
  try {
    expect(ensureLocalUser(bindCoreSqlite(sqlite, fixture.dataRoot))).toBe(FIXTURE_LOCAL_USER_ID);
  } finally {
    sqlite.close();
  }
  initializeFixturePolicy(fixture);
}

async function openWorkspaceThroughPolicyWrite(): Promise<PolicyWriteAdmitResult> {
  const { reviewedGeneration } = await readPolicyReviewedGenerationOffMain(fixture.dataRoot);
  const digest = policyDigest(EMPTY_POLICY_DOCUMENT);
  const input: PolicyWriteAdmitInput = {
    actor: { kind: 'local', userId: MEMBER },
    serverMode: true,
    loadedPolicyDocument: EMPTY_POLICY_DOCUMENT,
    proposedDocument: EMPTY_POLICY_DOCUMENT,
    baseRevision: digest,
    proposedRevision: digest,
    decisionId: allocateEntityId('pd'),
    candidateArtifactId: allocateEntityId('ar'),
    proposalDigest: digest,
    requestId: randomUUID(),
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
    expectedReviewedGeneration: reviewedGeneration,
    affectedWorkspaces: [{ workspaceId: fixture.workspaceId, expectedGeneration: 1 }],
  };
  return admitPolicyWriteOffMain(fixture.dataRoot, input);
}

function workspacePath(generation = 1): string {
  return workspaceGenerationPath(
    join(fixture.dataRoot, 'workspaces', fixture.workspaceId),
    fixture.workspaceId,
    generation
  );
}

function sidecarPresent(path: string): boolean {
  return existsSync(`${path}-wal`) || existsSync(`${path}-shm`) || existsSync(`${path}-journal`);
}

/** Holds the database open without planting a table, a row, or a journal mode. */
function holdOpen(path: string): void {
  const db = new Database(path, { readonly: true });
  db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
  pinned.push(db);
}

async function loseWorker(): Promise<void> {
  const worker = control.workers[0]!;
  worker.fail();
  worker.exit();
  await worker.quiesce();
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

function pauseInspection(dataRoot: string): { entered: Promise<void>; resume: () => void } {
  let resume!: () => void;
  let markEntered!: () => void;
  inspection.pauseRoot = dataRoot;
  inspection.wait = new Promise((resolve) => {
    resume = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  inspection.entered = markEntered;
  return {
    entered,
    resume: () => {
      inspection.pauseRoot = undefined;
      inspection.wait = undefined;
      resume();
    },
  };
}

describe('at-rest close after a lost storage worker', () => {
  it('rejects shutdown after a lost worker leaves a Workspace sidecar and Audit starts a replacement that opens only Core', async () => {
    await readWorkspace();
    holdOpen(workspacePath());
    expect(sidecarPresent(workspacePath())).toBe(true);
    await loseWorker();
    expect(sidecarPresent(workspacePath())).toBe(true);
    await recordShutdownAuditEvent({
      dataRoot: fixture.dataRoot,
      bootId: 'boot_at_rest_audit',
      reason: 'SIGTERM',
      stepsCompleted: ['storage.close'],
      deadlineForcedExit: false,
    });
    expect(control.workers.length).toBeGreaterThan(1);
    await expectUnprovedShutdown();
    expect(sidecarPresent(workspacePath())).toBe(true);
  });

  it('rejects shutdown after a Core request opened a Workspace and the lost worker left that Workspace sidecar', async () => {
    arrangePolicyActor();
    await shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    expect(sidecarPresent(workspacePath())).toBe(false);
    const admitted = await openWorkspaceThroughPolicyWrite();
    expect(admitted.decisionId).toMatch(/^pd_/);
    expect(sidecarPresent(workspacePath())).toBe(true);
    holdOpen(workspacePath());
    await loseWorker();
    expect(sidecarPresent(workspacePath())).toBe(true);
    await readCore();
    expect(control.workers.length).toBeGreaterThan(1);
    await expectUnprovedShutdown();
    expect(sidecarPresent(workspacePath())).toBe(true);
  });

  it('lets a fresh client open Core only while a pinned Workspace sidecar remains', async () => {
    await readWorkspace();
    holdOpen(workspacePath());
    expect(sidecarPresent(workspacePath())).toBe(true);
    await expectUnprovedShutdown();
    expect(sidecarPresent(workspacePath())).toBe(true);
    await readCore();
    expect(control.workers.length).toBeGreaterThan(1);
    expect(sidecarPresent(workspacePath())).toBe(true);
    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).rejects.toMatchObject(UNPROVED);
  });

  it('accepts shutdown after a lost close reply when the disk has no sidecar', async () => {
    await readCore();
    control.dropCloseReply = true;
    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).resolves.toBeUndefined();
    expect(control.dropCloseReply).toBe(false);
    expect(control.workers[0]!.posted.some((message) => message.kind === 'close')).toBe(true);
    expect(existsSync(`${coreDbPath(fixture.dataRoot)}-wal`)).toBe(false);
    expect(existsSync(`${coreDbPath(fixture.dataRoot)}-shm`)).toBe(false);
  });

  it('rejects shutdown while a pinned Workspace sidecar remains, keeps the sidecar, and still rejects a second shutdown', async () => {
    await readWorkspace();
    holdOpen(workspacePath());
    expect(sidecarPresent(workspacePath())).toBe(true);
    const worker = control.workers[0]!;
    const paused = pauseInspection(fixture.dataRoot);
    const shutdown = shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    await paused.entered;
    await expect(readCore()).rejects.toMatchObject(ADMISSION_REFUSED);
    const duringProof = shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    paused.resume();
    await expect(shutdown).rejects.toMatchObject(UNPROVED);
    await expect(duringProof).rejects.toMatchObject(UNPROVED);
    const closeAt = worker.posted.findIndex(
      (message) => message.kind === 'close' && message.dbKey === '*'
    );
    expect(closeAt).toBeGreaterThanOrEqual(0);
    expect(worker.terminateAt).toBeGreaterThan(closeAt);
    expect(sidecarPresent(workspacePath())).toBe(true);

    const pausedAgain = pauseInspection(fixture.dataRoot);
    const afterEviction = shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    await pausedAgain.entered;
    await expect(readCore()).rejects.toMatchObject(ADMISSION_REFUSED);
    pausedAgain.resume();
    await expect(afterEviction).rejects.toMatchObject(UNPROVED);

    const other = createStorageFixture([MEMBER]);
    extraRoots.push(other.dataRoot);
    other.workspace.close();
    other.core.close();
    await getCoreStorageClient(other.dataRoot).read(
      coreTarget(other.dataRoot),
      auditStorageOperations.ops.list,
      { dbKey: 'core', caller: CORE_CALLER }
    );
    holdOpen(
      workspaceGenerationPath(
        join(other.dataRoot, 'workspaces', other.workspaceId),
        other.workspaceId,
        1
      )
    );
    const pausedA = pauseInspection(fixture.dataRoot);
    const shutdownA = shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    await pausedA.entered;
    const all = shutdownAllCoreStorageClients({ drain: true });
    try {
      await expect(all).rejects.toMatchObject(UNPROVED);
      await expect(readCore()).rejects.toMatchObject(ADMISSION_REFUSED);
    } finally {
      pausedA.resume();
    }
    await expect(shutdownA).rejects.toMatchObject(UNPROVED);
    declareShutdownRejection(fixture.dataRoot);
    declareShutdownRejection(other.dataRoot);
    try {
      await finishDeclaredShutdown(other.dataRoot, [
        () => shutdownCoreStorageClient(other.dataRoot, { drain: true }),
        () => other.close(),
      ]);
    } finally {
      rmSync(other.dataRoot, { recursive: true, force: true });
    }
  });

  it('keeps rejecting reuse shutdown until the pinned sidecar is gone and a later close can prove the disk', async () => {
    await readWorkspace();
    holdOpen(workspacePath());
    expect(sidecarPresent(workspacePath())).toBe(true);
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
    await loseWorker();
    const path = workspacePath();
    holdOpen(path);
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
    const walBefore = existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`) : undefined;
    await expectUnprovedShutdown();
    expect(readFileSync(path).equals(before)).toBe(true);
    if (walBefore) expect(readFileSync(`${path}-wal`).equals(walBefore)).toBe(true);
    expect(sidecarPresent(path)).toBe(true);
  });

  it('rejects shutdown of a dirty database with corrupt pages and leaves the files untouched', async () => {
    await readWorkspace();
    await loseWorker();
    const path = workspacePath();
    writeFileSync(path, 'not a database, and long enough to have content');
    writeFileSync(`${path}-wal`, 'wal');
    const damaged = readFileSync(path);
    const wal = readFileSync(`${path}-wal`);
    await expectUnprovedShutdown();
    expect(readFileSync(path).equals(damaged)).toBe(true);
    expect(readFileSync(`${path}-wal`).equals(wal)).toBe(true);
  });

  it('rejects shutdown of a dirty database with a missing main file and leaves the sidecar untouched', async () => {
    await readWorkspace();
    await loseWorker();
    const path = workspacePath();
    writeFileSync(`${path}-wal`, 'wal');
    unlinkSync(path);
    const wal = readFileSync(`${path}-wal`);
    await expectUnprovedShutdown();
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(`${path}-wal`).equals(wal)).toBe(true);
  });

  it('refuses a hold when a lost worker left a User sidecar', async () => {
    addUserDatabase(fixture, MEMBER);
    const user = userTarget(fixture.dataRoot, MEMBER);
    await root().read(user, auditStorageOperations.ops.list, {
      dbKey: user.dbKey,
      caller: CORE_CALLER,
    });
    holdOpen(userDbPath(fixture.dataRoot, MEMBER));
    expect(sidecarPresent(userDbPath(fixture.dataRoot, MEMBER))).toBe(true);
    await loseWorker();
    expect(sidecarPresent(userDbPath(fixture.dataRoot, MEMBER))).toBe(true);
    await readCore();
    let held = false;
    await expect(
      root().withDatabaseHold(user.dbKey, async () => {
        held = true;
      })
    ).rejects.toMatchObject(UNPROVED);
    expect(held).toBe(false);
    expect(sidecarPresent(userDbPath(fixture.dataRoot, MEMBER))).toBe(true);
    await expectUnprovedShutdown();
  });

  it('refuses a backup before copying when a Workspace sidecar remains', async () => {
    await readWorkspace();
    await shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    expect(sidecarPresent(workspacePath())).toBe(false);
    const leftover = workspacePath(2);
    copyFileSync(workspacePath(), leftover);
    writeFileSync(`${leftover}-wal`, 'wal');
    holdOpen(leftover);
    expect(sidecarPresent(leftover)).toBe(true);
    extraRoots.push(`${fixture.dataRoot}.backups`);
    const operations = createDataRootAdminOperationImplementations(
      fixture.dataRoot,
      new FileStorageAdmission(fixture.dataRoot, () => 0n)
    );
    await expect(operations['backup.create']()).rejects.toMatchObject({
      code: 'data_root_backup_failed',
    });
    expect(backupWitness.capture).toBe(false);
    expect(listCopiedFiles(`${fixture.dataRoot}.backups`)).toEqual([]);
    expect(sidecarPresent(leftover)).toBe(true);
    await expectUnprovedShutdown();
  });

  it('refuses the backup seal when a captured database has paired WAL and SHM sidecars', async () => {
    spawn.worker = undefined;
    const team = await seedTeam();
    extraRoots.push(team.dataRoot);
    const backupRoot = join(team.dataRoot, '..', `seal-${team.workspaceId}`);
    extraRoots.push(backupRoot);
    mkdirSync(backupRoot, { recursive: true });
    try {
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
    } finally {
      rmSync(backupRoot, { recursive: true, force: true });
    }
  });

  it('fails closed when a User database directory cannot be inspected', async () => {
    addUserDatabase(fixture, MEMBER);
    await readCore();
    await loseWorker();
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
    await writeCore();
    holdOpen(coreDbPath(fixture.dataRoot));
    expect(sidecarPresent(coreDbPath(fixture.dataRoot))).toBe(true);
    await loseWorker();
    expect(sidecarPresent(coreDbPath(fixture.dataRoot))).toBe(true);
    await expectUnprovedShutdown();
  });

  it('leaves main bytes unchanged, creates no sidecars, and proves clean shutdown when inspecting a clean stopped database and booting an idle active Workspace', async () => {
    const ownerUserId = allocateEntityId('usr');
    const wsFixture = await createWorkspaceFixture([ownerUserId]);
    extraRoots.push(wsFixture.dataRoot);
    let testError: unknown;
    let closeError: unknown;
    try {
      const { dataRoot, workspaceId } = wsFixture;
      await shutdownCoreStorageClient(dataRoot, { drain: true });

      const corePath = coreDbPath(dataRoot);
      const wsPath = workspaceGenerationPath(
        join(dataRoot, 'workspaces', workspaceId),
        workspaceId,
        1
      );
      expect(lstatSync(corePath).isFile()).toBe(true);
      expect(lstatSync(wsPath).isFile()).toBe(true);
      expect(sidecarPresent(corePath)).toBe(false);
      expect(sidecarPresent(wsPath)).toBe(false);
      const coreBefore = readFileSync(corePath);
      const wsBefore = readFileSync(wsPath);

      // Stopped inspection of a clean WAL-mode database must leave bytes unchanged and zero sidecars.
      const rowId = withReadOnlySqliteInWorker(
        wsPath,
        (db) =>
          db
            .prepare('SELECT id FROM control_workspaces WHERE id = ?')
            .pluck()
            .get(workspaceId) as string
      );
      expect(rowId).toBe(workspaceId);
      expect(lstatSync(wsPath).isFile()).toBe(true);
      expect(readFileSync(wsPath).equals(wsBefore)).toBe(true);
      expect(sidecarPresent(wsPath)).toBe(false);

      // Booting with one idle active Workspace and shutting down without opening it must prove clean.
      await prepareDatabases(dataRoot, {
        freshInitialization: false,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
      await expect(shutdownCoreStorageClient(dataRoot, { drain: true })).resolves.toBeUndefined();
      expect(lstatSync(corePath).isFile()).toBe(true);
      expect(lstatSync(wsPath).isFile()).toBe(true);
      expect(readFileSync(corePath).equals(coreBefore)).toBe(true);
      expect(readFileSync(wsPath).equals(wsBefore)).toBe(true);
      expect(sidecarPresent(corePath)).toBe(false);
      expect(sidecarPresent(wsPath)).toBe(false);
    } catch (error) {
      testError = error;
    } finally {
      try {
        await wsFixture.close();
      } catch (error) {
        closeError = error;
      }
    }
    if (testError !== undefined) throw testError;
    if (closeError !== undefined) throw closeError;
  });

  it('names the unsettled Workspace scope in the shutdown refusal while keeping its WAL bytes untouched', async () => {
    await readWorkspace();
    await shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    const wsPath = workspacePath();
    const walPath = `${wsPath}-wal`;
    let mainBytes!: Buffer;
    let walBytes!: Buffer;
    const db = new Database(wsPath, { fileMustExist: true });
    try {
      expect(db.pragma('journal_mode = WAL', { simple: true })).toBe('wal');
      db.pragma('wal_autocheckpoint = 0');
      const version = db.pragma('user_version', { simple: true }) as number;
      db.pragma(`user_version = ${version}`);
      mainBytes = readFileSync(wsPath);
      walBytes = readFileSync(walPath);
    } finally {
      controlStoreFor(db).closeClean();
    }
    expect(walBytes.length).toBeGreaterThan(32);
    writeFileSync(wsPath, mainBytes);
    writeFileSync(walPath, walBytes);
    declareShutdownRejection(fixture.dataRoot);

    let caught: unknown;
    try {
      await shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject(UNPROVED);
    expect(caught instanceof Error ? caught.message : '').toContain(
      `workspace:${fixture.workspaceId}`
    );
    expect(readFileSync(wsPath).equals(mainBytes)).toBe(true);
    expect(readFileSync(walPath).equals(walBytes)).toBe(true);
  });

  it('reads the same User after changing one SHM byte on a stopped database without altering main or WAL bytes during inspection', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-shm-byte-recovery-'));
    extraRoots.push(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const corePath = coreDbPath(dataRoot);
    const walPath = `${corePath}-wal`;
    const shmPath = `${corePath}-shm`;
    const walUserId = allocateEntityId('usr');
    let mainBytes!: Buffer;
    let walBytes!: Buffer;
    let shmBytes!: Buffer;
    const db = new Database(corePath, { fileMustExist: true });
    try {
      expect(db.pragma('journal_mode = WAL', { simple: true })).toBe('wal');
      db.pragma('wal_autocheckpoint = 0');
      db.prepare(
        `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at) VALUES (?, 'WalUser', 'wal-user@example.invalid', 1, 'human', 'active', 1734825600000, 1734825600000)`
      ).run(walUserId); // write-time-exception: plant WAL-only user commit for stopped SHM byte recovery check
      mainBytes = readFileSync(corePath);
      walBytes = readFileSync(walPath);
      shmBytes = Buffer.from(readFileSync(shmPath));
    } finally {
      controlStoreFor(db).closeClean();
    }
    expect(walBytes.length).toBeGreaterThan(32);
    expect(shmBytes.length).toBeGreaterThan(0);
    shmBytes[0] = (shmBytes[0]! ^ 0xff) & 0xff;
    writeFileSync(corePath, mainBytes);
    writeFileSync(walPath, walBytes);
    writeFileSync(shmPath, shmBytes);

    // Stopped inspection with a real WAL and one altered SHM byte must read the User without changing main or WAL bytes.
    const inspected = withReadOnlySqliteInWorker(
      corePath,
      (sqlite) =>
        sqlite.prepare('SELECT id, display_name FROM users WHERE id = ?').get(walUserId) as
          | { readonly id: string; readonly display_name: string }
          | undefined
    );
    expect(inspected).toEqual({ id: walUserId, display_name: 'WalUser' });
    expect(readFileSync(corePath).equals(mainBytes)).toBe(true);
    expect(readFileSync(walPath).equals(walBytes)).toBe(true);

    // Normal owner restart rebuilds SHM from WAL, reads the same User, and proves clean shutdown.
    await getCoreStorageClient(dataRoot).openDb(coreTarget(dataRoot));
    await expect(shutdownCoreStorageClient(dataRoot, { drain: true })).resolves.toBeUndefined();
    const afterRestart = withReadOnlySqliteInWorker(
      corePath,
      (sqlite) =>
        sqlite.prepare('SELECT id, display_name FROM users WHERE id = ?').get(walUserId) as
          | { readonly id: string; readonly display_name: string }
          | undefined
    );
    expect(afterRestart).toEqual({ id: walUserId, display_name: 'WalUser' });
    expect(sidecarPresent(corePath)).toBe(false);
  });

  it('keeps core.sqlite closed and free of WAL and SHM sidecars across pending Workspace prune batches, Workspace opens, and Workspace reads while core is held, waiting until release or refusing on abort', async () => {
    const corePath = coreDbPath(fixture.dataRoot);
    const wsWriteTarget = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
      access: 'write',
    });
    const wsReadTarget = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
      access: 'read',
    });

    // Seed one expired Workspace receipt so we can prove the scheduled prune pass stays out of core.sqlite while core is held and actually prunes the receipt once core is released.
    const expiredKey = 'key-expired-prune-probe';
    const seedDb = new Database(workspacePath(), { fileMustExist: true });
    try {
      controlStoreFor(seedDb).write((tx) => {
        executeRunnerStatement(
          tx,
          [{ table: 'idempotency_requests', action: 'INSERT' }],
          `INSERT INTO idempotency_requests (
             request_key, command_name, request_id, scope_json, input_hash,
             response_kind, response_id, created_at, expires_at
           ) VALUES (?, 'workspace.update', 'req-prune-probe', '{}', ?, 'workspace', ?, '2026-01-01T00:00:00.000Z', '2026-01-08T00:00:00.000Z')`,
          [expiredKey, 'a'.repeat(64), fixture.workspaceId]
        );
      });
      controlStoreFor(seedDb).closeClean({ requireCleanAtRest: true });
    } finally {
      seedDb.close();
    }

    // Warm Core and the Workspace so both are open, then enqueue a real Workspace write
    // (which schedules a setImmediate prune batch on the worker) immediately followed by
    // holding core in the same worker queue turn so the prune pass runs while core is held.
    await root().openDb(wsWriteTarget);
    expect(sidecarPresent(corePath)).toBe(true);

    const writePromise = root().write(wsWriteTarget, auditStorageOperations.ops.record, {
      dbKey: wsWriteTarget.dbKey,
      event: prepareAuditEvent({
        workspaceId: fixture.workspaceId,
        action: 'probe',
        outcome: 'succeeded',
        summary: 'Schedule Workspace prune pass before Core hold.',
      }),
    });
    await root().withDatabaseHold('core', async () => {
      // Flush the worker event loop (including any setImmediate prune pass) via an independent
      // non-held queue round-trip rather than a timer sleep.
      await root().closeDb('server-knowledge');
      await settle();
      expect(sidecarPresent(corePath)).toBe(false);
      expect(await databasePathIsAtRest(corePath)).toBe(true);
    });
    await writePromise;

    // Close and verify the expired receipt survived while core was held, then trigger a write with core unheld and confirm the scheduled prune pass actually deletes it.
    await root().closeDb(wsWriteTarget.dbKey);
    const countExpired = () =>
      withReadOnlySqliteInWorker(
        workspacePath(),
        (sqlite) =>
          (
            sqlite
              .prepare('SELECT count(*) AS count FROM idempotency_requests WHERE request_key = ?')
              .get(expiredKey) as { readonly count: number }
          ).count
      );
    expect(countExpired()).toBe(1);

    await root().write(wsWriteTarget, auditStorageOperations.ops.record, {
      dbKey: wsWriteTarget.dbKey,
      event: prepareAuditEvent({
        workspaceId: fixture.workspaceId,
        action: 'probe',
        outcome: 'succeeded',
        summary: 'Schedule Workspace prune pass after Core release.',
      }),
    });
    await root().closeDb('server-knowledge');
    await settle();
    await root().closeDb(wsWriteTarget.dbKey);
    expect(countExpired()).toBe(0);
    expect(sidecarPresent(workspacePath())).toBe(false);

    let openSettled = false;
    let readSettled = false;
    let openPromise!: Promise<void>;
    let readPromise!: Promise<unknown>;

    await root().withDatabaseHold('core', async () => {
      expect(sidecarPresent(corePath)).toBe(false);
      expect(await databasePathIsAtRest(corePath)).toBe(true);

      const abortController = new AbortController();
      openPromise = root()
        .openDb(wsReadTarget)
        .then(() => {
          openSettled = true;
        });
      readPromise = root()
        .read(wsReadTarget, configStorageOperations.ops.listHeads, {
          scopeKind: 'workspace',
          ownerId: fixture.workspaceId,
          includeRemoved: true,
        })
        .then((heads) => {
          readSettled = true;
          return heads;
        });
      const abortedRead = root().read(
        wsReadTarget,
        configStorageOperations.ops.listHeads,
        {
          scopeKind: 'workspace',
          ownerId: fixture.workspaceId,
          includeRemoved: true,
        },
        { signal: abortController.signal }
      );

      // Independent worker queue barrier proves the worker already processed the concurrent
      // Workspace open and read messages while core stayed held and closed at rest.
      await root().closeDb('server-knowledge');
      await settle();
      expect(openSettled).toBe(false);
      expect(readSettled).toBe(false);
      expect(sidecarPresent(corePath)).toBe(false);
      expect(await databasePathIsAtRest(corePath)).toBe(true);

      abortController.abort();
      await expect(abortedRead).rejects.toMatchObject(ADMISSION_REFUSED);
      await root().closeDb('server-knowledge');
      await settle();
      expect(sidecarPresent(corePath)).toBe(false);
      expect(await databasePathIsAtRest(corePath)).toBe(true);
    });

    // Once core is released, both waiting Workspace operations complete normally and shutdown proves clean.
    await openPromise;
    const heads = await readPromise;
    expect(openSettled).toBe(true);
    expect(readSettled).toBe(true);
    expect(Array.isArray(heads)).toBe(true);
    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).resolves.toBeUndefined();
    expect(sidecarPresent(corePath)).toBe(false);
    expect(sidecarPresent(workspacePath())).toBe(false);
  });
});
