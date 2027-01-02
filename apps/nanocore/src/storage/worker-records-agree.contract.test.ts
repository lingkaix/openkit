// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { type Core, copyRoot, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { dispatchFor, handIn, openGoal } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  type OutsideHost,
  openWorkers,
  restart,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import { countOpenSandboxes } from '../test-support/worker-secret.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';

/** A new identity for a backup. */
const newBackupId = () => `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/*
 * A backup certifies that no record of the work of a Worker is lost, and a Turn names what its Worker
 * got only when that Worker started with it (docs/core/storage.md A-STO-30, A-STO-95). These cases
 * change stored files and records while no Core runs, as a damaged disk or an earlier release does.
 */
describe('the stored records of the work of a Worker', () => {
  let provider: ModelProvider;
  let seed: WorkerSeed;
  let completedRoot: string;
  let completedTask: WorkerTask;
  let completedDigest: string;

  /** Asks for a backup until no other backup holds the Workspace. */
  const backUp = async (from: Core) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const { status, body } = await from.call(
        'workspace.backup-capture',
        { workspaceId: seed.team.workspaceId, backupId: newBackupId(), purpose: 'backup' },
        seed.team.administrator.session
      );
      if (body?.code !== 'workspace_frozen' || Date.now() > deadline)
        return { status, says: body?.disposition ?? body?.code };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const good = { status: 200, says: 'sealed' };
  const refused = { status: 409, says: 'recovery_required' };

  /** The package that a Turn names as the one of its Worker. */
  const packageOf = (from: Core, { threadId, turnId }: WorkerTask) =>
    from.call(
      'turn.read',
      { workspaceId: seed.team.workspaceId, threadId, turnId },
      seed.team.owner.session
    );

  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    completedTask = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, completedTask, owner)).toMatchObject({
      status: 'completed',
    });
    completedDigest = ok(await packageOf(core, completedTask)).contextPackageDigest;
    expect(completedDigest).toMatch(/^ctxpkg_sha256_/);
    await host.disconnect();
    expect(await backUp(core)).toEqual(good);
    await core.stop();
    completedRoot = core.dataRoot;
  });
  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  /** What the backup says of stored work after a change that somebody made while no Core ran. */
  const backUpAfter = async (dataRoot: string, change: () => (() => void) | undefined) => {
    const undo = change();
    const later = await startCore({ dataRoot, mode: 'server', identified: true });
    const answer = await backUp(later);
    await later.stop();
    undo?.();
    return answer;
  };

  /** Changes one stored value of a Turn. The answer changes it back. */
  const change = (
    dataRoot: string,
    turnId: string,
    [table, column]: readonly [string, string],
    to: (value: string) => string | null
  ) => {
    const { workspaceId } = seed.team;
    const database = new Database(
      workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
    );
    const where =
      {
        runtime_evidence: `turn_id = ? AND phase = 'transcript-collection'`,
      }[table] ?? 'turn_id = ?';
    const { value } = database
      .prepare(`SELECT ${column} AS value FROM ${table} WHERE ${where}`)
      .get(turnId) as { readonly value: string };
    const changed = to(value);
    expect(changed).not.toBe(value);
    const write = database.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${where}`);
    write.run(changed, turnId);
    database.close();
    return () => {
      change(dataRoot, turnId, [table, column], () => value);
    };
  };
  const lastDigit = (value: string) => value.slice(0, -1) + (value.endsWith('0') ? '1' : '0');

  it('are in no good backup when one of them says something else than the others', async () => {
    // A-STO-30, A-STO-95
    const dataRoot = await copyRoot(completedRoot);
    for (const [place, to] of [
      [
        ['runtime_evidence', 'download_manifest_json'],
        (value) => value.replace('events.jsonl', 'evdnts.jsonl'),
      ],
      [['runtime_evidence', 'policy_digest'], lastDigit],
      [['runtime_evidence', 'launch_id'], lastDigit],
    ] as const satisfies readonly (readonly [
      readonly [string, string],
      (value: string) => string,
    ])[])
      expect(
        await backUpAfter(dataRoot, () => change(dataRoot, completedTask.turnId, place, to)),
        place.join('.')
      ).toEqual(refused);
    expect(await backUpAfter(dataRoot, () => undefined)).toEqual(good);
  }, 180_000);

  /** What a Turn and a backup say after a change that somebody made while no Core ran. */
  const answersAfter = async (
    dataRoot: string,
    task: WorkerTask,
    changes: readonly (() => () => void)[]
  ) => {
    const undo = changes.map((make) => make());
    const later = await startCore({ dataRoot, mode: 'server', identified: true });
    const { status, body } = await packageOf(later, task);
    const answers = [status === 200 ? body.contextPackageDigest : status, await backUp(later)];
    await later.stop();
    for (const back of undo.reverse()) back();
    return answers;
  };
  const contextOf = (dataRoot: string, { threadId, turnId }: WorkerTask) =>
    join(
      ...[dataRoot, 'workspaces', seed.team.workspaceId, 'threads', threadId, 'turns', turnId],
      'context-package'
    );
  /** Puts something else, or nothing, in the place of a stored file. */
  const replace = (path: string, put?: (path: string) => void) => () => {
    renameSync(path, `${path}.away`);
    put?.(path);
    return () => {
      rmSync(path, { recursive: true, force: true });
      renameSync(`${path}.away`, path);
    };
  };

  it.each([
    [
      'refused',
      (host: OutsideHost) => {
        host.answer = ({ operation }) =>
          operation === 'turn.start'
            ? {
                body: {
                  reasonCode: 'dependency_failed',
                  startupFailure: {
                    stage: 'workspace_materialization',
                    reason: 'git_fetch_commit_unavailable',
                  },
                },
                disposition: 'refused',
              }
            : undefined;
      },
      {
        status: 'failed',
        error: {
          code: 'harness_turn_start_failed',
          message: expect.stringContaining('git_fetch_commit_unavailable'),
        },
      },
    ],
    [
      'never got',
      (host: OutsideHost) => {
        host.collected = () => {
          host.harnessAsks = false;
          return undefined;
        };
      },
      { status: 'interrupted', error: { code: 'turn_interrupted' } },
    ],
  ])(
    'name no package when the Worker %s its start, and hold no backup back',
    async (_, arrange, end) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      arrange(host);
      const task = await startTask(core, workspaceId, owner);
      if (end.status === 'interrupted') {
        const kept = `${contextOf(core.dataRoot, task)}.json`;
        await expect.poll(() => existsSync(kept), { timeout: 60_000 }).toBe(true);
        expect((await packageOf(core, task)).body.contextPackageDigest).toBeNull();
        ok(await core.call('turn.interrupt', { ...task }, owner.session));
      }
      expect(await endOfTask(core, host, task, owner)).toMatchObject(end);
      expect(host.turns).toEqual([]);
      expect((await packageOf(core, task)).body.contextPackageDigest).toBeNull();
      await host.disconnect();
      expect(await backUp(core)).toEqual(good);
      await core.stop();
      // Nobody read these files, so nothing is lost with them.
      const lost = replace(join(contextOf(core.dataRoot, task), 'instructions.md'));
      expect(await answersAfter(core.dataRoot, task, [lost])).toEqual([null, good]);
    },
    180_000
  );

  it('keep what the Worker got, also when a file of it is lost', async () => {
    // A-STO-30, A-STO-95
    const dataRoot = await copyRoot(completedRoot);
    const context = contextOf(dataRoot, completedTask);
    const record = `${context}.json`;
    const damages = [
      replace(join(context, 'instructions.md')),
      replace(join(context, 'instructions.md'), (path) => writeFileSync(path, 'Paint it red.')),
      replace(join(context, 'package.json')),
      replace(record),
    ];
    // The past does not change with a file that is lost now, and a backup is made without it.
    for (const damage of damages)
      expect(await answersAfter(dataRoot, completedTask, [damage])).toEqual([
        completedDigest,
        good,
      ]);

    // Earlier checkpoints before context-package digests named the Task request digest, and a crash right after start leaves none. Earlier-release Data Roots are refused on boot (docs/decisions/20261228-earlier_release_root_refusal.md), so this fault shapes the retained row.
    const checkpoint = ['worker_turn_checkpoints', 'context_digest'] as const;
    for (const said of [sha256('the request of the Task'), null]) {
      const older = () => change(dataRoot, completedTask.turnId, checkpoint, () => said);
      expect(await answersAfter(dataRoot, completedTask, [older])).toEqual([completedDigest, good]);
      expect(await answersAfter(dataRoot, completedTask, [older, replace(record)])).toEqual([
        null,
        good,
      ]);
    }
    const older = () => change(dataRoot, completedTask.turnId, checkpoint, () => null);
    const unreadable = replace(record, (path) => mkdirSync(path));
    const [answer, backup] = await answersAfter(dataRoot, completedTask, [older, unreadable]);
    expect(answer).toBe(409);
    expect(backup).toEqual(good);
  }, 300_000);

  it('tell which revision of a Material a Worker of an earlier release got, or that this is lost', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const call = async (operation: string, input: object) =>
      ok(await core.call(operation, { workspaceId, ...input }, owner.session, randomUUID()));
    const { id: threadId } = await call('thread.create', { name: 'Work', visibility: 'workspace' });
    const content = 'Use walnut oil.';
    const { materialId } = await call('material.create', {
      ...{ title: 'Plan', kind: 'markdown', sensitivity: 'internal' },
    });
    const { revisionId } = await call('material.revision-save', {
      ...{ materialId, expectedRevisionId: null, content, contentDigest: sha256(content) },
    });
    await call('material.bind', { threadId, materialId, expectedBindingState: 'not_bound' });
    const task = await startTask(core, workspaceId, owner, threadId);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    await host.disconnect();
    await core.stop();

    // Retained checkpoints without a package digest still resolve the Material revision from the kept delivery record.
    change(core.dataRoot, task.turnId, ['worker_turn_checkpoints', 'context_digest'], () => null);
    const read = async () => {
      const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      const { status, body } = await later.call(
        'material.thread-read',
        { workspaceId, threadId },
        owner.session
      );
      await later.stop();
      return [status, body.material?.lastWorkerSeenRevisionId ?? body.code];
    };
    expect(await read()).toEqual([200, revisionId]);
    rmSync(`${contextOf(core.dataRoot, task)}.json`);
    expect(await read()).toEqual([409, 'recovery_required']);
  });

  it('need no record of a Worker that got no place', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.collected = (mode) => (mode === 'baseline' ? { outcome: 'credential_hit' } : undefined);
    const task = await startTask(core, workspaceId, owner);
    const ended = await endOfTask(core, host, task, owner);
    expect(ended).toMatchObject({
      status: 'failed',
      error: { code: 'worker_files_contain_secret' },
    });
    expect(host.turns).toEqual([]);
    expect((await packageOf(core, task)).body.contextPackageDigest).toBeNull();
    await host.disconnect();
    expect(await backUp(core)).toEqual(good);
  });

  /** Removes the version from the stored record of one ended Task, as damage would. */
  const dropTaskVersion = ({ dataRoot }: Core, workspaceId: string, threadId: string) => {
    const deployment = new Database(coreDbPath(dataRoot), { readonly: true });
    const { generation } = deployment
      .prepare(
        'SELECT active_db_generation AS generation FROM workspace_registry WHERE workspace_id = ?'
      )
      .get(workspaceId) as { readonly generation: number };
    deployment.close();
    const root = join(dataRoot, 'workspaces', workspaceId);
    const database = new Database(workspaceGenerationPath(root, workspaceId, generation));
    const stored = database.prepare(
      'SELECT task_instances_json AS json FROM control_threads WHERE id = ?'
    );
    const read = () => (stored.get(threadId) as { readonly json: string }).json;
    const tasks = Object.values(JSON.parse(read()) as Record<string, Record<string, unknown>>);
    expect(tasks).toMatchObject([{ state: 'Completed', revision: expect.any(Number) }]);
    database
      .prepare(
        'UPDATE control_threads SET task_instances_json = json_remove(task_instances_json, ?) WHERE id = ?'
      )
      .run(`$."${tasks[0]!.taskId}".revision`, threadId); // write-time-exception: damage
    expect(read()).not.toContain('"revision"');
    database.close();
  };

  it('still let the Workspace be backed up, archived and restored when an ended Task lost its version', async () => {
    // A-STO-57: these only have to know that the Task is not unfinished work.
    const goal = await openGoal(seed, provider, ({ record, results }) => {
      const [task] = record.tasks;
      if (!task)
        return results.length === 0
          ? dispatchFor(record, 'Write the guide.')
          : { text: 'I gave the work to a Worker.' };
      if (!task.turns[0]?.completedAt) return { text: 'The Worker works.' };
      const [items] = results;
      if (!items)
        return { toolCalls: [{ name: 'thread_items', arguments: { threadId: task.threadId } }] };
      if (results.length > 1) return { text: 'I handed it in.' };
      const answer = items.items.findLast(
        ({ type }: { type: string }) => type === 'assistant-message'
      );
      return handIn(record, answer.id);
    });
    await goal.selectCard();
    const worker = await goal.worker();
    worker.say('The guide is written.');
    accepted(await worker.finish());
    await goal.decide('goal.completion.accept');
    await goal.shows('the end of the Goal', (view) => view.goal.disposition);
    const core = goal.core();
    await expect.poll(() => countOpenSandboxes(core, seed), { timeout: 45_000 }).toBe(0);
    await goal.host.disconnect();
    await core.stop();
    const { workspaceId } = goal;
    dropTaskVersion(core, workspaceId, worker.lineage.threadId);

    const next = await restart(core, { host: goal.host });
    const { owner, administrator } = seed.team;
    const backupId = newBackupId();
    const capture = { workspaceId, backupId, purpose: 'backup' };
    const captured = await next.call('workspace.backup-capture', capture, administrator.session);
    expect(captured.body, captured.raw).toMatchObject({ disposition: 'sealed' });
    const archived = await next.call('workspace.archive', { workspaceId }, owner.session);
    expect(archived.body, archived.raw).toMatchObject({ state: 'archived' });
    const input = await reviewedRestore(next, workspaceId, backupId, administrator.session);
    const restored = await next.call('workspace.backup-restore', input, administrator.session);
    expect(restored.body, restored.raw).toMatchObject({ disposition: 'restored' });
    await goal.host.disconnect();
  }, 240_000);
});
