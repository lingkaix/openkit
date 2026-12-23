// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, copyRoot, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { workspaceGenerationPath } from './fs-layout.js';

/** A new identity for a backup. */
const newBackupId = () => `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/*
 * A backup certifies that its records can be read and that they agree, and a proof of what a Worker
 * got needs records that agree (docs/core/storage.md A-STO-30, A-STO-95). These cases change stored
 * records while no Core runs, as a damaged disk or a wrong edit does.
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
        workspace_materialization_records: `materialization_record_id LIKE '%_context_' || ?`,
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

    const digest = ['worker_turn_checkpoints', 'context_digest'] as const;
    for (const [place, to] of [
      [
        ['runtime_evidence', 'download_manifest_json'],
        (value) => value.replace('events.jsonl', 'evdnts.jsonl'),
      ],
      [['runtime_evidence', 'policy_digest'], lastDigit],
      [['runtime_evidence', 'launch_id'], lastDigit],
      // What the Worker got to read: Core names it at the checkpoint and beside the files.
      [digest, lastDigit],
      [digest, () => sha256('another request')],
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

  it('prove what the Worker got only while both records of its place say the same', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { threadId, turnId } = await (async () => {
      const task = await startTask(core, workspaceId, owner);
      expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
      return task;
    })();
    await host.disconnect();
    const proved = async (from: Core) =>
      ok(await from.call('turn.read', { workspaceId, threadId, turnId }, owner.session))
        .contextPackageDigest;
    const digest = await proved(core);
    expect(digest).toMatch(/^ctxpkg_sha256_/);
    await core.stop();
    const record = ['workspace_materialization_records', 'payload_json'] as const;
    const another = (name: string, value: unknown) => (text: string) =>
      JSON.stringify({ ...JSON.parse(text), [name]: value });
    for (const [to, answer] of [
      [another('createdAt', '2026-01-01T00:00:00.000Z'), null],
      [another('workerSessionId', 'sbxi_other'), null],
      [another('policyDigest', sha256('other')), null],
      [another('readinessEvidence', []), null],
      [(text: string) => `${text} `, digest],
    ] as const) {
      const undo = change(core, turnId, record, to);
      const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      expect(await proved(later), String(to)).toBe(answer);
      await later.stop();
      undo();
    }
  }, 180_000);

  it('need the record of what the Worker got, also when the checkpoint is from an older release', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const task = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    await host.disconnect();
    await core.stop();
    const { threadId, turnId } = task;
    const record = join(
      ...[core.dataRoot, 'workspaces', workspaceId, 'threads', threadId, 'turns', turnId],
      'context-package.json'
    );
    const lose = () => {
      renameSync(record, `${core.dataRoot}/lost.json`);
      return () => renameSync(`${core.dataRoot}/lost.json`, record);
    };
    expect(await backUpAfter(core, lose)).toEqual(refused);

    // Up to 0.2.0-rc.4 the checkpoint named the request of the Task, and once more in its summary.
    const contextDigest = sha256('the request of the Task');
    change(core, turnId, ['worker_turn_checkpoints', 'context_digest'], () => contextDigest);
    change(core, turnId, ['worker_turn_checkpoints', 'diagnostics_summary'], () =>
      JSON.stringify({
        itemIds: [],
        artifactIds: [],
        contextAssembly: { contextDigest, contextRefs: [], knowledgeSelectionInput: null },
      })
    );
    expect(await backUpAfter(core, () => undefined)).toEqual(good);
    expect(await backUpAfter(core, lose)).toEqual(refused);
  }, 180_000);

  it('still name the places that an earlier release recorded', async () => {
    const { workspaceId, owner } = seed.team;
    const core = await startCore({
      dataRoot: await copyRoot(seed.team.dataRoot),
      mode: 'server',
      identified: true,
    });
    await core.stop();
    const at = '2026-11-02T09:00:00.000Z';
    const handle = {
      id: 'bwh_pkg_older_widgets',
      workspaceId,
      materializationRecordId: 'wmr_pkg_older_widgets',
      backendKind: 'openshell',
      packageSnapshotId: 'pkg_older',
      workerSessionId: 'sbxi_older',
      transportRefs: [],
      cleanupStatus: 'pending',
      retention: 'until-reconciliation',
      createdAt: at,
      updatedAt: at,
    };
    const database = new Database(
      workspaceGenerationPath(join(core.dataRoot, 'workspaces', workspaceId), workspaceId, 1)
    );
    database
      .prepare(`INSERT INTO backend_workspace_handles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        ...[handle.id, workspaceId, handle.materializationRecordId, handle.backendKind],
        ...[handle.packageSnapshotId, handle.workerSessionId, JSON.stringify(handle), at, at, 1]
      );
    database.close();
    for (const _ of ['at first', 'after a restart']) {
      const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      const { items } = ok(
        await later.call('sync.backend-handle-list', { workspaceId }, owner.session)
      );
      expect(items).toEqual([handle]);
      await later.stop();
    }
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
