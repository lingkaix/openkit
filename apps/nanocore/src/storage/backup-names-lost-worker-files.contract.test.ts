// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { type ContentRead, importFile, writeKnowledge } from '../test-support/workspace-content.js';
import { workspaceGenerationPath } from './fs-layout.js';

/** A new identity for a backup. */
const newBackupId = () => `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;

const DAY_MS = 86_400_000;
/** The bytes of a file that a person gave to Core. */
const BUDGET = 'The budget of the launch is a plover.';

interface Lost {
  readonly turnId: string;
  readonly path: string;
  readonly state: 'missing' | 'damaged';
}

const inOrder = (files: readonly Lost[]) => [...files].sort((a, b) => a.path.localeCompare(b.path));

/*
 * A Workspace backup silently omits nothing (docs/core/storage.md A-STO-30). Files that Core kept of
 * the work of a Worker lie outside the database, and after that work ended nobody can write them again
 * (A-STO-95). So a backup names the ones that are lost, and holds everything else.
 */
describe('a backup of a Workspace that lost files of its Workers', () => {
  let provider: ModelProvider;
  let seed: WorkerSeed;
  let task: WorkerTask;
  /** A stopped deployment with one finished Worker and some Knowledge. */
  let written: string;
  let reads: readonly ContentRead[];
  /** A Token of the administrator that outlives a day. */
  let nextDay: Caller;
  const started: Core[] = [];

  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    reads = await writeKnowledge(core, workspaceId, owner);
    ok(await importFile(core, workspaceId, { title: 'Budget', bytes: BUDGET }, owner.session));
    const token = {
      scope: 'server-admin',
      ownerUserId: administrator.userId,
      expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString(),
    };
    nextDay = {
      authorization: `Bearer ${ok(await core.call('token.create', token, administrator.session)).token}`,
    };
    const call = async (operation: string, input: object) =>
      ok(await core.call(operation, { workspaceId, ...input }, owner.session));
    const thread = await call('thread.create', { name: 'Work', visibility: 'workspace' });
    // The words of the page, so Core searches the notebook for this Worker and keeps the search.
    const input = { threadId: thread.id, input: 'Page lapwing' };
    task = { workspaceId, threadId: thread.id, turnId: (await call('task.start', input)).turn.id };
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    await host.disconnect();
    await core.stop();
    written = core.dataRoot;
  });
  afterEach(async () => {
    for (const core of started.splice(0)) await core.kill();
  });
  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  const start = async (dataRoot: string, daysLater = 0) => {
    const core = await startCore({ dataRoot, mode: 'server', identified: true, daysLater });
    started.push(core);
    return core;
  };

  /** Asks as the administrator, and waits while another backup holds the Workspace. */
  const ask = async (core: Core, operation: string, input: object = {}) => {
    const { workspaceId, administrator } = seed.team;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const reply = await core.call(operation, { workspaceId, ...input }, administrator.session);
      if (reply.body?.code !== 'workspace_frozen' || Date.now() > deadline) return reply;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const backUp = (core: Core, backupId = newBackupId()) =>
    ask(core, 'workspace.backup-capture', { backupId, purpose: 'backup' });
  // biome-ignore lint/suspicious/noExplicitAny: The report of a public operation.
  const lostIn = (report: any) => inOrder(report.capture.coverage.lostWorkerFiles);

  const placeOf = ({ dataRoot }: Core) => join(dataRoot, 'workspaces', seed.team.workspaceId);
  const contextOf = ({ threadId, turnId }: WorkerTask) =>
    join('threads', threadId, 'turns', turnId, 'context-package');
  const filesBelow = async (place: string, directory: string) =>
    (await readdir(join(place, directory), { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => relative(place, join(entry.parentPath, entry.name)));

  /** Loses one file of the Workspace. The answer puts it back. */
  const lose = async (core: Core, path: string, state: Lost['state']) => {
    const file = join(placeOf(core), path);
    const directory = dirname(file);
    // Core keeps some of these files and directories read-only.
    await chmod(directory, 0o700);
    const aside = `${core.dataRoot}.${randomUUID()}`;
    await rename(file, aside);
    if (state === 'damaged') await writeFile(file, 'Nobody wrote this.');
    return async () => {
      await mkdir(directory, { recursive: true });
      await rm(file, { force: true });
      await rename(aside, file);
    };
  };
  const loseAll = async (core: Core, files: readonly Lost[]) => {
    const back: (() => Promise<void>)[] = [];
    for (const { path, state } of files) back.push(await lose(core, path, state));
    return async () => {
      for (const putBack of back) await putBack();
    };
  };

  it('holds everything else, and says which files of which Turn are lost, also in a restore', async () => {
    // A-STO-30, A-STO-95
    const { workspaceId, owner } = seed.team;
    const core = await start(await copyRoot(written));
    const readAll = async () => {
      const answers: unknown[] = [];
      for (const { operation, input } of [...reads, { operation: 'turn.read', input: { ...task } }])
        answers.push(ok(await core.call(operation, input, owner.session)));
      return answers;
    };
    const before = await readAll();
    const place = placeOf(core);
    const index = join(contextOf(task), 'package.json');
    const context = (await filesBelow(place, 'threads')).filter(
      (path) => path !== index && path !== `${contextOf(task)}.json`
    );
    const evidence = (await filesBelow(place, 'evidence/backend')).filter((path) =>
      path.startsWith('evidence/backend/evb_')
    );
    expect(context.some((path) => path.includes('/retrieval-traces/'))).toBe(true);
    expect(context.some((path) => path.includes('/context-package/'))).toBe(true);
    expect(evidence.length).toBeGreaterThan(0);
    const lost = inOrder(
      [...context, ...evidence].map((path, at) => ({
        turnId: task.turnId,
        path,
        state: at % 2 === 0 ? 'missing' : 'damaged',
      }))
    );
    const putBack = await loseAll(core, lost);

    const backupId = newBackupId();
    const captured = ok(await backUp(core, backupId));
    expect(captured.disposition).toBe('sealed');
    expect(lostIn(captured)).toEqual(lost);
    const checked = ok(await ask(core, 'workspace.backup-verify', { backupId }));
    expect(checked.disposition).toBe('verified');
    expect(lostIn(checked)).toEqual(lost);
    const { auditEvents } = ok(
      await core.call('audit.server-list', { limit: 100 }, seed.team.administrator.session)
    );
    const made = auditEvents.find(
      ({ resource }: { resource: string | null }) => resource === `workspace-backup:${backupId}`
    );
    expect(made).toMatchObject({ action: 'workspace.backup-capture', severity: 'warning' });
    expect(made.summary).toContain(`missing or damaged: ${lost.length}.`);

    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    const restored = ok(
      await ask(core, 'workspace.backup-restore', { backupId, acknowledgeLostSafety: true })
    );
    expect(restored.disposition).toBe('restored');
    expect(lostIn(restored)).toEqual(lost);
    expect(await readAll()).toEqual(before);

    // The files are there again, so the next backup is complete again.
    await putBack();
    expect(lostIn(ok(await backUp(core)))).toEqual([]);
  }, 180_000);

  it('names the description of a package that nobody can read any more', async () => {
    // A-STO-30, A-STO-95
    const core = await start(await copyRoot(written));
    const { turnId } = task;
    for (const path of [`${contextOf(task)}.json`, join(contextOf(task), 'package.json')])
      for (const state of ['missing', 'damaged'] as const) {
        const putBack = await lose(core, path, state);
        const backupId = newBackupId();
        expect(lostIn(ok(await backUp(core, backupId)))).toEqual([{ turnId, path, state }]);
        expect(ok(await ask(core, 'workspace.backup-verify', { backupId })).disposition).toBe(
          'verified'
        );
        await putBack();
      }
    expect(lostIn(ok(await backUp(core)))).toEqual([]);
  }, 180_000);

  it('is refused when Core lost something of its own', async () => {
    // A-STO-30
    const core = await start(await copyRoot(written));
    const place = placeOf(core);
    await lose(core, join(contextOf(task), 'instructions.md'), 'missing');
    ok(await backUp(core));
    const files: string[] = [];
    for (const path of await filesBelow(place, '.'))
      if ((await readFile(join(place, path))).includes(BUDGET)) files.push(path);
    expect(files).toHaveLength(1);
    for (const state of ['missing', 'damaged'] as const) {
      const putBack = await lose(core, files[0]!, state);
      expect(await backUp(core)).toMatchObject({
        status: 409,
        body: { code: 'recovery_required' },
      });
      await putBack();
    }
    ok(await backUp(core));
  }, 180_000);

  it('is refused while the Worker still works, and made once its work ended', async () => {
    // A-STO-30, A-STO-95
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    started.push(core);
    host.worker = (turn) => turn.start();
    const working = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, working);
    const path = join(contextOf(working), 'instructions.md');
    await lose(core, path, 'missing');
    const refused = await backUp(core);
    expect(refused.status, refused.raw).toBe(409);
    accepted(await turn.finish());
    expect(await endOfTask(core, host, working, owner)).toMatchObject({ status: 'completed' });
    await host.disconnect();
    const lost = [{ turnId: working.turnId, path, state: 'missing' }];
    expect(lostIn(ok(await backUp(core)))).toEqual(lost);
  }, 180_000);

  it('is not good any more when it loses another file later', async () => {
    // A-STO-30
    const core = await start(await copyRoot(written));
    const [first, second] = (await filesBelow(placeOf(core), contextOf(task))).filter(
      (path) => !path.endsWith('package.json')
    );
    await lose(core, first!, 'missing');
    const backupId = newBackupId();
    ok(await backUp(core, backupId));
    const bundle = join(
      ...[core.dataRoot, 'server/backups/workspaces', seed.team.workspaceId, backupId]
    );
    const kept = join(bundle, second!);
    expect((await readFile(kept)).length).toBeGreaterThan(0);
    await chmod(dirname(kept), 0o700);
    await rm(kept);
    const checked = await ask(core, 'workspace.backup-verify', { backupId });
    expect(checked.body?.disposition, checked.raw).not.toBe('verified');
  });

  it('misses nothing when the owner of the files let them go', async () => {
    // A-STO-95
    const dataRoot = await copyRoot(written);
    const { workspaceId } = seed.team;
    const place = join(dataRoot, 'workspaces', workspaceId);
    const database = new Database(workspaceGenerationPath(place, workspaceId, 1));
    database.prepare(`UPDATE evidence_bundles SET import_status = 'expired'`).run();
    database.close();
    const core = await start(dataRoot);
    for (const path of await filesBelow(place, 'evidence/backend'))
      if (path.startsWith('evidence/backend/evb_')) await lose(core, path, 'missing');
    expect(lostIn(ok(await backUp(core)))).toEqual([]);
  });

  it('is also made by Core on its own every day', async () => {
    // A-STO-30
    const dataRoot = await copyRoot(written);
    const { workspaceId } = seed.team;
    const path = join(contextOf(task), 'instructions.md');
    await rm(join(dataRoot, 'workspaces', workspaceId, path));
    // The day on which the work was done can have its backup already.
    const core = await start(dataRoot, 1);
    const date = new Date(Date.now() + DAY_MS).toISOString().slice(0, 10);
    const made = async () => {
      const { auditEvents } = ok(await core.call('audit.server-list', { limit: 100 }, nextDay));
      return auditEvents.find(
        // biome-ignore lint/suspicious/noExplicitAny: The answer of a public operation.
        (event: any) =>
          event.action === 'workspace.backup-capture' &&
          event.workspaceId === workspaceId &&
          event.actor.kind === 'system' &&
          event.createdAt.startsWith(date)
      );
    };
    await expect.poll(made, { timeout: 90_000 }).toMatchObject({ severity: 'warning' });
    const backupId = (await made()).resource.replace('workspace-backup:', '');
    const verify = { workspaceId, backupId };
    const checked = ok(await core.call('workspace.backup-verify', verify, nextDay));
    expect(lostIn(checked)).toEqual([{ turnId: task.turnId, path, state: 'missing' }]);
  }, 120_000);
});
