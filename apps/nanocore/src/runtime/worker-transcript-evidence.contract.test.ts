// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
    const bundles = (await read('evidence.bundle-list', 'evidenceBundles')).filter(
      (bundle: { readonly sourceKind: string }) => bundle.sourceKind === 'worker-transcript'
    );
    const records = (await read('evidence.runtime-list', 'runtimeEvidence')).filter(
      (record: { readonly phase: string }) => record.phase === 'transcript-collection'
    );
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

  /** Kills Core when the case says so, and starts it again without its Host. */
  async function afterCrash(crash: (host: OutsideHost, end: () => void) => void) {
    const { core, host } = await openWorkers(seed);
    const reached = new Promise<void>((resolve) => crash(host, resolve));
    const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
    await reached;
    await core.kill();
    await host.disconnect();
    const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    return { core: again, host, task };
  }

  it('says that nothing is known of the files when Core was lost before the Worker reported its end', async () => {
    const { core, task } = await afterCrash((host, end) => {
      host.worker = async (turn) => {
        await turn.start();
        end();
      };
    });
    const { bundles, record } = await evidenceOf(core, task.turnId);
    expect(bundles).toEqual([]);
    expect(record).toMatchObject({
      outcome: 'unknown',
      errorCode: 'worker_outcome_unknown',
      evidenceBundleIds: [],
      policyDigest: expect.stringMatching(/^sha256:/),
      transcriptSummary: expect.stringContaining('events.jsonl: not known (core_restarted).'),
    });
    await core.stop();
  });

  it('keeps what an ended Core had stored of a Worker that reported its end', async () => {
    // A-STO-92, A-FLT-57. The files are stored before Core asks for the changes of the Workspace.
    const preCrashFiles = new Map<string, Buffer>();
    const { core, host, task } = await afterCrash((host, end) => {
      const deliver = host.exported;
      host.exported = async (path, turn) => {
        const bytes = await deliver(path, turn);
        if (bytes) preCrashFiles.set(path.split('/').at(-1) as string, bytes);
        return bytes;
      };
      const report = host.collected;
      host.collected = (mode) => {
        if (mode === 'capture') end();
        return report(mode);
      };
    });
    const expectedDigests = ['events.jsonl', 'items.jsonl'].map((name) => {
      const bytes = preCrashFiles.get(name);
      expect(bytes, `Expected pre-crash export of ${name}`).toBeDefined();
      return sha256(bytes!);
    });
    // Ensure the Host cannot re-export transcripts after reconnect so only what the ended Core already stored satisfies the record.
    host.exported = () => null;
    await host.connect();
    expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('completed');
    const { bundles, record } = await evidenceOf(core, task.turnId);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].contentDigests).toEqual(expectedDigests);
    expect(record).toMatchObject({
      outcome: 'succeeded',
      evidenceBundleIds: [bundles[0].id],
      contentDigests: expectedDigests,
      transcriptSummary: expect.stringContaining('events.jsonl: kept. items.jsonl: kept.'),
    });
    await host.disconnect();
    await core.stop();
  });

  it('completes the Turn when the directory of its evidence is a file, and says the files arrived and were not kept', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = async (turn) => {
      await turn.start();
      turn.say('The files arrive, and the place will not hold them.');
      const packageSnapshotId = String(turn.lineage.packageSnapshotId);
      const bundleId = `evb_${sha256Hex(`worker-transcript:${packageSnapshotId}`).slice(0, 24)}`;
      const directory = join(
        core.dataRoot,
        'workspaces',
        workspaceId,
        'evidence',
        'backend',
        bundleId
      );
      mkdirSync(join(directory, '..'), { recursive: true });
      writeFileSync(directory, 'not-a-directory');
      accepted(await turn.finish());
    };
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    const { bundles, record } = await evidenceOf(core, task.turnId);
    expect(bundles).toEqual([]);
    expect(record.transcriptSummary).toContain('events.jsonl: arrived, not kept');
    expect(record.transcriptSummary).toContain('items.jsonl: arrived, not kept');
    await host.disconnect();
    await core.stop();
  });
});
