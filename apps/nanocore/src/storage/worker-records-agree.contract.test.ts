// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, copyRoot, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import { workspaceGenerationPath } from './fs-layout.js';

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
  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
  });
  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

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

  /** What the backup says of stored work after a change that somebody made while no Core ran. */
  const backUpAfter = async ({ dataRoot }: Core, change: () => (() => void) | undefined) => {
    const undo = change();
    const later = await startCore({ dataRoot, mode: 'server', identified: true });
    const answer = await backUp(later);
    await later.stop();
    undo?.();
    return answer;
  };

  /** Changes one stored value of a Turn. The answer changes it back. */
  const change = (
    { dataRoot }: Core,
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
      change({ dataRoot } as Core, turnId, [table, column], () => value);
    };
  };
  const lastDigit = (value: string) => value.slice(0, -1) + (value.endsWith('0') ? '1' : '0');

  it('are in no good backup when one of them says something else than the others', async () => {
    // A-STO-30, A-STO-95
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const task = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    await host.disconnect();
    expect(await backUp(core)).toEqual(good);
    await core.stop();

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
        await backUpAfter(core, () => change(core, task.turnId, place, to)),
        place.join('.')
      ).toEqual(refused);
    expect(await backUpAfter(core, () => undefined)).toEqual(good);
  }, 180_000);

  /** The package that a Turn names as the one of its Worker. */
  const packageOf = (from: Core, { threadId, turnId }: WorkerTask) =>
    from.call(
      'turn.read',
      { workspaceId: seed.team.workspaceId, threadId, turnId },
      seed.team.owner.session
    );
  /** What a Turn and a backup say after a change that somebody made while no Core ran. */
  const answersAfter = async (
    core: Core,
    task: WorkerTask,
    changes: readonly (() => () => void)[]
  ) => {
    const undo = changes.map((make) => make());
    const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    const { status, body } = await packageOf(later, task);
    const answers = [status === 200 ? body.contextPackageDigest : status, await backUp(later)];
    await later.stop();
    for (const back of undo.reverse()) back();
    return answers;
  };
  const contextOf = ({ dataRoot }: Core, { threadId, turnId }: WorkerTask) =>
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
        const kept = `${contextOf(core, task)}.json`;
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
      const lost = replace(join(contextOf(core, task), 'instructions.md'));
      expect(await answersAfter(core, task, [lost])).toEqual([null, good]);
    },
    180_000
  );

  it('keep what the Worker got, also when a file of it is lost', async () => {
    // A-STO-30, A-STO-95
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const task = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    const digest = ok(await packageOf(core, task)).contextPackageDigest;
    expect(digest).toMatch(/^ctxpkg_sha256_/);
    await host.disconnect();
    await core.stop();

    const context = contextOf(core, task);
    const record = `${context}.json`;
    const damages = [
      replace(join(context, 'instructions.md')),
      replace(join(context, 'instructions.md'), (path) => writeFileSync(path, 'Paint it red.')),
      replace(join(context, 'package.json')),
      replace(record),
    ];
    // The past does not change with a file that is lost now, and a backup is made without it.
    for (const damage of damages)
      expect(await answersAfter(core, task, [damage])).toEqual([digest, good]);

    // Up to 0.2.0-rc.4 the checkpoint named the request of the Task. A crash right after the start leaves none.
    const checkpoint = ['worker_turn_checkpoints', 'context_digest'] as const;
    for (const said of [sha256('the request of the Task'), null]) {
      const older = () => change(core, task.turnId, checkpoint, () => said);
      expect(await answersAfter(core, task, [older])).toEqual([digest, good]);
      expect(await answersAfter(core, task, [older, replace(record)])).toEqual([null, good]);
    }
    const older = () => change(core, task.turnId, checkpoint, () => null);
    const unreadable = replace(record, (path) => mkdirSync(path));
    const [answer, backup] = await answersAfter(core, task, [older, unreadable]);
    expect(answer).toBeGreaterThanOrEqual(400);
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

    // Up to 0.2.0-rc.4 the checkpoint did not name the package. What Core placed still tells of it.
    change(core, task.turnId, ['worker_turn_checkpoints', 'context_digest'], () => null);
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
    rmSync(`${contextOf(core, task)}.json`);
    expect(await read()).toEqual([409, 'recovery_required']);
  });

  it('still name the places that an earlier release recorded', async () => {
    const { workspaceId, owner, member } = seed.team;
    const core = await startCore({
      dataRoot: await copyRoot(seed.team.dataRoot),
      mode: 'server',
      identified: true,
    });
    const openThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Earlier release workspace thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const openMsgReq = randomUUID();
    const openTurnId = ok(
      await core.call(
        'thread.message-append',
        { workspaceId, threadId: openThreadId, text: 'Open work', requestId: openMsgReq },
        owner.session,
        openMsgReq
      )
    ).turnId as string;
    const privateThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Earlier release private thread', visibility: 'private' },
        owner.session
      )
    ).id as string;
    const privateMsgReq = randomUUID();
    const privateTurnId = ok(
      await core.call(
        'thread.message-append',
        { workspaceId, threadId: privateThreadId, text: 'Private work', requestId: privateMsgReq },
        owner.session,
        privateMsgReq
      )
    ).turnId as string;
    await core.stop();

    const at = '2026-11-02T09:00:00.000Z';
    const seedRc4Handle = (
      database: Database.Database,
      opts: { packageSnapshotId: string; turnId: string; sessionId: string; rootRef: string }
    ) => {
      const inputId = `context_${opts.turnId}`;
      const inputSnapshotId = `wis_${opts.packageSnapshotId}_${inputId}`;
      const materializationRecordId = `wmr_${opts.packageSnapshotId}_${inputId}`;
      const handleId = `bwh_${materializationRecordId}`;
      const inputSnapshot = {
        id: inputSnapshotId,
        workspaceId,
        resourceId: inputId,
        resourceKind: 'filesystem',
        strategy: 'filesystem',
        pathScope: [inputId],
        writableRoots: [],
        ignoredPaths: [],
        generatedFiles: [],
        base: { commit: null, contentDigest: null },
        backend: { kind: 'openshell', label: 'openshell worker backend', capabilitySummary: [] },
        createdAt: at,
      };
      const materialization = {
        id: materializationRecordId,
        inputSnapshotId,
        workspaceId,
        backendKind: 'openshell',
        packageSnapshotId: opts.packageSnapshotId,
        workerSessionId: opts.sessionId,
        strategy: 'filesystem',
        materializedRootRef: opts.rootRef,
        base: { commit: null, contentDigest: null },
        policyDigest: sha256(opts.packageSnapshotId),
        readinessEvidence: [{ kind: 'sandbox.created', ref: opts.sessionId }],
        createdAt: at,
      };
      const handle = {
        id: handleId,
        workspaceId,
        materializationRecordId,
        backendKind: 'openshell',
        packageSnapshotId: opts.packageSnapshotId,
        workerSessionId: opts.sessionId,
        transportRefs: [{ kind: 'materialized-root', ref: opts.rootRef }],
        cleanupStatus: 'pending',
        retention: 'until-reconciliation',
        createdAt: at,
        updatedAt: at,
      };
      database
        .prepare(
          `INSERT INTO workspace_input_snapshots (
             input_snapshot_id, workspace_id, resource_id, strategy,
             payload_json, created_at, updated_at, schema_version
           ) VALUES (?, ?, ?, 'filesystem', ?, ?, ?, 1)`
        )
        .run(inputSnapshotId, workspaceId, inputId, JSON.stringify(inputSnapshot), at, at);
      database
        .prepare(
          `INSERT INTO workspace_materialization_records (
             materialization_record_id, workspace_id, input_snapshot_id,
             package_snapshot_id, worker_session_id, strategy, payload_json,
             created_at, updated_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, 'filesystem', ?, ?, ?, 1)`
        )
        .run(
          materializationRecordId,
          workspaceId,
          inputSnapshotId,
          opts.packageSnapshotId,
          opts.sessionId,
          JSON.stringify(materialization),
          at,
          at
        );
      database
        .prepare(`INSERT INTO backend_workspace_handles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          ...[handle.id, workspaceId, handle.materializationRecordId, handle.backendKind],
          ...[handle.packageSnapshotId, handle.workerSessionId, JSON.stringify(handle), at, at, 1]
        );
      return handle;
    };

    const database = new Database(
      workspaceGenerationPath(join(core.dataRoot, 'workspaces', workspaceId), workspaceId, 1)
    );
    const openHandle = seedRc4Handle(database, {
      packageSnapshotId: 'pkg_older_open',
      turnId: openTurnId,
      sessionId: 'sbxi_older_open',
      rootRef: '/workspace/context-open',
    });
    const privateHandle = seedRc4Handle(database, {
      packageSnapshotId: 'pkg_older_private',
      turnId: privateTurnId,
      sessionId: 'sbxi_older_private',
      rootRef: '/workspace/context-private',
    });
    const orphanHandle = {
      id: 'bwh_orphan_without_materialization',
      workspaceId,
      materializationRecordId: 'wmr_missing_materialization',
      backendKind: 'openshell',
      packageSnapshotId: 'pkg_orphan',
      workerSessionId: 'sbxi_orphan',
      transportRefs: [],
      cleanupStatus: 'pending',
      retention: 'until-reconciliation',
      createdAt: at,
      updatedAt: at,
    };
    database
      .prepare(`INSERT INTO backend_workspace_handles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        ...[
          orphanHandle.id,
          workspaceId,
          orphanHandle.materializationRecordId,
          orphanHandle.backendKind,
        ],
        ...[
          orphanHandle.packageSnapshotId,
          orphanHandle.workerSessionId,
          JSON.stringify(orphanHandle),
          at,
          at,
          1,
        ]
      );
    database.close();

    for (const _ of ['at first', 'after a restart']) {
      const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      const ownerItems = ok(
        await later.call('sync.backend-handle-list', { workspaceId }, owner.session)
      ).items;
      expect(ownerItems).toEqual([privateHandle, openHandle]);
      const memberItems = ok(
        await later.call('sync.backend-handle-list', { workspaceId }, member.session)
      ).items;
      expect(memberItems).toEqual([openHandle]);
      await later.stop();
    }

    // The unlinked orphan row stays stored in SQLite even though reads fail closed on it.
    const checkDb = new Database(
      workspaceGenerationPath(join(core.dataRoot, 'workspaces', workspaceId), workspaceId, 1),
      { readonly: true }
    );
    const storedOrphan = checkDb
      .prepare(
        `SELECT backend_workspace_handle_id AS id FROM backend_workspace_handles WHERE backend_workspace_handle_id = ?`
      )
      .get(orphanHandle.id) as { readonly id: string } | undefined;
    checkDb.close();
    expect(storedOrphan?.id).toBe(orphanHandle.id);
  });

  it('need no record of a Worker that got no place', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.collected = (mode) => (mode === 'baseline' ? { outcome: 'credential_hit' } : undefined);
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('failed');
    await host.disconnect();
    expect(await backUp(core)).toEqual(good);
  });
});
