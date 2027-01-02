// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Caller,
  type Core,
  copyRoot,
  daysPastMidnight,
  disposeCores,
  ok,
  startCore,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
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
import {
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';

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
  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  const start = (dataRoot: string, daysLater = 0) =>
    startCore({ dataRoot, mode: 'server', identified: true, daysLater });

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
  /** Changes the last byte of a text in a file by one bit. The answer puts it back. */
  const flip = async (core: Core, path: string, text: string) => {
    const file = join(placeOf(core), path);
    const bytes = await readFile(file);
    const at = bytes.indexOf(text) + text.length - 1;
    expect(at, text).toBeGreaterThanOrEqual(text.length - 1);
    bytes[at]! ^= 1;
    const putBack = await lose(core, path, 'missing');
    await writeFile(file, bytes);
    return putBack;
  };
  /** Takes from Core the right to read a file, as a disk can lose the bytes of one. */
  const close = async (core: Core, path: string) => {
    const file = join(placeOf(core), path);
    const { mode } = await stat(file);
    await chmod(file, 0o000);
    return () => chmod(file, mode & 0o777);
  };
  /** Backs the Workspace up, checks the backup, and restores it. Each names the same files. */
  const namedByAll = async (core: Core): Promise<Lost[]> => {
    const { workspaceId, owner } = seed.team;
    const backupId = newBackupId();
    const captured = ok(await backUp(core, backupId));
    expect(captured.disposition).toBe('sealed');
    const checked = ok(await ask(core, 'workspace.backup-verify', { backupId }));
    expect(checked.disposition).toBe('verified');
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    const restored = ok(
      await ask(
        core,
        'workspace.backup-restore',
        await reviewedRestore(core, workspaceId, backupId, seed.team.administrator.session)
      )
    );
    expect(restored.disposition).toBe('restored');
    expect(lostIn(checked)).toEqual(lostIn(captured));
    expect(lostIn(restored)).toEqual(lostIn(captured));
    return lostIn(captured);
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
      await ask(
        core,
        'workspace.backup-restore',
        await reviewedRestore(core, workspaceId, backupId, seed.team.administrator.session)
      )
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

  it('names only the damaged one when a description of a package can still be read', async () => {
    // A-STO-30, A-STO-95
    const core = await start(await copyRoot(written));
    const { turnId } = task;
    const [record, index] = [`${contextOf(task)}.json`, join(contextOf(task), 'package.json')];
    // Each of these is still JSON, and says something else about the package or the search.
    for (const [path, text] of [
      [record, 'contextPackageDigest'],
      [record, 'retrievalTraceDigest'],
      [index, 'fileInventory'],
      [index, 'workerRequestItemId'],
    ] as const) {
      const putBack = await flip(core, path, text);
      const backupId = newBackupId();
      const named = lostIn(ok(await backUp(core, backupId)));
      expect(named, text).toEqual([{ turnId, path, state: 'damaged' }]);
      expect(lostIn(ok(await ask(core, 'workspace.backup-verify', { backupId }))), text).toEqual(
        named
      );
      await putBack();
    }
    // Two copies of one deployment cannot run at once.
    await core.stop();
    // The index names a file that never was, and the record a search that never was.
    for (const [path, text] of [
      [index, 'instructions.md'],
      [record, 'retrievalTraceRef'],
    ] as const) {
      const copy = await start(await copyRoot(written));
      await flip(copy, path, text);
      expect(await namedByAll(copy), text).toEqual([{ turnId, path, state: 'damaged' }]);
      await copy.stop();
    }
  }, 300_000);

  it('names the files that the disk does not give back any more', async () => {
    // A-STO-30, A-STO-95
    const core = await start(await copyRoot(written));
    const { turnId } = task;
    const place = placeOf(core);
    const index = join(contextOf(task), 'package.json');
    const kept = [
      ...(await filesBelow(place, 'threads')).filter((path) => path !== index),
      ...(await filesBelow(place, 'evidence/backend')).filter((path) =>
        path.startsWith('evidence/backend/evb_')
      ),
    ];
    const missing = (paths: readonly string[]) =>
      inOrder(paths.map((path) => ({ turnId, path, state: 'missing' })));
    const open: (() => Promise<void>)[] = [];
    for (const path of kept) open.push(await close(core, path));
    expect(kept.some((path) => path.includes('/retrieval-traces/'))).toBe(true);
    expect(lostIn(ok(await backUp(core)))).toEqual(missing(kept));
    // Without the index, their place says whose files they are.
    open.push(await close(core, index));
    expect(lostIn(ok(await backUp(core)))).toEqual(missing([...kept, index]));
    for (const openAgain of open) await openAgain();
    expect(lostIn(ok(await backUp(core)))).toEqual([]);

    const path = join(contextOf(task), 'instructions.md');
    await close(core, path);
    expect(await namedByAll(core)).toEqual(missing([path]));
  }, 300_000);

  /** Exercise the real restore admission on a stopped copy, with one change outside Core. */
  const expectStaleLoss = async (
    core: Core,
    backupId: string,
    when: 'after review' | 'before preservation',
    change: () => Promise<void>
  ) => {
    const { workspaceId, administrator, owner } = seed.team;
    const { dataRoot } = core;
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    await core.stop();
    const caller = {
      kind: 'user' as const,
      userId: administrator.userId,
      isDeploymentAdministrator: true,
    };
    const target = { caller, actor: seedRestoreActor(dataRoot, caller), workspaceId, backupId };
    try {
      const preview = await inspectWorkspaceRestoreComparison(dataRoot, {
        ...target,
        recheck: async () => {},
      });
      expect(preview.canRestore).toBe(true);
      expect(preview.coverage.liveDamage.status).toBe('clean');
      expect(preview.live).toMatchObject({ lifecycleState: 'archived', generation: 1 });
      if (when === 'after review') await change();
      let checks = 0;
      await expect(
        restoreWorkspaceWithChoice(dataRoot, {
          ...target,
          requestId: randomUUID(),
          confirmedChoice: preview.canonicalChoice!,
          recheck: async () => {
            // The first check closes the fresh comparison. The next one precedes the safety copy.
            checks++;
            if (when === 'before preservation' && checks === 2) await change();
          },
        })
      ).rejects.toMatchObject({
        status: 409,
        code: 'conflict',
        details: { reason: 'restore_choice_changed' },
      });
      expect(checks).toBe(when === 'before preservation' ? 2 : 1);
      const db = new Database(coreDbPath(dataRoot), { readonly: true });
      try {
        expect(
          db
            .prepare("SELECT count(*) FROM lifecycle_original_commits WHERE edge_id='W7'")
            .pluck()
            .get()
        ).toBe(0);
        expect(
          db
            .prepare(
              'SELECT lifecycle_state, active_db_generation, revision FROM workspace_registry WHERE workspace_id=?'
            )
            .get(workspaceId)
        ).toEqual({
          lifecycle_state: 'archived',
          active_db_generation: 1,
          revision: preview.live.registryRevision,
        });
      } finally {
        db.close();
      }
    } finally {
      await shutdownAllCoreStorageClients({ drain: true });
      await shutdownFileWorker();
    }
  };

  it('refuses an absent file that returns unreadable after comparison and before preservation', async () => {
    // A-STO-30, A-STO-95
    const core = await start(await copyRoot(written));
    const backupId = newBackupId();
    expect(lostIn(ok(await backUp(core, backupId)))).toEqual([]);
    const path = join(contextOf(task), 'instructions.md');
    const file = join(placeOf(core), path);
    const putBack = await lose(core, path, 'missing');
    expect(lostIn(ok(await backUp(core)))).toEqual([
      { turnId: task.turnId, path, state: 'missing' },
    ]);
    await expectStaleLoss(core, backupId, 'before preservation', async () => {
      await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      await putBack();
      await close(core, path);
      await expect(readFile(file)).rejects.toMatchObject({ code: 'EACCES' });
    });
    expect((await stat(file)).mode & 0o777).toBe(0);
  }, 180_000);

  it('binds a changed index even when only the whole Context Package can be named', async () => {
    // A-STO-30, A-STO-95. A launch without independent proof of the placed context.
    const dataRoot = await copyRoot(written);
    const place = join(dataRoot, 'workspaces', task.workspaceId);
    let removed = 0;
    for (const path of await filesBelow(place, 'runtime/launches')) {
      if (!path.includes('/aep-snapshots/') || !path.endsWith('.json')) continue;
      const file = join(place, path);
      const record = JSON.parse(await readFile(file, 'utf8'));
      if (record.turnId !== task.turnId) continue;
      for (const input of record.snapshot.workspace.inputs) {
        if (input.materialization?.slotId !== 'context') continue;
        expect(typeof input.materialization.contentDigest).toBe('string');
        delete input.materialization;
        removed++;
      }
      record.contentDigest = sha256Hex(JSON.stringify(record.snapshot));
      await chmod(file, 0o600);
      await writeFile(file, JSON.stringify(record));
    }
    expect(removed).toBeGreaterThan(0);
    const core = await start(dataRoot);
    const backupId = newBackupId();
    expect(lostIn(ok(await backUp(core, backupId)))).toEqual([]);
    const path = contextOf(task);
    const record = join(place, `${path}.json`);
    const description = await readFile(record, 'utf8');
    const index = join(place, path, 'package.json');
    const original = await readFile(index, 'utf8');
    await chmod(index, 0o600);
    // Both parse as the original index but neither has the bytes proved by the record.
    for (const suffix of ['\t', ' ']) {
      await writeFile(index, original + suffix);
      expect(lostIn(ok(await backUp(core)))).toEqual([
        { turnId: task.turnId, path, state: 'damaged' },
      ]);
    }
    await expectStaleLoss(core, backupId, 'after review', async () => {
      await writeFile(index, `${original}\t`);
    });
    const changed = await readFile(index, 'utf8');
    expect(changed === `${original}\t`).toBe(true);
    expect(JSON.stringify(JSON.parse(changed)) === JSON.stringify(JSON.parse(original))).toBe(true);
    expect((await readFile(record, 'utf8')) === description).toBe(true);
  }, 180_000);

  it('is refused when Core lost something of its own', async () => {
    // A-STO-30
    const dataRoot = await copyRoot(written);
    const place = join(dataRoot, 'workspaces', seed.team.workspaceId);
    // No Core runs yet: a running one makes and removes files of its databases at any time.
    const files: string[] = [];
    for (const path of await filesBelow(place, '.'))
      if ((await readFile(join(place, path))).includes(BUDGET)) files.push(path);
    expect(files).toHaveLength(1);
    const core = await start(dataRoot);
    await lose(core, join(contextOf(task), 'instructions.md'), 'missing');
    ok(await backUp(core));
    // An unknown file belongs to nobody, also in the directory of a package.
    const unknown = join(contextOf(task), 'unknown.md');
    await writeFile(join(place, unknown), 'Nobody placed this.');
    for (const damage of [
      () => lose(core, files[0]!, 'missing'),
      () => lose(core, files[0]!, 'damaged'),
      () => close(core, files[0]!),
      () => close(core, unknown),
    ]) {
      const putBack = await damage();
      expect(await backUp(core)).toMatchObject({
        status: 409,
        body: { code: 'recovery_required' },
      });
      await putBack();
    }
    ok(await backUp(core));
  }, 180_000);

  it('is refused when the disk does not give back a search of an agent inside Core', async () => {
    // A-STO-30: the Knowledge Manager keeps its searches where the ones of a Worker are.
    const core = await start(await copyRoot(written));
    const { workspaceId, owner } = seed.team;
    const question = { workspaceId, question: 'What is on the page lapwing?' };
    provider.answer = (request) => {
      // biome-ignore lint/suspicious/noExplicitAny: A result is read by its documented members.
      const found = lastToolResult(request) as any;
      const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
      if (found === undefined) return use('knowledge_retrieval', { query: 'lapwing' });
      const answer = { answer: 'Nothing.', citationIds: [], uncertainty: 'Nobody knows.' };
      return use('knowledge_result', answer);
    };
    const { threadId, turnId } = ok(await core.call('knowledge.ask', question, owner.session));
    const [trace] = await filesBelow(
      placeOf(core),
      join('threads', threadId, 'turns', turnId, 'retrieval-traces')
    );
    const ofWorker = (await filesBelow(placeOf(core), 'threads')).find(
      (path) => path.includes(task.turnId) && path.includes('/retrieval-traces/')
    );
    const openWorker = await close(core, ofWorker!);
    const lost = [{ turnId: task.turnId, path: ofWorker, state: 'missing' }];
    expect(lostIn(ok(await backUp(core)))).toEqual(lost);
    const open = await close(core, trace!);
    expect(await backUp(core)).toMatchObject({ status: 409, body: { code: 'recovery_required' } });
    await open();
    await openWorker();
    expect(lostIn(ok(await backUp(core)))).toEqual([]);

    // A trace that is gone for good holds back nothing, and it is named: its Turn still counts on it.
    await lose(core, trace!, 'missing');
    expect(lostIn(ok(await backUp(core)))).toEqual([{ turnId, path: trace, state: 'missing' }]);
  }, 180_000);

  it('is refused while the Worker still works, and made once its work ended', async () => {
    // A-STO-30, A-STO-95
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const working = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, working);
    const path = join(contextOf(working), 'instructions.md');
    for (const damage of [() => close(core, path), () => lose(core, path, 'missing')]) {
      const putBack = await damage();
      const refused = await backUp(core);
      expect(refused.status, refused.raw).toBe(409);
      await putBack();
    }
    await lose(core, path, 'missing');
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
    const core = await start(dataRoot, daysPastMidnight() + 1);
    const date = new Date(core.now()).toISOString().slice(0, 10);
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
