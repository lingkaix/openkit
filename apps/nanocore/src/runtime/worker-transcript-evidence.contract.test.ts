// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';

/** A new identity for a backup. */
const newBackupId = () => `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;

const sha256 = (bytes: Buffer | string) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/*
 * What Core observes of a Worker is kept by default, access to it is restricted, a gap is explicit,
 * and no credential of the Worker is captured (docs/core/storage.md A-STO-92, A-STO-94, A-STO-95).
 */
describe('evidence of a Worker transcript', () => {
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

  /** The records of one Turn as the product shows them. */
  async function evidenceOf(core: Core, turnId: string) {
    const { workspaceId, owner } = seed.team;
    const read = async (operation: string, list: string) =>
      ok(await core.call(operation, { workspaceId }, owner.session))[list].filter(
        (record: { readonly turnId: string }) => record.turnId === turnId
      );
    const bundles = await read('evidence.bundle-list', 'evidenceBundles');
    const records = await read('evidence.runtime-list', 'runtimeEvidence');
    expect(records).toHaveLength(1);
    return { bundles, record: records[0] };
  }
  const kept = (core: Core, bundleId: string, name: string) =>
    join(
      ...[core.dataRoot, 'workspaces', seed.team.workspaceId, 'evidence', 'backend', bundleId, name]
    );

  it('keeps the exact files of an ordinary Turn after a restart, and never shows where they are', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const files = new Map<string, Buffer>();
    const deliver = host.exported;
    host.exported = async (path, turn) => {
      const bytes = await deliver(path, turn);
      if (bytes) files.set(path.split('/').at(-1) as string, bytes);
      return bytes;
    };
    host.worker = async (turn) => {
      await turn.start();
      turn.say('Every line of this stays.');
      accepted(await turn.finish());
    };
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    await host.disconnect();
    await core.stop();

    const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    const { bundles, record } = await evidenceOf(again, task.turnId);
    const digests = ['events.jsonl', 'items.jsonl'].map((name) =>
      sha256(files.get(name) as Buffer)
    );
    expect(bundles).toMatchObject([
      {
        retentionClass: 'restricted-raw',
        sensitivityClass: 'restricted',
        importStatus: 'verified',
        rawEvidenceRefs: [],
        contentDigests: digests,
      },
    ]);
    for (const [name, bytes] of files)
      expect(readFileSync(kept(again, bundles[0].id, name)).equals(bytes)).toBe(true);
    const { launchId, packageSnapshotId } = (host.turns[0] as WorkerTurn).lineage;
    const packaged = JSON.parse(
      readFileSync(
        join(
          ...[core.dataRoot, 'workspaces', workspaceId, 'runtime', 'launches', `${launchId}`],
          ...['aep-snapshots', `${packageSnapshotId}.json`]
        ),
        'utf8'
      )
    );
    expect(record).toMatchObject({
      outcome: 'succeeded',
      evidenceBundleIds: [bundles[0].id],
      contentDigests: digests,
      policyDigest: sha256(JSON.stringify(packaged.snapshot.policy)),
      transcriptSummary: `events.jsonl: kept. items.jsonl: kept. Package ${packageSnapshotId}.`,
      requiredFeatures: ['runtime.evidence.v1', 'worker.runtime-provenance.v1'],
    });
    await again.stop();
  });

  it('is in no good backup when the record says something else than the files or the package', async () => {
    // A-STO-30, A-STO-95
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    await host.disconnect();

    /** Asks for a backup until no other backup holds the Workspace. */
    const backUp = async (from: Core) => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const { status, body } = await from.call(
          'workspace.backup-capture',
          { workspaceId, backupId: newBackupId(), purpose: 'backup' },
          administrator.session
        );
        if (body?.code !== 'workspace_frozen' || Date.now() > deadline)
          return { status, says: body?.disposition ?? body?.code };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    const good = { status: 200, says: 'sealed' };
    expect(await backUp(core)).toEqual(good);
    await core.stop();

    /** Changes the stored record of the Turn while no Core runs. */
    const change = (column: string, to: (value: string) => string) => {
      const database = new Database(
        workspaceGenerationPath(join(core.dataRoot, 'workspaces', workspaceId), workspaceId, 1)
      );
      const { value } = database
        .prepare(`SELECT ${column} AS value FROM runtime_evidence WHERE policy_digest IS NOT NULL
          AND phase = 'transcript-collection' AND turn_id = ?`)
        .get(task.turnId) as { readonly value: string };
      const changed = to(value);
      expect(changed).not.toBe(value);
      database
        .prepare(
          `UPDATE runtime_evidence SET ${column} = ?
           WHERE phase = 'transcript-collection' AND turn_id = ?`
        )
        .run(changed, task.turnId);
      database.close();
      return () => change(column, () => value);
    };
    const lastDigit = (value: string) => value.slice(0, -1) + (value.endsWith('0') ? '1' : '0');
    for (const [column, to] of [
      ['download_manifest_json', (value) => value.replace('events.jsonl', 'evdnts.jsonl')],
      ['policy_digest', lastDigit],
      ['launch_id', lastDigit],
    ] as const satisfies readonly (readonly [string, (value: string) => string])[]) {
      const undo = change(column, to);
      const damaged = await startCore({
        dataRoot: core.dataRoot,
        mode: 'server',
        identified: true,
      });
      expect(await backUp(damaged), column).toEqual({ status: 409, says: 'recovery_required' });
      await damaged.stop();
      undo();
    }
    const repaired = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    expect(await backUp(repaired)).toEqual(good);
    await repaired.stop();
  }, 120_000);

  it('names the bytes that arrived when they are no text, and keeps them in quarantine', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const bytes = Buffer.from([0xff, 0x0a]);
    host.exported = (path) => (path.endsWith('events.jsonl') ? bytes : null);
    const task = await startTask(core, workspaceId, owner);
    const ended = await endOfTask(core, host, task, owner);
    expect(ended).toMatchObject({ status: 'failed', error: { code: 'worker_transcript_invalid' } });
    const { bundles, record } = await evidenceOf(core, task.turnId);
    expect(bundles).toMatchObject([
      { importStatus: 'quarantined', contentDigests: [sha256(bytes)] },
    ]);
    expect(readFileSync(kept(core, bundles[0].id, 'events.jsonl')).equals(bytes)).toBe(true);
    expect(record).toMatchObject({
      outcome: 'failed',
      errorCode: 'worker_transcript_invalid',
      contentDigests: [sha256(bytes)],
    });
    await host.disconnect();
    await core.stop();
  });

  it('records a collection that found nothing', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.exported = () => null;
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('failed');
    const { bundles, record } = await evidenceOf(core, task.turnId);
    expect(bundles).toEqual([]);
    expect(record).toMatchObject({
      outcome: 'failed',
      errorCode: 'worker_transcript_missing',
      policyDigest: expect.stringMatching(/^sha256:/),
      evidenceBundleIds: [],
      transcriptSummary: expect.stringContaining('events.jsonl: the Worker wrote none.'),
    });
    await host.disconnect();
    await core.stop();
  });

  it('does not keep a file that contains a credential of its Worker', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    let credential = '';
    host.worker = async (turn) => {
      credential = turn.capabilityToken;
      turn.say(`The variable is ${credential}.`);
      await completeTurn(turn);
    };
    const task = await startTask(core, workspaceId, owner);
    const ended = await endOfTask(core, host, task, owner);
    expect(credential).not.toBe('');
    expect(JSON.stringify(ended)).not.toContain(credential);
    const { bundles, record } = await evidenceOf(core, task.turnId);
    expect(record.transcriptSummary).toContain(
      'items.jsonl: arrived, not kept (contains_credential).'
    );
    expect(existsSync(kept(core, bundles[0].id, 'events.jsonl'))).toBe(true);
    expect(existsSync(kept(core, bundles[0].id, 'items.jsonl'))).toBe(false);
    await host.disconnect();
    await core.stop();
  });

  it('records what an ended Core had kept, and what it no longer knows', async () => {
    const { workspaceId, owner } = seed.team;
    /** Kills Core when the case says so, and reads the evidence of the Turn after the next start. */
    const afterCrash = async (crash: (host: OutsideHost, end: () => void) => void) => {
      const { core, host } = await openWorkers(seed);
      const reached = new Promise<void>((resolve) => crash(host, resolve));
      const task = await startTask(core, workspaceId, owner);
      await reached;
      await core.kill();
      await host.disconnect();
      const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      const evidence = await evidenceOf(again, task.turnId);
      await again.stop();
      return evidence;
    };

    const early = await afterCrash((host, end) => {
      host.worker = async (turn) => {
        await turn.start();
        end();
      };
    });
    expect(early.bundles).toEqual([]);
    expect(early.record).toMatchObject({
      outcome: 'unknown',
      errorCode: 'worker_outcome_unknown',
      evidenceBundleIds: [],
      policyDigest: expect.stringMatching(/^sha256:/),
      transcriptSummary: expect.stringContaining('events.jsonl: not known (core_restarted).'),
    });

    // The files are kept before Core asks for the changes of the Workspace.
    const late = await afterCrash((host, end) => {
      const report = host.collected;
      host.collected = (mode) => {
        if (mode === 'capture') end();
        return report(mode);
      };
    });
    expect(late.bundles).toHaveLength(1);
    expect(late.record).toMatchObject({
      outcome: 'unknown',
      evidenceBundleIds: [late.bundles[0].id],
      contentDigests: late.bundles[0].contentDigests,
      transcriptSummary: expect.stringContaining('events.jsonl: kept.'),
    });
  });
});
