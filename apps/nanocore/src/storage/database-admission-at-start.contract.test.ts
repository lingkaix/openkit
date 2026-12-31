// openkit-test-platform: posix
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import {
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
import { serverStoragePath, workspaceGenerationPath } from './fs-layout.js';
import { holdDatabase } from './test-support/held-database.js';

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
  const team = await seedTeam();
  const slow = await slowChecks();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', env: slow.env });
  try {
    expect([...slow.checked()]).toEqual(
      expect.arrayContaining([
        serverStoragePath(team.dataRoot, 'nanohost'),
        wsDbPath(team.dataRoot, team.workspaceId),
      ])
    );
    const { boot } = ok(await core.call('diagnostics.app', {}, team.administrator.session));
    expect(boot.subsystems.storage).toMatchObject({ state: 'ready', reasons: [] });
    const thread = { workspaceId: team.workspaceId, name: 'Works', visibility: 'workspace' };
    ok(await core.call('thread.create', thread, team.owner.session));
  } finally {
    expect(await core.stop()).toBe(0);
  }
}, 120_000);

it('holds a Workspace whose database another process keeps locked as unavailable, with untouched bytes, serves a sibling, and admits it on the next start', async () => {
  const team = await seedTeam();
  const heldWsId = team.workspaceId;
  let siblingWsId!: string;
  const setupCore = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  try {
    siblingWsId = ok(
      await setupCore.call('workspace.create', { name: 'Sibling' }, team.owner.session)
    ).id as string;
  } finally {
    expect(await setupCore.stop()).toBe(0);
  }

  const serverRoot = await copyRoot(team.dataRoot);
  const heldPath = wsDbPath(serverRoot, heldWsId);
  const heldBytesBefore = readFileSync(heldPath);

  const release = holdDatabase(heldPath);
  const heldCore = await startCore({
    dataRoot: serverRoot,
    mode: 'server',
  });
  try {
    expect((await fetch(`${heldCore.baseUrl}/api/health`)).status).toBe(200);
    const diag = ok(await heldCore.call('diagnostics.app', {}, team.administrator.session));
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
      team.owner.session
    );
    expect(denied.status).toBe(503);
    expect(denied.body).toMatchObject({ code: 'operation_storage_unavailable' });

    const siblingThread = ok(
      await heldCore.call(
        'thread.create',
        { workspaceId: siblingWsId, name: 'Sibling works', visibility: 'workspace' },
        team.owner.session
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
    const nextDiag = ok(await nextCore.call('diagnostics.app', {}, team.administrator.session));
    expect(nextDiag.boot.subsystems.storage.state).toBe('ready');
    expect(nextDiag.boot.subsystems.storage.reasons).toEqual([]);
    const reopenedThread = ok(
      await nextCore.call(
        'thread.create',
        { workspaceId: heldWsId, name: 'Admitted next boot', visibility: 'workspace' },
        team.owner.session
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
  const team = await seedTeam();
  type Listed = { readonly workspace: { readonly id: string; readonly kind: string } };
  let personalWsId!: string;
  const setupCore = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  try {
    personalWsId = ok(await setupCore.call('workspace.list', {}, team.owner.session)).items.find(
      ({ workspace }: Listed) => workspace.kind === 'personal'
    ).workspace.id as string;
  } finally {
    expect(await setupCore.stop()).toBe(0);
  }

  const sessionRoot = await copyRoot(team.dataRoot);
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
        { workspaceId: team.workspaceId, name: 'Shared works', visibility: 'workspace' },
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
