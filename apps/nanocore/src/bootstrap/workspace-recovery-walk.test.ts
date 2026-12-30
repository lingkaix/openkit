// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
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
import {
  assertScopeAdmitted,
  computeBootReadinessSnapshot,
  computeCurrentReadiness,
  isScopeAdmitted,
} from './readiness.js';
import { recoverWorkspaces } from './workspace-recovery-walk.js';

vi.mock('../storage/workspace-target.js', () => ({
  activeWorkspaceTargets: async () => [{ dbKey: 'workspace:broken' }, { dbKey: 'workspace:whole' }],
}));

afterEach(() => vi.restoreAllMocks());
afterAll(disposeCores);

function wsDbPath(dataRoot: string, workspaceId: string): string {
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

async function createQuickCheckClockStallPreload(): Promise<string> {
  const preloadPath = join(await fixtureRoot(), 'quick-check-clock-stall-preload.mjs');
  writeFileSync(
    preloadPath,
    [
      'import { createRequire } from "node:module";',
      'import { join } from "node:path";',
      'const require = createRequire(join(process.cwd(), "package.json"));',
      'const Database = require("better-sqlite3");',
      'const targetWs = process.env.OPENKIT_TEST_STALL_WS ?? "";',
      'const stallMs = Number(process.env.OPENKIT_TEST_STALL_MS ?? "0");',
      'const stallNs = BigInt(stallMs) * 1_000_000n;',
      'const realHrtimeBigint = process.hrtime.bigint.bind(process.hrtime);',
      'const realPerfNow = globalThis.performance.now.bind(globalThis.performance);',
      'let fired = false;',
      'let offsetMs = 0;',
      'let offsetNs = 0n;',
      'process.hrtime.bigint = () => realHrtimeBigint() + offsetNs;',
      'globalThis.performance.now = () => realPerfNow() + offsetMs;',
      'const realPrepare = Database.prototype.prepare;',
      'Database.prototype.prepare = function (sql, ...rest) {',
      '  if (!fired && targetWs && String(this?.name ?? "").includes(targetWs) && String(sql).includes("quick_check")) {',
      '    fired = true;',
      '    offsetMs += stallMs;',
      '    offsetNs += stallNs;',
      '  }',
      '  return realPrepare.call(this, sql, ...rest);',
      '};',
    ].join('\n')
  );
  return preloadPath;
}

function stallEnv(preloadPath: string, workspaceId: string, ms = 300) {
  return {
    NODE_OPTIONS: `--import=${preloadPath}`,
    OPENKIT_TEST_STALL_WS: workspaceId,
    OPENKIT_TEST_STALL_MS: String(ms),
  };
}

// A-FLT-68
it('holds the Workspace that cannot be recovered, names it, and recovers the others', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const dataRoot = `recovery-walk-${randomUUID()}`;
  const recovered: string[] = [];
  await recoverWorkspaces(dataRoot, 'assistant-turn-recovery', undefined, async (workspaceId) => {
    if (workspaceId === 'broken') throw new Error('The list cannot be read.');
    recovered.push(workspaceId);
  });

  expect(recovered).toEqual(['whole']);
  expect(isScopeAdmitted(dataRoot, 'workspace', 'broken')).toBe(false);
  expect(isScopeAdmitted(dataRoot, 'workspace', 'whole')).toBe(true);
  const readiness = computeCurrentReadiness({
    snapshot: computeBootReadinessSnapshot({ bootId: 'boot_walk' }),
    dataRoot,
    vaultHealth: 'available',
    llmGatewayAvailable: true,
  });
  expect(readiness.acceptingProductWork).toBe(true);
  expect(readiness.subsystems.storage).toMatchObject({
    state: 'degraded',
    reasons: [{ blocks: ['workspace:broken'] }],
  });
  expect(JSON.stringify(log.mock.calls)).toContain('assistant-turn-recovery');
});

it('ends when Core stops, and holds no Workspace for it', async () => {
  const dataRoot = `recovery-walk-${randomUUID()}`;
  const shutdown = new AbortController();
  const walk = recoverWorkspaces(dataRoot, 'assistant-turn-recovery', shutdown.signal, async () => {
    shutdown.abort(new Error('stop'));
    throw new Error('The database is closed.');
  });
  await expect(walk).rejects.toThrow('stop');
  expect(isScopeAdmitted(dataRoot, 'workspace', 'broken')).toBe(true);
});

it('holds a Workspace whose recovery step hits storage unavailability as 503 while recovering its sibling', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const dataRoot = `recovery-walk-busy-${randomUUID()}`;
  const recovered: string[] = [];
  await recoverWorkspaces(dataRoot, 'worker-turn-recovery', undefined, async (workspaceId) => {
    if (workspaceId === 'broken') throw new ControlStoreWorkerError('busy', 'not-committed');
    recovered.push(workspaceId);
  });

  expect(recovered).toEqual(['whole']);
  expect(isScopeAdmitted(dataRoot, 'workspace', 'broken')).toBe(false);
  expect(isScopeAdmitted(dataRoot, 'workspace', 'whole')).toBe(true);
  expect(() => assertScopeAdmitted(dataRoot, 'workspace', 'broken')).toThrow(
    expect.objectContaining({ code: 'operation_storage_unavailable', status: 503 })
  );
  const readiness = computeCurrentReadiness({
    snapshot: computeBootReadinessSnapshot({ bootId: 'boot_walk_busy' }),
    dataRoot,
    vaultHealth: 'available',
    llmGatewayAvailable: true,
  });
  expect(readiness.subsystems.storage).toMatchObject({
    state: 'degraded',
    reasons: [
      {
        code: 'storage.scope-unavailable',
        message: expect.stringContaining('reason=unavailable.'),
        blocks: ['workspace:broken'],
      },
    ],
  });
});

it('holds a slow intact Workspace as 503 during server boot inspection with reason=unavailable and untouched bytes, serves a sibling, and admits it on the next normal boot', async () => {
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

  const preloadPath = await createQuickCheckClockStallPreload();
  const serverRoot = await copyRoot(team.dataRoot);
  const heldPath = wsDbPath(serverRoot, heldWsId);
  const heldBytesBefore = readFileSync(heldPath);

  const stalledCore = await startCore({
    dataRoot: serverRoot,
    mode: 'server',
    env: stallEnv(preloadPath, heldWsId),
  });
  try {
    expect((await fetch(`${stalledCore.baseUrl}/api/health`)).status).toBe(200);
    const diag = ok(await stalledCore.call('diagnostics.app', {}, team.administrator.session));
    expect(diag.boot.acceptingProductWork).toBe(true);
    expect(diag.boot.subsystems.storage.reasons).toEqual([
      {
        code: 'storage.scope-unavailable',
        message: `storage: workspace ${heldWsId}; check=database; stage=scope-admission. reason=unavailable.`,
        blocks: [`workspace:${heldWsId}`],
      },
    ]);

    const denied = await stalledCore.call(
      'thread.create',
      { workspaceId: heldWsId, name: 'Held', visibility: 'workspace' },
      team.owner.session
    );
    expect(denied.status).toBe(503);
    expect(denied.body).toMatchObject({ code: 'operation_storage_unavailable' });

    const siblingThread = ok(
      await stalledCore.call(
        'thread.create',
        { workspaceId: siblingWsId, name: 'Sibling works', visibility: 'workspace' },
        team.owner.session
      )
    );
    expect(siblingThread.id).toMatch(/^th_/);
  } finally {
    expect(await stalledCore.stop()).toBe(0);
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

it('becomes healthy in local mode when an initialized personal Workspace runs out of boot inspection time, answers 503 for it, serves a sibling, and admits it on the next boot', async () => {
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

  const preloadPath = await createQuickCheckClockStallPreload();
  const stalledLocalRoot = await copyRoot(localSeedRoot);
  const personalPath = wsDbPath(stalledLocalRoot, personalWsId);
  const personalBytesBefore = readFileSync(personalPath);

  const stalledLocalCore = await startCore({
    dataRoot: stalledLocalRoot,
    mode: 'local',
    env: stallEnv(preloadPath, personalWsId),
  });
  try {
    expect((await fetch(`${stalledLocalCore.baseUrl}/api/health`)).status).toBe(200);
    const diag = ok(await stalledLocalCore.call('diagnostics.app', {}));
    expect(diag.boot.acceptingProductWork).toBe(true);
    expect(diag.boot.subsystems.storage.reasons).toEqual([
      {
        code: 'storage.scope-unavailable',
        message: `storage: workspace ${personalWsId}; check=database; stage=scope-admission. reason=unavailable.`,
        blocks: [`workspace:${personalWsId}`],
      },
    ]);

    const heldPersonalReply = await stalledLocalCore.call('thread.create', {
      workspaceId: personalWsId,
      name: 'Held personal',
      visibility: 'workspace',
    });
    expect(heldPersonalReply.status).toBe(503);
    expect(heldPersonalReply.body).toMatchObject({ code: 'operation_storage_unavailable' });

    const siblingThread = ok(
      await stalledLocalCore.call('thread.create', {
        workspaceId: siblingWsId,
        name: 'Healthy local sibling',
        visibility: 'workspace',
      })
    );
    expect(siblingThread.id).toMatch(/^th_/);
  } finally {
    expect(await stalledLocalCore.stop()).toBe(0);
  }
  expect(readFileSync(personalPath).equals(personalBytesBefore)).toBe(true);
  expect(existsSync(`${personalPath}-wal`)).toBe(false);
  expect(existsSync(`${personalPath}-shm`)).toBe(false);
  expect(existsSync(`${personalPath}-journal`)).toBe(false);

  const nextLocalCore = await startCore({ dataRoot: stalledLocalRoot, mode: 'local' });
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

  const preloadPath = await createQuickCheckClockStallPreload();
  const sessionRoot = await copyRoot(team.dataRoot);
  const personalPath = wsDbPath(sessionRoot, personalWsId);
  const personalBytesBefore = readFileSync(personalPath);

  const stalledServerCore = await startCore({
    dataRoot: sessionRoot,
    mode: 'server',
    env: stallEnv(preloadPath, personalWsId),
  });
  try {
    const freshOwner = await openSession(stalledServerCore, 'owner');
    const heldPersonalReply = await stalledServerCore.call(
      'thread.create',
      { workspaceId: personalWsId, name: 'Held personal', visibility: 'workspace' },
      freshOwner.session
    );
    expect(heldPersonalReply.status).toBe(503);
    expect(heldPersonalReply.body).toMatchObject({ code: 'operation_storage_unavailable' });

    const sharedThread = ok(
      await stalledServerCore.call(
        'thread.create',
        { workspaceId: team.workspaceId, name: 'Shared works', visibility: 'workspace' },
        freshOwner.session
      )
    );
    expect(sharedThread.id).toMatch(/^th_/);

    const concurrentOutsiderSessions = await Promise.all(
      Array.from({ length: 5 }, () => openSession(stalledServerCore, 'outsider'))
    );
    expect(new Set(concurrentOutsiderSessions.map((person) => person.userId)).size).toBe(1);
  } finally {
    expect(await stalledServerCore.stop()).toBe(0);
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
