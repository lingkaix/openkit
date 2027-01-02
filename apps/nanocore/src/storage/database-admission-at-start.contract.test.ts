// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { classifyUnrecordedScopeFailure } from '../bootstrap/readiness.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  enableTestWebOrigin,
  fixtureRoot,
  ok,
  openSession,
  seedTeam,
  setUpAdministrator,
  startCore,
  startEmptyDeployment,
} from '../test-support/core-process.js';
import { coreDbPath, serverStoragePath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { holdDatabase } from './test-support/held-database.js';
import { laterRelease } from './test-support/later-release.js';
import { createServerKnowledgeDatabase, createUserDatabase } from './user-database.js';

let serverSeed: Awaited<ReturnType<typeof seedTeam>>;
let serverSiblingWsId: string;
let serverPersonalWsId: string;
let serverRegistryRevision: number;

beforeAll(async () => {
  serverSeed = await seedTeam();
  const setupCore = await startCore({ dataRoot: serverSeed.dataRoot, mode: 'server' });
  try {
    serverSiblingWsId = ok(
      await setupCore.call('workspace.create', { name: 'Sibling' }, serverSeed.owner.session)
    ).id as string;
    const listed = ok(await setupCore.call('workspace.list', {}, serverSeed.owner.session))
      .items as readonly {
      readonly workspace: { readonly id: string; readonly kind: string };
      readonly registryRevision: number;
    }[];
    serverPersonalWsId = listed.find(({ workspace }) => workspace.kind === 'personal')!.workspace
      .id;
    serverRegistryRevision = listed.find(
      ({ workspace }) => workspace.id === serverSeed.workspaceId
    )!.registryRevision;
  } finally {
    expect(await setupCore.stop()).toBe(0);
  }
}, 120_000);

afterAll(disposeCores);

function wsDbPath(dataRoot: string, workspaceId: string): string {
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

/** Makes Core see that a minute passed during the integrity check of each database, and lists these databases. */
async function slowChecks() {
  const root = await fixtureRoot();
  const module = join(root, 'slow-checks.mjs');
  const list = join(root, 'slow-checks.txt');
  writeFileSync(list, '');
  writeFileSync(
    module,
    `import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const Database = createRequire(join(process.cwd(), 'package.json'))('better-sqlite3');
const hrtime = process.hrtime.bigint.bind(process.hrtime);
const now = performance.now.bind(performance);
let minutes = 0;
process.hrtime.bigint = () => hrtime() + BigInt(minutes) * 60_000_000_000n;
performance.now = () => now() + minutes * 60_000;
for (const method of ['prepare', 'pragma']) {
  const original = Database.prototype[method];
  Database.prototype[method] = function (sql, ...rest) {
    if (String(sql).includes('quick_check')) {
      minutes += 1;
      appendFileSync(${JSON.stringify(list)}, this.name + '\\n');
    }
    return original.call(this, sql, ...rest);
  };
}
`
  );
  return {
    env: { NODE_OPTIONS: `--import=${module}` },
    checked: () => new Set(readFileSync(list, 'utf8').trim().split('\n')),
  };
}

it('serves every intact database, however long its integrity check takes', async () => {
  // A-FLT-64, A-FLT-68: time that the check needs says nothing about the database.
  const dataRoot = await copyRoot(serverSeed.dataRoot);
  const slow = await slowChecks();
  const core = await startCore({ dataRoot, mode: 'server', env: slow.env });
  try {
    expect([...slow.checked()]).toEqual(
      expect.arrayContaining([
        serverStoragePath(dataRoot, 'nanohost'),
        wsDbPath(dataRoot, serverSeed.workspaceId),
      ])
    );
    const { boot } = ok(await core.call('diagnostics.app', {}, serverSeed.administrator.session));
    expect(boot.subsystems.storage).toMatchObject({ state: 'ready', reasons: [] });
    const thread = { workspaceId: serverSeed.workspaceId, name: 'Works', visibility: 'workspace' };
    ok(await core.call('thread.create', thread, serverSeed.owner.session));
  } finally {
    expect(await core.stop()).toBe(0);
  }
}, 120_000);

/** Makes Core see that a minute passed during each read of a database, and lists these databases. */
async function slowReads() {
  const root = await fixtureRoot();
  const module = join(root, 'slow-reads.mjs');
  const list = join(root, 'slow-reads.txt');
  writeFileSync(list, '');
  writeFileSync(
    module,
    `import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const Database = createRequire(join(process.cwd(), 'package.json'))('better-sqlite3');
const now = performance.now.bind(performance);
let passed = 0;
performance.now = () => now() + passed;
const exec = Database.prototype.exec;
Database.prototype.exec = function (sql) {
  const result = exec.call(this, sql);
  if (sql === 'BEGIN') {
    passed = 60_000;
    appendFileSync(${JSON.stringify(list)}, this.name + '\\n');
  } else if (sql === 'COMMIT' || sql === 'ROLLBACK') passed = 0;
  return result;
};
`
  );
  return {
    env: { NODE_OPTIONS: `--import=${module}` },
    read: () => new Set(readFileSync(list, 'utf8').trim().split('\n')),
  };
}

it('starts and answers, however long its reads of a database take', async () => {
  // A-FLT-64: a read that ended has its result, and the time that it took says nothing about the data.
  const dataRoot = await copyRoot(serverSeed.dataRoot);
  const slow = await slowReads();
  const core = await startCore({ dataRoot, mode: 'server', env: slow.env });
  try {
    const { boot } = ok(await core.call('diagnostics.app', {}, serverSeed.administrator.session));
    expect(boot.acceptingProductWork).toBe(true);
    expect(boot.subsystems.storage).toMatchObject({ state: 'ready', reasons: [] });
    const thread = { workspaceId: serverSeed.workspaceId, name: 'Works', visibility: 'workspace' };
    const { id } = ok(await core.call('thread.create', thread, serverSeed.owner.session));
    const { items } = ok(
      await core.call(
        'thread.list',
        { workspaceId: serverSeed.workspaceId },
        serverSeed.owner.session
      )
    );
    expect(items.map((item: { readonly id: string }) => item.id)).toContain(id);
    expect([...slow.read()]).toEqual(
      expect.arrayContaining([coreDbPath(dataRoot), wsDbPath(dataRoot, serverSeed.workspaceId)])
    );
  } finally {
    expect(await core.stop()).toBe(0);
  }
}, 120_000);

it('holds a Workspace whose database another process keeps locked as unavailable, with untouched bytes, serves a sibling, and admits it on the next start', async () => {
  const heldWsId = serverSeed.workspaceId;
  const siblingWsId = serverSiblingWsId;

  const serverRoot = await copyRoot(serverSeed.dataRoot);
  const heldPath = wsDbPath(serverRoot, heldWsId);
  const heldBytesBefore = readFileSync(heldPath);

  const release = holdDatabase(heldPath);
  const heldCore = await startCore({
    dataRoot: serverRoot,
    mode: 'server',
  });
  try {
    expect((await fetch(`${heldCore.baseUrl}/api/health`)).status).toBe(200);
    const diag = ok(await heldCore.call('diagnostics.app', {}, serverSeed.administrator.session));
    expect(diag.boot.acceptingProductWork).toBe(true);
    expect(diag.boot.subsystems.storage.reasons).toEqual([
      {
        code: 'storage.scope-unavailable',
        message: `storage: workspace ${heldWsId}; check=database; stage=scope-admission. reason=unavailable.`,
        blocks: [`workspace:${heldWsId}`],
      },
    ]);

    const denied = await heldCore.call(
      'thread.create',
      { workspaceId: heldWsId, name: 'Held', visibility: 'workspace' },
      serverSeed.owner.session
    );
    expect(denied.status).toBe(503);
    expect(denied.body).toMatchObject({ code: 'operation_storage_unavailable' });

    const siblingThread = ok(
      await heldCore.call(
        'thread.create',
        { workspaceId: siblingWsId, name: 'Sibling works', visibility: 'workspace' },
        serverSeed.owner.session
      )
    );
    expect(siblingThread.id).toMatch(/^th_/);
  } finally {
    release();
    expect(await heldCore.stop()).toBe(0);
  }
  expect(readFileSync(heldPath).equals(heldBytesBefore)).toBe(true);
  expect(existsSync(`${heldPath}-wal`)).toBe(false);
  expect(existsSync(`${heldPath}-shm`)).toBe(false);
  expect(existsSync(`${heldPath}-journal`)).toBe(false);

  const nextCore = await startCore({ dataRoot: serverRoot, mode: 'server' });
  try {
    const nextDiag = ok(
      await nextCore.call('diagnostics.app', {}, serverSeed.administrator.session)
    );
    expect(nextDiag.boot.subsystems.storage.state).toBe('ready');
    expect(nextDiag.boot.subsystems.storage.reasons).toEqual([]);
    const reopenedThread = ok(
      await nextCore.call(
        'thread.create',
        { workspaceId: heldWsId, name: 'Admitted next boot', visibility: 'workspace' },
        serverSeed.owner.session
      )
    );
    expect(reopenedThread.id).toMatch(/^th_/);
  } finally {
    expect(await nextCore.stop()).toBe(0);
  }
}, 120_000);

it('becomes healthy in local mode when an initialized personal Workspace is kept locked by another process, answers 503 for it, serves a sibling, and admits it on the next boot', async () => {
  const localSeedRoot = join(await fixtureRoot(), 'local-personal-seed');
  let personalWsId!: string;
  let siblingWsId!: string;
  const initCore = await startCore({ dataRoot: localSeedRoot, mode: 'local' });
  try {
    const listed = ok(await initCore.call('workspace.list', {}));
    expect(listed.items).toHaveLength(1);
    personalWsId = listed.items[0].workspace.id as string;
    siblingWsId = ok(await initCore.call('workspace.create', { name: 'Local sibling' }))
      .id as string;
  } finally {
    expect(await initCore.stop()).toBe(0);
  }

  const localRoot = await copyRoot(localSeedRoot);
  const personalPath = wsDbPath(localRoot, personalWsId);
  const personalBytesBefore = readFileSync(personalPath);

  const release = holdDatabase(personalPath);
  const localCore = await startCore({
    dataRoot: localRoot,
    mode: 'local',
  });
  try {
    expect((await fetch(`${localCore.baseUrl}/api/health`)).status).toBe(200);
    const diag = ok(await localCore.call('diagnostics.app', {}));
    expect(diag.boot.acceptingProductWork).toBe(true);
    expect(diag.boot.subsystems.storage.reasons).toEqual([
      {
        code: 'storage.scope-unavailable',
        message: `storage: workspace ${personalWsId}; check=database; stage=scope-admission. reason=unavailable.`,
        blocks: [`workspace:${personalWsId}`],
      },
    ]);

    const heldPersonalReply = await localCore.call('thread.create', {
      workspaceId: personalWsId,
      name: 'Held personal',
      visibility: 'workspace',
    });
    expect(heldPersonalReply.status).toBe(503);
    expect(heldPersonalReply.body).toMatchObject({ code: 'operation_storage_unavailable' });

    const siblingThread = ok(
      await localCore.call('thread.create', {
        workspaceId: siblingWsId,
        name: 'Healthy local sibling',
        visibility: 'workspace',
      })
    );
    expect(siblingThread.id).toMatch(/^th_/);
  } finally {
    release();
    expect(await localCore.stop()).toBe(0);
  }
  expect(readFileSync(personalPath).equals(personalBytesBefore)).toBe(true);
  expect(existsSync(`${personalPath}-wal`)).toBe(false);
  expect(existsSync(`${personalPath}-shm`)).toBe(false);
  expect(existsSync(`${personalPath}-journal`)).toBe(false);

  const nextLocalCore = await startCore({ dataRoot: localRoot, mode: 'local' });
  try {
    const nextDiag = ok(await nextLocalCore.call('diagnostics.app', {}));
    expect(nextDiag.boot.subsystems.storage.state).toBe('ready');
    const admittedThread = ok(
      await nextLocalCore.call('thread.create', {
        workspaceId: personalWsId,
        name: 'Admitted next local boot',
        visibility: 'workspace',
      })
    );
    expect(admittedThread.id).toMatch(/^th_/);
  } finally {
    expect(await nextLocalCore.stop()).toBe(0);
  }
}, 120_000);

it('lets a person sign into a fresh server session when their personal Workspace is held as unavailable, answers 503 for that personal Workspace, and keeps another Workspace working', async () => {
  type Listed = { readonly workspace: { readonly id: string; readonly kind: string } };
  const personalWsId = serverPersonalWsId;

  const sessionRoot = await copyRoot(serverSeed.dataRoot);
  const personalPath = wsDbPath(sessionRoot, personalWsId);
  const personalBytesBefore = readFileSync(personalPath);

  const release = holdDatabase(personalPath);
  const serverCore = await startCore({
    dataRoot: sessionRoot,
    mode: 'server',
  });
  try {
    const freshOwner = await openSession(serverCore, 'owner');
    const heldPersonalReply = await serverCore.call(
      'thread.create',
      { workspaceId: personalWsId, name: 'Held personal', visibility: 'workspace' },
      freshOwner.session
    );
    expect(heldPersonalReply.status).toBe(503);
    expect(heldPersonalReply.body).toMatchObject({ code: 'operation_storage_unavailable' });

    const sharedThread = ok(
      await serverCore.call(
        'thread.create',
        { workspaceId: serverSeed.workspaceId, name: 'Shared works', visibility: 'workspace' },
        freshOwner.session
      )
    );
    expect(sharedThread.id).toMatch(/^th_/);

    const concurrentOutsiderSessions = await Promise.all(
      Array.from({ length: 5 }, () => openSession(serverCore, 'outsider'))
    );
    expect(new Set(concurrentOutsiderSessions.map((person) => person.userId)).size).toBe(1);
  } finally {
    release();
    expect(await serverCore.stop()).toBe(0);
  }
  expect(readFileSync(personalPath).equals(personalBytesBefore)).toBe(true);

  const { core: firstSessionCore, setupToken } = await startEmptyDeployment();
  try {
    const setup = ok(await setUpAdministrator(firstSessionCore, setupToken));
    await enableTestWebOrigin(
      firstSessionCore,
      { authorization: `Bearer ${setup.token}` },
      { signup: true, requireShippedDefaults: true }
    );
    const concurrentFirstSessions = await Promise.all(
      Array.from({ length: 5 }, () => openSession(firstSessionCore, 'administrator'))
    );
    const listedPerSession = await Promise.all(
      concurrentFirstSessions.map(async (person) =>
        ok(await firstSessionCore.call('workspace.list', {}, person.session)).items.map(
          ({ workspace }: Listed) => workspace.id
        )
      )
    );
    expect(listedPerSession[0]).toHaveLength(1);
    for (const ids of listedPerSession) {
      expect(ids).toEqual(listedPerSession[0]);
    }
  } finally {
    expect(await firstSessionCore.stop()).toBe(0);
  }
}, 120_000);

const UPGRADE_MARKER = '/* upgrade-lock-probe */';
const UPGRADE = `${UPGRADE_MARKER} CREATE TABLE \`later_release\` (\`id\` text PRIMARY KEY NOT NULL);`;

/** Lists each database whose write statement hit another connection's lock during boot upgrade, tagging whether it was the marked test migration. */
async function refusedByLock(marker: string) {
  const root = await fixtureRoot();
  const module = join(root, 'refused-by-lock.mjs');
  const list = join(root, 'refused-by-lock.txt');
  writeFileSync(list, '');
  writeFileSync(
    module,
    `import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const Database = createRequire(join(process.cwd(), 'package.json'))('better-sqlite3');
const prepare = Database.prototype.prepare;
Database.prototype.prepare = function (sql, ...rest) {
  const statement = prepare.call(this, sql, ...rest);
  const run = statement.run;
  statement.run = (...values) => {
    try {
      return run.apply(statement, values);
    } catch (error) {
      if (error.code === 'SQLITE_BUSY')
        appendFileSync(${JSON.stringify(list)}, JSON.stringify([this.name, typeof sql === 'string' && sql.includes(${JSON.stringify(marker)})]) + '\\n');
      throw error;
    }
  };
  return statement;
};
`
  );
  return {
    env: { NODE_OPTIONS: `--import=${module}` },
    refused: () =>
      readFileSync(list, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as readonly [string, boolean]),
  };
}

const tablesOf = (path: string) => {
  const database = new Database(path, { fileMustExist: true, readonly: true });
  try {
    return database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
  } finally {
    database.close();
  }
};

/** Asks to retire a Workspace as the administrator who read its revision. */
function retire(core: Core, workspaceId: string, registryRevision: number, caller: Caller) {
  const requestId = randomUUID();
  const input = {
    workspaceId,
    requestId,
    expectedRegistryRevision: registryRevision,
    confirmation: `retire-quarantined-workspace:${workspaceId}:${registryRevision}`,
  };
  return core.call('workspace.retire-quarantined', input, caller, requestId);
}

it('holds each database that another process writes to during its upgrade as unavailable, lets nobody retire its Workspace, and upgrades it on the next start', async () => {
  const dataRoot = await copyRoot(serverSeed.dataRoot);
  const { workspaceId, owner, administrator, outsider } = serverSeed;
  const registryRevision = serverRegistryRevision;

  const registry = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    createUserDatabase(registry, dataRoot, outsider.userId);
    createServerKnowledgeDatabase(registry, dataRoot);
  } finally {
    registry.close();
  }

  const scopes = ['workspace', 'user', 'extensions/nanohost', 'services/server-knowledge'];
  const drizzleDir = await laterRelease(scopes, UPGRADE);
  const held = {
    [`workspace ${workspaceId}`]: wsDbPath(dataRoot, workspaceId),
    [`user ${outsider.userId}`]: userDbPath(dataRoot, outsider.userId),
    'extension nanohost': serverStoragePath(dataRoot, 'nanohost'),
    'service server-knowledge': serverStoragePath(dataRoot, 'server-knowledge'),
  };
  const paths = Object.values(held);
  const before = paths.map((path) => readFileSync(path));
  const releases = paths.map((path) => holdDatabase(path, 'writes'));
  const lock = await refusedByLock(UPGRADE_MARKER);
  const core = await startCore({
    dataRoot,
    mode: 'server',
    drizzleDir,
    env: lock.env,
  });
  try {
    // Every held scope reached the write-lock refusal on the marked upgrade migration without changing bytes.
    expect(lock.refused().sort()).toEqual(paths.map((path) => [path, true]).sort());
    const { boot } = ok(await core.call('diagnostics.app', {}, administrator.session));
    expect(boot.acceptingProductWork).toBe(true);
    expect(
      boot.subsystems.storage.reasons.map(({ message }: { message: string }) => message).sort()
    ).toEqual(
      Object.keys(held)
        .map(
          (name) => `storage: ${name}; check=database; stage=scope-admission. reason=unavailable.`
        )
        .sort()
    );
    const thread = { workspaceId, name: 'Held', visibility: 'workspace' };
    const denied = await core.call('thread.create', thread, owner.session);
    expect([denied.status, denied.body.code]).toEqual([503, 'operation_storage_unavailable']);
    const retired = await retire(core, workspaceId, registryRevision, administrator.session);
    expect([retired.status, retired.body.code]).toEqual([409, 'workspace_not_quarantined']);
    ok(await core.call('workspace.create', { name: 'Works' }, owner.session));
  } finally {
    for (const release of releases) release();
    expect(await core.stop()).toBe(0);
  }
  expect(paths.map((path, index) => readFileSync(path).equals(before[index]!))).toEqual(
    paths.map(() => true)
  );
  for (const path of paths) expect(tablesOf(path), path).not.toContain('later_release');

  const next = await startCore({ dataRoot, mode: 'server', drizzleDir });
  try {
    const { boot } = ok(await next.call('diagnostics.app', {}, administrator.session));
    expect(boot.subsystems.storage).toMatchObject({ state: 'ready', reasons: [] });
    const thread = { workspaceId, name: 'Upgraded', visibility: 'workspace' };
    ok(await next.call('thread.create', thread, owner.session));
  } finally {
    expect(await next.stop()).toBe(0);
  }
  for (const path of paths) expect(tablesOf(path), path).toContain('later_release');
}, 120_000);

it('quarantines a Workspace whose upgrade fails with no lock, and lets the administrator retire it', async () => {
  const dataRoot = await copyRoot(serverSeed.dataRoot);
  const { workspaceId, owner, administrator } = serverSeed;
  const registryRevision = serverRegistryRevision;

  const core = await startCore({
    dataRoot,
    mode: 'server',
    drizzleDir: await laterRelease(
      ['workspace'],
      `${UPGRADE}\n--> statement-breakpoint\n${UPGRADE}`
    ),
  });
  try {
    const thread = { workspaceId, name: 'Failed', visibility: 'workspace' };
    const denied = await core.call('thread.create', thread, owner.session);
    expect([denied.status, denied.body.code]).toEqual([409, 'recovery_required']);
    ok(await retire(core, workspaceId, registryRevision, administrator.session));
  } finally {
    expect(await core.stop()).toBe(0);
  }
}, 120_000);

it('calls an upgrade that met a lock unavailable only when Core could undo it', async () => {
  const dataRoot = await copyRoot(serverSeed.dataRoot);
  const path = wsDbPath(dataRoot, serverSeed.workspaceId);
  const migrations = join(await laterRelease(['workspace'], UPGRADE), 'workspace');
  const release = holdDatabase(path, 'writes');
  const database = new Database(path, { timeout: 5 });
  const failureOfUpgrade = () => {
    try {
      applyNativeScopeMigrations(database, 'workspace', migrations);
    } catch (error) {
      return error;
    }
    throw new Error('The upgrade got past the lock.');
  };
  try {
    expect(classifyUnrecordedScopeFailure(failureOfUpgrade())).toBe('unavailable');

    const prepare = database.prepare.bind(database);
    database.prepare = ((sql: string) => {
      if (/^\s*ROLLBACK\b/iu.test(sql))
        throw new Database.SqliteError('disk I/O error', 'SQLITE_IOERR');
      return prepare(sql);
    }) as typeof database.prepare;
    const rollbackFailure = failureOfUpgrade();
    expect(rollbackFailure).toMatchObject({
      code: 'migration_failed',
      message: expect.stringContaining('rollback_code=SQLITE_IOERR'),
    });
    expect(classifyUnrecordedScopeFailure(rollbackFailure)).toBe('damage');
  } finally {
    database.close();
    release();
  }
}, 60_000);
