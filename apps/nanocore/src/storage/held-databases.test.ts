// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { listWorkspaceAuditEvents, recordWorkspaceAuditEvent } from '../audit-events.js';
import {
  computeBootReadinessSnapshot,
  createBootId,
  isScopeAdmitted,
  scopeAuthorityFailure,
  withScopeAdmissionReadiness,
} from '../bootstrap/readiness.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { markItemsSeen, readSeenItemIds } from '../history/thread-read-receipts.js';
import { isNanoHostStorageAvailableOffMain } from '../hosts/nanohost-transport-native.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { readCoreWorkspaceRegistryOffMain } from '../workspace/workspace-storage-operations.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import {
  invalidateWorkspaceLifecycleProjection,
  openCoreDbWithIntegrityCheck,
  readWorkspaceLifecycleAtRoot,
} from './db.js';
import { coreDbPath, serverStoragePath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyMigrations, applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { coreTarget, nanohostTarget, workspaceTarget } from './workspace-target.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function deployment() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-held-'));
  roots.push(dataRoot);
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const inCore = (change: (core: Database.Database) => void) => {
    const core = new Database(coreDbPath(dataRoot));
    core.pragma('foreign_keys = OFF');
    change(core);
    core.close();
  };
  return {
    dataRoot,
    addPerson: () => {
      const id = allocateEntityId('usr');
      inCore((core) =>
        core
          .prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)')
          .run(id, 'Person', `${id}@example.invalid`)
      );
      return id;
    },
    addWorkspace: () => {
      const id = allocateEntityId('ws');
      const path = workspaceGenerationPath(join(dataRoot, 'workspaces', id), id, 1);
      mkdirSync(dirname(path), { recursive: true });
      const workspace = new Database(path);
      applyNativeScopeMigrations(workspace, 'workspace');
      workspace
        .prepare(
          `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
           VALUES (?, 1, 1, '{"kind":"general"}')`
        )
        .run(id);
      const store = controlStoreFor(workspace);
      let initAuditEventId: string;
      try {
        initAuditEventId = store.write((tx) =>
          ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: id })
        ).auditEventId;
      } finally {
        store.closeClean();
      }
      inCore((core) =>
        core
          .prepare(
            `INSERT INTO workspace_registry
               (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
             VALUES (?, 'usr_owner', 'active', 'active', 1, 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
          )
          .run(id)
      );
      return { id, path, initAuditEventId };
    },
    restart: async () => {
      await shutdownAllCoreStorageClients();
      await prepareDatabases(dataRoot, {
        freshInitialization: false,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
    },
  };
}

/** Overwrites the first page of one table; the file still opens and its other tables still work. */
function damage(path: string, table: string): void {
  const database = new Database(path);
  const page = database
    .prepare('SELECT rootpage FROM sqlite_master WHERE name = ?')
    .pluck()
    .get(table) as number;
  const size = database.pragma('page_size', { simple: true }) as number;
  database.close();
  const file = openSync(path, 'r+');
  writeSync(file, Buffer.alloc(size, 0x5a), 0, size, (page - 1) * size);
  closeSync(file);
}

const probe = { action: 'probe', outcome: 'succeeded', summary: 'Probe.' } as const;

async function expectHealthyWorkspaceAudit(
  dataRoot: string,
  workspace: { readonly id: string; readonly initAuditEventId: string }
): Promise<void> {
  const recorded = await recordWorkspaceAuditEvent(dataRoot, {
    ...probe,
    workspaceId: workspace.id,
  });
  const events = await listWorkspaceAuditEvents(dataRoot, workspace.id, CORE_CALLER);
  expect(events).toHaveLength(2);
  expect(events).toEqual([
    expect.objectContaining({
      id: workspace.initAuditEventId,
      workspaceId: workspace.id,
      category: 'system',
      action: 'core.initialize',
      actor: { kind: 'system', id: 'nanocore-policy-init', responsibleUserId: null },
      resource: `policy:workspace:${workspace.id}`,
      outcome: 'succeeded',
      severity: 'info',
    }),
    expect.objectContaining({
      id: recorded.id,
      workspaceId: workspace.id,
      action: probe.action,
      outcome: probe.outcome,
      summary: probe.summary,
    }),
  ]);
}

it('refuses every use of a damaged Workspace and keeps its bytes, while another one works', async () => {
  const { dataRoot, addWorkspace, restart } = await deployment();
  const damaged = addWorkspace();
  const healthy = addWorkspace();
  damage(damaged.path, 'evidence_bundles');
  const before = readFileSync(damaged.path);
  await restart();

  const held = { code: 'recovery_required', status: 409 };
  await expect(
    recordWorkspaceAuditEvent(dataRoot, { ...probe, workspaceId: damaged.id })
  ).rejects.toMatchObject(held);
  await expect(listWorkspaceAuditEvents(dataRoot, damaged.id, CORE_CALLER)).rejects.toMatchObject(
    held
  );
  const direct = await workspaceTarget(dataRoot, damaged.id);
  await expect(getCoreStorageClient(dataRoot).openDb(direct)).rejects.toMatchObject(held);
  await expectHealthyWorkspaceAudit(dataRoot, healthy);

  await shutdownAllCoreStorageClients();
  expect(readFileSync(damaged.path).equals(before)).toBe(true);
});

const reader = (userId: string) => ({
  caller: { kind: 'user' as const, userId, isDeploymentAdministrator: false },
  workspaceId: allocateEntityId('ws'),
  threadId: allocateEntityId('th'),
  itemIds: [randomUUID()],
});

it.each([
  ['emptied', (path: string) => truncateSync(path, 0)],
  ['removed', (path: string) => renameSync(path, `${path}.moved`)],
  ['damaged', (path: string) => damage(path, 'thread_read_receipts')],
])('never replaces the %s database of a person, while another person works', async (loss, lose) => {
  const { dataRoot, addPerson, restart } = await deployment();
  const [affected, other] = [addPerson(), addPerson()];
  // The first use creates the database of a person who has none.
  const seen = reader(affected);
  await markItemsSeen(dataRoot, seen.caller, seen);
  expect(await readSeenItemIds(dataRoot, seen.caller, seen)).toEqual(seen.itemIds);
  await shutdownAllCoreStorageClients();

  const path = userDbPath(dataRoot, affected);
  lose(path);
  const before = existsSync(path) ? readFileSync(path) : null;
  // Without a restart the worker itself refuses a lost file.
  if (loss !== 'damaged')
    await expect(readSeenItemIds(dataRoot, seen.caller, seen)).rejects.toMatchObject({
      code: 'not-open',
    });
  await restart();
  expect(isScopeAdmitted(dataRoot, 'user', affected)).toBe(false);
  await expect(markItemsSeen(dataRoot, seen.caller, seen)).rejects.toMatchObject({
    code: 'recovery_required',
  });
  const unaffected = reader(other);
  await markItemsSeen(dataRoot, unaffected.caller, unaffected);
  expect(await readSeenItemIds(dataRoot, unaffected.caller, unaffected)).toEqual(
    unaffected.itemIds
  );

  await shutdownAllCoreStorageClients();
  expect(existsSync(path) ? readFileSync(path) : null).toEqual(before);
});

it('refuses to write to a database that was emptied while it was in use', async () => {
  // A-STO-18, A-FLT-64
  const { dataRoot, addPerson } = await deployment();
  const seen = reader(addPerson());
  await markItemsSeen(dataRoot, seen.caller, seen);
  truncateSync(userDbPath(dataRoot, seen.caller.userId), 0);
  const later = { ...seen, itemIds: [randomUUID()] };
  await expect(markItemsSeen(dataRoot, seen.caller, later)).rejects.toMatchObject({
    code: 'not-open',
    commit: 'not-committed',
  });
  // The stop closes every other database and reports the one that it could not close cleanly.
  await expect(shutdownAllCoreStorageClients()).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
  });
});

it('keeps a recorded emptied NanoHost database at zero bytes across cold opens and two restarts', async () => {
  // A-STO-24
  const { dataRoot, restart } = await deployment();
  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(true);
  await shutdownAllCoreStorageClients();

  truncateSync(nhPath, 0);
  expect(statSync(nhPath).size).toBe(0);

  // Cold worker open before any restart refuses the zero-byte file without writing a SQLite shell.
  await expect(
    getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot))
  ).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
    code: 'not-open',
    commit: 'not-committed',
  });
  expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(false);
  await shutdownAllCoreStorageClients();
  expect(statSync(nhPath).size).toBe(0);

  // First restart holds the lost extension scope without writing bytes.
  await restart();
  expect(isScopeAdmitted(dataRoot, 'extension', 'nanohost')).toBe(false);
  expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(false);
  await expect(
    getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot))
  ).rejects.toMatchObject({
    code: 'recovery_required',
    status: 409,
  });
  await shutdownAllCoreStorageClients();
  expect(statSync(nhPath).size).toBe(0);

  // Second restart never recreates or re-migrates the lost store.
  await restart();
  expect(isScopeAdmitted(dataRoot, 'extension', 'nanohost')).toBe(false);
  expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(false);
  await shutdownAllCoreStorageClients();
  expect(statSync(nhPath).size).toBe(0);
});

it('refuses an empty SQLite shell replacing a recorded NanoHost database without re-migrating it', async () => {
  // A-STO-24
  const { dataRoot, restart } = await deployment();
  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  await shutdownAllCoreStorageClients();

  rmSync(nhPath, { force: true });
  rmSync(`${nhPath}-wal`, { force: true });
  rmSync(`${nhPath}-shm`, { force: true });
  const emptyShell = new Database(nhPath);
  emptyShell.pragma('journal_mode = DELETE');
  emptyShell.close();
  // Create a 4096-byte valid SQLite database with zero tables.
  const seeded = new Database(nhPath);
  seeded.exec('CREATE TABLE __tmp(x INT); DROP TABLE __tmp;');
  seeded.close();
  expect(statSync(nhPath).size).toBeGreaterThan(0);

  await expect(
    getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot))
  ).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
    code: 'not-open',
    commit: 'not-committed',
  });
  await restart();
  expect(isScopeAdmitted(dataRoot, 'extension', 'nanohost')).toBe(false);
  expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(false);

  const inspect = new Database(nhPath, { fileMustExist: true, readonly: true });
  try {
    const tables = inspect
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .pluck()
      .all() as string[];
    expect(tables).toEqual([]);
  } finally {
    inspect.close();
  }
});

it('contains a corrupt NanoHost database during boot, preserves its bytes and cause, and keeps independent Core and Workspace work running', async () => {
  // A-STO-25
  const { dataRoot, addWorkspace, restart } = await deployment();
  const healthy = addWorkspace();
  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  await shutdownAllCoreStorageClients();

  damage(nhPath, 'nanohost_transport_tokens');
  const before = readFileSync(nhPath);

  // Cold worker open before restart refuses corrupt pages read-only without modifying bytes.
  await expect(
    getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot))
  ).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
    code: 'integrity',
    commit: 'not-committed',
  });
  await shutdownAllCoreStorageClients();
  expect(readFileSync(nhPath).equals(before)).toBe(true);

  // Boot preparation contains extension corruption without aborting startup.
  await expect(restart()).resolves.toBeUndefined();
  expect(isScopeAdmitted(dataRoot, 'extension', 'nanohost')).toBe(false);
  const failure = scopeAuthorityFailure(dataRoot, 'extension', 'nanohost');
  expect(failure?.check).toBe('database');
  expect(failure?.cause).toBeDefined();

  const readiness = withScopeAdmissionReadiness(
    computeBootReadinessSnapshot({ bootId: createBootId() }),
    dataRoot
  );
  expect(readiness.acceptingProductWork).toBe(true);
  expect(readiness.overall).toBe('degraded');
  expect(readiness.subsystems.storage.state).toBe('degraded');
  expect(
    readiness.subsystems.storage.reasons.some((r) => r.blocks.includes('extension:nanohost'))
  ).toBe(true);

  expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(false);
  await expect(
    getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot))
  ).rejects.toMatchObject({
    code: 'recovery_required',
    status: 409,
  });

  // Independent Workspace storage keeps operating normally.
  await expectHealthyWorkspaceAudit(dataRoot, healthy);

  await shutdownAllCoreStorageClients();
  expect(readFileSync(nhPath).equals(before)).toBe(true);
});

it('does not provision a NanoHost database on an existing unmarked Core root when freshInitialization is false', async () => {
  // A-STO-24
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-held-unmarked-'));
  roots.push(dataRoot);
  const core = openCoreDbWithIntegrityCheck(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  try {
    applyMigrations(core);
    controlStoreFor(core.sqlite).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
    );
  } finally {
    core.sqlite.close();
  }
  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  expect(existsSync(nhPath)).toBe(false);

  await prepareDatabases(dataRoot, {
    freshInitialization: false,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  expect(existsSync(nhPath)).toBe(false);
  expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(false);
  await expect(
    getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot))
  ).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
    code: 'not-open',
    commit: 'not-committed',
  });
});

it.each([
  [
    'sqlite_sequence-only shell',
    (nhPath: string) => {
      rmSync(nhPath, { force: true });
      rmSync(`${nhPath}-wal`, { force: true });
      rmSync(`${nhPath}-shm`, { force: true });
      const db = new Database(nhPath);
      try {
        db.exec(
          'CREATE TABLE __scratch(id INTEGER PRIMARY KEY AUTOINCREMENT); DROP TABLE __scratch;'
        );
      } finally {
        db.close();
      }
    },
    'missing',
  ],
  [
    'unrelated one-table SQLite file',
    (nhPath: string) => {
      rmSync(nhPath, { force: true });
      rmSync(`${nhPath}-wal`, { force: true });
      rmSync(`${nhPath}-shm`, { force: true });
      const db = new Database(nhPath);
      try {
        db.exec('CREATE TABLE unrelated_notes(id INTEGER PRIMARY KEY, body TEXT);');
      } finally {
        db.close();
      }
    },
    'unsupported',
  ],
  [
    'genuine store with renamed drizzle migration journal',
    (nhPath: string) => {
      const db = new Database(nhPath);
      try {
        db.exec('ALTER TABLE __drizzle_migrations RENAME TO __drizzle_migrations_moved;');
        db.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        db.close();
      }
    },
    'unsupported',
  ],
  [
    'genuine store with an unexpected extra column',
    (nhPath: string) => {
      const db = new Database(nhPath);
      try {
        db.exec('ALTER TABLE nanohost_runtime_targets ADD COLUMN stray_extra_col TEXT;');
        db.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        db.close();
      }
    },
    'unsupported',
  ],
] as const)(
  'refuses %s read-only across cold opens and two restarts without altering a single byte (review2-n2-60a39654c A1)',
  async (_label, mutateStore, expectedCategory) => {
    const { dataRoot, addWorkspace, restart } = await deployment();
    const healthy = addWorkspace();
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    await shutdownAllCoreStorageClients();

    mutateStore(nhPath);
    const before = readFileSync(nhPath);

    // Pre-boot cold open must refuse without writing or migrating any bytes.
    expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(false);
    await shutdownAllCoreStorageClients();
    expect(readFileSync(nhPath).equals(before)).toBe(true);

    // Two ordinary restarts must keep the file byte-identical, refuse scope with the safe category, and keep Core/Workspace healthy.
    for (const _attempt of [1, 2]) {
      await restart();
      expect(isScopeAdmitted(dataRoot, 'extension', 'nanohost')).toBe(false);
      expect(scopeAuthorityFailure(dataRoot, 'extension', 'nanohost')?.reasonCategory).toBe(
        expectedCategory
      );
      const readiness = withScopeAdmissionReadiness(
        computeBootReadinessSnapshot({ bootId: createBootId() }),
        dataRoot
      );
      expect(readiness.acceptingProductWork).toBe(true);
      expect(
        readiness.subsystems.storage.reasons.some((r) =>
          r.message.includes(`reason=${expectedCategory}.`)
        )
      ).toBe(true);
      expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(false);
      await shutdownAllCoreStorageClients();
      expect(readFileSync(nhPath).equals(before)).toBe(true);
    }

    await expectHealthyWorkspaceAudit(dataRoot, healthy);
  }
);

it.runIf(process.platform === 'linux')(
  'preserves per-file live database POSIX locks across Core, Workspace, User, and NanoHost read paths',
  async () => {
    const { dataRoot, addPerson, addWorkspace, restart } = await deployment();
    const ws = addWorkspace();
    const personId = addPerson();
    await restart();

    // Open all four canonical WAL-mode scopes live in the Storage Worker.
    await getCoreStorageClient(dataRoot).openDb(coreTarget(dataRoot));
    await expectHealthyWorkspaceAudit(dataRoot, ws);
    const seen = reader(personId);
    await markItemsSeen(dataRoot, seen.caller, seen);
    expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(true);

    // Observe both the main SQLite file (SHARED lock range) and the -shm file (WAL_DMS/read locks)
    // for all four live scopes.
    const linuxDevIno = (filePath: string): string => {
      const { dev, ino } = lstatSync(filePath, { bigint: true });
      const major = Number(((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn));
      const minor = Number((dev & 0xffn) | ((dev >> 12n) & ~0xffn));
      return `${major.toString(16).padStart(2, '0')}:${minor.toString(16).padStart(2, '0')}:${ino.toString()}`;
    };
    const corePath = coreDbPath(dataRoot);
    const userPath = userDbPath(dataRoot, personId);
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    const targets = [
      { name: 'core', path: corePath },
      { name: 'core-shm', path: `${corePath}-shm` },
      { name: 'workspace', path: ws.path },
      { name: 'workspace-shm', path: `${ws.path}-shm` },
      { name: 'user', path: userPath },
      { name: 'user-shm', path: `${userPath}-shm` },
      { name: 'nanohost', path: nhPath },
      { name: 'nanohost-shm', path: `${nhPath}-shm` },
    ].map((entry) => {
      expect(existsSync(entry.path), `expected ${entry.name} to exist`).toBe(true);
      return { ...entry, devIno: linuxDevIno(entry.path) };
    });

    const readLocksPerTarget = (): Record<string, readonly string[]> => {
      const pid = String(process.pid);
      const byDevIno = new Map<string, string[]>();
      for (const target of targets) byDevIno.set(target.devIno, []);
      for (const line of readFileSync('/proc/locks', 'utf8').split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts[1] !== 'POSIX' || parts[4] !== pid) continue;
        const devIno = parts[5];
        if (!devIno) continue;
        const bucket = byDevIno.get(devIno);
        if (bucket) bucket.push(`${parts[3]}:${devIno}:${parts[6]}-${parts[7]}`);
      }
      return Object.fromEntries(
        targets.map((target) => [target.name, [...(byDevIno.get(target.devIno) ?? [])].sort()])
      );
    };

    const before = readLocksPerTarget();
    for (const target of targets) {
      expect(
        before[target.name]!.length,
        `${target.name} must hold POSIX locks before reads`
      ).toBeGreaterThan(0);
    }

    const expectPerFileLocksPreserved = (afterReadPath: string) => {
      const after = readLocksPerTarget();
      for (const target of targets) {
        const expected = before[target.name]!;
        const observed = after[target.name]!;
        expect(
          observed.length,
          `${target.name} lock set must remain non-empty after ${afterReadPath}`
        ).toBeGreaterThan(0);
        for (const lockEntry of expected) {
          expect(
            observed,
            `${target.name} lost POSIX lock ${lockEntry} after ${afterReadPath}`
          ).toContain(lockEntry);
        }
      }
    };

    // 1. Hydrated Main lifecycle projection lookup.
    expect(readWorkspaceLifecycleAtRoot(dataRoot, ws.id)).toMatchObject({
      state: 'active',
      generation: 1,
    });
    expectPerFileLocksPreserved('readWorkspaceLifecycleAtRoot(hydrated)');

    // 2. Live Core off-Main workspace registry read.
    expect(
      await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'registry', workspaceId: ws.id })
    ).toMatchObject({
      kind: 'registry',
      record: { workspaceId: ws.id, lifecycleState: 'active', activeDbGeneration: 1 },
    });
    expectPerFileLocksPreserved('readCoreWorkspaceRegistryOffMain');

    // 3. Main lifecycle projection miss (must return undefined without opening Core or dropping core-shm locks).
    invalidateWorkspaceLifecycleProjection(dataRoot, ws.id);
    const missed = readWorkspaceLifecycleAtRoot(dataRoot, ws.id);
    expectPerFileLocksPreserved('readWorkspaceLifecycleAtRoot(miss)');
    expect(missed).toBeUndefined();

    // 4. Live Workspace off-Main audit read.
    const events = await listWorkspaceAuditEvents(dataRoot, ws.id, CORE_CALLER);
    expect(events).toHaveLength(2);
    expect(events[0]?.id).toBe(ws.initAuditEventId);
    expectPerFileLocksPreserved('listWorkspaceAuditEvents');

    // 5. Live User off-Main read-receipt read.
    expect(await readSeenItemIds(dataRoot, seen.caller, seen)).toEqual(seen.itemIds);
    expectPerFileLocksPreserved('readSeenItemIds');

    // 6. Live NanoHost off-Main availability read.
    expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(true);
    expectPerFileLocksPreserved('isNanoHostStorageAvailableOffMain');

    await expect(shutdownAllCoreStorageClients()).resolves.toBeUndefined();
  }
);
