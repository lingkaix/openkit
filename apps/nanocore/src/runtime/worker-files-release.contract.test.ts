// openkit-test-platform: posix
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { nanohostTarget } from '../storage/workspace-target.js';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerScript,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';

/*
 * A Sandbox ends only after the files of its Worker are in the Workspace. The anchors are in
 * docs/core/runtime-model.md (collection and release) and docs/core/fault-tolerance.md.
 */

const ARCHIVE = Buffer.from(
  'OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:what the person asked for\n'
);
const PATIENCE = { timeout: 45_000, interval: 100 };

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

const restart = (core: Core) =>
  startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });

/** Works on the stored records of the Workspace of the team, as its Core does. */
function inWorkspace<T>(core: Core, use: (db: Database.Database) => T): T {
  const { workspaceId } = seed.team;
  const db = new Database(
    workspaceGenerationPath(join(core.dataRoot, 'workspaces', workspaceId), workspaceId, 1)
  );
  try {
    db.pragma('busy_timeout = 5000');
    return use(db);
  } finally {
    db.close();
  }
}

/** The files of Workers that the Workspace has, and nothing else that Core knows about them. */
const storedFiles = (core: Core) =>
  inWorkspace(core, (db) =>
    db
      .prepare('SELECT candidate FROM workspace_snapshot_collections WHERE candidate IS NOT NULL')
      .all()
  ) as { readonly candidate: Buffer }[];

/** What the Audit records of the Workspace say about the files of its Workers. */
const fileRecords = (core: Core) =>
  inWorkspace(core, (db) =>
    db
      .prepare(
        `SELECT action, outcome, turn_id AS turnId FROM audit_events
         WHERE action LIKE 'files.capture.%' ORDER BY rowid`
      )
      .all()
  );

/** Makes the Workspace refuse the files of a Worker, as a full disk does. */
const refuseFiles = (core: Core) =>
  inWorkspace(core, (db) =>
    db.exec(
      `CREATE TRIGGER refuse_files BEFORE INSERT ON workspace_snapshot_collections
       BEGIN SELECT RAISE(ABORT, 'no space'); END`
    )
  );
const takeFiles = (core: Core) => inWorkspace(core, (db) => db.exec('DROP TRIGGER refuse_files'));

async function heldSandboxes(core: Core) {
  const { items } = ok(
    await core.call('administration.cleanup-read', {}, seed.team.administrator.session)
  );
  // biome-ignore lint/suspicious/noExplicitAny: The operation checked its own answer.
  return items.filter((item: any) => item.source === 'sandbox-runtime') as any[];
}

const released = (core: Core) =>
  expect.poll(async () => (await heldSandboxes(core)).length, PATIENCE).toBe(0);

/** Starts one Task whose Worker changed one file. */
async function taskWithFiles(
  work: WorkerScript = completeTurn
): Promise<{ core: Core; host: OutsideHost; task: WorkerTask; begin: () => void }> {
  const { core, host } = await openWorkers(seed);
  host.collected = (mode) => (mode === 'capture' ? ARCHIVE : undefined);
  const { workspaceId, owner } = seed.team;
  let begin = () => {};
  const mayWork = new Promise<void>((resolve) => {
    begin = resolve;
  });
  host.worker = async (turn) => {
    await mayWork;
    await work(turn);
  };
  const task = await startTask(core, workspaceId, owner);
  await workerTurn(host, task);
  return { core, host, task, begin };
}

/** The Worker is done and its files are stored, and the Host does not prove that the Sandbox is gone. */
async function filesWithoutStop() {
  const work = await taskWithFiles();
  const { core, host, begin } = work;
  host.stops = false;
  begin();
  await expect
    .poll(async () => (await heldSandboxes(core))[0]?.state, PATIENCE)
    .toMatchObject({ lifecycleState: 'closing' });
  expect(storedFiles(core)).toEqual([{ candidate: ARCHIVE }]);
  await core.kill();
  await host.disconnect();
  return work;
}

it('stores the files that the Host already sent after the first write failed and Core restarted, without the Host', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  refuseFiles(core);
  begin();
  const ended = await endOfTask(core, host, task, seed.team.owner);
  expect(ended).toMatchObject({
    status: 'failed',
    error: { code: 'workspace_publication_failed' },
  });
  // The Sandbox still has the files, so it stays.
  expect(await heldSandboxes(core)).toHaveLength(1);
  await core.kill();
  await host.disconnect();
  takeFiles(core);

  // No Host is there, and Core still has what the Host sent.
  const again = await restart(core);
  await expect.poll(() => storedFiles(again), PATIENCE).toEqual([{ candidate: ARCHIVE }]);
  expect(await heldSandboxes(again)).toHaveLength(1);
  host.collected = () => {
    throw new Error('Core asked for the same files again.');
  };
  await host.connect();
  await released(again);
  expect(storedFiles(again)).toHaveLength(1);
  expect(host.failure).toBeUndefined();
});

it('keeps the Sandbox of a stopped Worker until its files are stored, although the Worker reported no end', async () => {
  const { core, host, task, begin } = await taskWithFiles((turn) => turn.start());
  refuseFiles(core);
  begin();
  const { owner } = seed.team;
  const { workspaceId, threadId, turnId } = task;
  ok(await core.call('turn.interrupt', { workspaceId, threadId, turnId }, owner.session));
  expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'interrupted' });
  await core.kill();
  await host.disconnect();
  takeFiles(core);

  const again = await restart(core);
  await expect.poll(() => storedFiles(again), PATIENCE).toEqual([{ candidate: ARCHIVE }]);
  await host.connect();
  await released(again);
}, 120_000);

it('records at the stored deadline that a ready Host did not prove the end of a Sandbox, and takes the proof later', async () => {
  const { core, host } = await filesWithoutStop();
  // The time that the Host has for its proof passes while Core is away.
  const places = new Database(nanohostTarget(core.dataRoot).dbPath);
  places
    .prepare('UPDATE sandbox_runtime_records SET stop_deadline_at = ?')
    .run(new Date(Date.now() - 1_000).toISOString());
  places.close();
  let again = await restart(core);
  await host.connect();
  const isLost = async () =>
    expect
      .poll(
        async () => (await heldSandboxes(again)).map(({ state }) => state.lifecycleState),
        PATIENCE
      )
      .toEqual(['lost']);
  await isLost();
  await again.kill();
  await host.disconnect();
  again = await restart(core);
  await host.connect();
  await isLost();

  host.stops = true;
  await released(again);
}, 120_000);

it('keeps the claim on a Sandbox while the proof of its files is missing from the Workspace', async () => {
  const { core, host } = await filesWithoutStop();
  const receipt = inWorkspace(core, (db) => {
    const row = db
      .prepare('SELECT * FROM workspace_snapshot_collections WHERE candidate IS NOT NULL')
      .get();
    db.prepare('DELETE FROM workspace_snapshot_collections WHERE candidate IS NOT NULL').run();
    return row as Record<string, unknown>;
  });
  const again = await restart(core);
  host.stops = true;
  await host.connect();
  await expect
    .poll(async () => (await heldSandboxes(again))[0]?.state.physicalEpochRelation, PATIENCE)
    .toBe('same');
  // The proof of the stop arrives now; a release would follow it within one retry of Core.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(await heldSandboxes(again)).toHaveLength(1);

  inWorkspace(core, (db) =>
    db
      .prepare(
        `INSERT INTO workspace_snapshot_collections (${Object.keys(receipt)}) VALUES (${Object.keys(receipt).map(() => '?')})`
      )
      .run(...Object.values(receipt))
  );
  await released(again);
}, 120_000);

it('records that the files of a lost Worker were not collected, gives the Sandbox back, and collects them with the next Worker of the Thread', async () => {
  const { core, host, task, begin } = await taskWithFiles((turn) => turn.start());
  begin();
  const { workspaceId, owner } = seed.team;
  await eventually('the first report of the Worker', async () => host.turns[0], host);
  await core.kill();
  await host.disconnect();
  const again = await restart(core);
  await expect
    .poll(async () => (await readTask(again, task, owner)).status, PATIENCE)
    .toBe('interrupted');
  // Nobody proved that the Sandbox ended, so nothing is given up.
  expect(await heldSandboxes(again)).toHaveLength(1);
  expect(fileRecords(again)).toEqual([]);

  host.worker = completeTurn;
  await host.connect();
  await released(again);
  expect(fileRecords(again)).toEqual([
    { action: 'files.capture.unavailable', outcome: 'failed', turnId: task.turnId },
  ]);
  // The record changes nothing about the Turn, and stores no files.
  expect(await readTask(again, task, owner)).toMatchObject({ status: 'interrupted' });
  expect(storedFiles(again)).toEqual([]);

  const next = await startTask(again, workspaceId, owner, task.threadId);
  expect((await endOfTask(again, host, next, owner)).status).toBe('completed');
  expect(storedFiles(again)).toEqual([{ candidate: ARCHIVE }]);
  expect(fileRecords(again)).toContainEqual({
    action: 'files.capture.published',
    outcome: 'succeeded',
    turnId: next.turnId,
  });
}, 120_000);
