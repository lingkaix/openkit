// openkit-test-platform: posix
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { nanohostTarget } from '../storage/workspace-target.js';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  CANCELLED,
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
import { workerPlaceStorageOperations } from './worker-work-place.js';

/*
 * A Turn and its Sandbox end separately, and each Worker that may have changed files ends with one
 * record of them. The anchors are in docs/core/runtime-model.md (Turn Closeout And Sandbox Release) and
 * A-FLT-50 in docs/core/fault-tolerance.md.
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
  const { workspaceId, owner } = seed.team;
  let begin = () => {};
  const mayWork = new Promise<void>((resolve) => {
    begin = resolve;
  });
  host.worker = async (turn) => {
    await mayWork;
    host.leave(turn, ARCHIVE);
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
  await stopWithoutProof(core, host, begin);
  await core.kill();
  await host.disconnect();
  return work;
}

async function stopWithoutProof(core: Core, host: OutsideHost, begin: () => void) {
  host.stops = false;
  begin();
  await expect
    .poll(async () => (await heldSandboxes(core))[0]?.state, PATIENCE)
    .toMatchObject({ lifecycleState: 'closing' });
  expect(storedFiles(core)).toEqual([{ candidate: ARCHIVE }]);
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

/** Takes the record of the stored files out of the Workspace, and gives the way to put it back. */
function loseReceipt(core: Core): () => void {
  const receipt = inWorkspace(core, (db) => {
    const row = db
      .prepare('SELECT * FROM workspace_snapshot_collections WHERE candidate IS NOT NULL')
      .get();
    db.prepare('DELETE FROM workspace_snapshot_collections WHERE candidate IS NOT NULL').run();
    return row as Record<string, unknown>;
  });
  const columns = Object.keys(receipt);
  return () =>
    inWorkspace(core, (db) =>
      db
        .prepare(
          `INSERT INTO workspace_snapshot_collections (${columns}) VALUES (${columns.map(() => '?')})`
        )
        .run(...Object.values(receipt))
    );
}

it.each([
  ['while Core was away', true],
  ['while Core waited for the end of the Sandbox', false],
])(
  'keeps the claim on a Sandbox when the proof of its files got lost %s',
  async (_when, restarts) => {
    const { core, host, begin } = await taskWithFiles();
    await stopWithoutProof(core, host, begin);
    let running = core;
    if (restarts) {
      await core.kill();
      await host.disconnect();
    }
    const putBack = loseReceipt(core);
    if (restarts) running = await restart(core);
    host.stops = true;
    if (restarts) await host.connect();
    await expect
      .poll(async () => (await heldSandboxes(running))[0]?.state.physicalEpochRelation, PATIENCE)
      .toBe('same');
    // The proof of the stop arrives now; a release would follow it within one retry of Core.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(await heldSandboxes(running)).toHaveLength(1);

    putBack();
    await released(running);
  },
  120_000
);

it('records that the files of a lost Worker were not collected, gives the Sandbox back, and collects them with the next Worker of the Thread', async () => {
  const { core, host, task, begin } = await taskWithFiles((turn) => turn.start());
  begin();
  const { workspaceId, owner } = seed.team;
  // The next Worker can only go on with a conversation that Core has on record.
  const { dataRoot } = core;
  const conversation = () =>
    getCoreStorageClient(dataRoot).read(
      nanohostTarget(dataRoot),
      workerPlaceStorageOperations.ops.readEarlierPlace,
      { workspaceId, threadId: task.threadId, caller: CORE_CALLER }
    );
  await expect.poll(conversation, PATIENCE).not.toBeNull();
  await core.kill();
  await shutdownAllCoreStorageClients();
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
  // Only the first Worker changed files, and the next one worked in its directory.
  const [lost, later] = host.turns.map(({ place, package: { extensions } }) => [
    place.spec.storage.storageRef,
    extensions.openkit.sessionWorkspace.layout.slots.find(
      ({ kind }: { kind: string }) => kind === 'worktree'
    ).path,
  ]);
  expect(later).toEqual(lost);
  expect(storedFiles(again)).toEqual([{ candidate: ARCHIVE }]);
  expect(fileRecords(again)).toContainEqual({
    action: 'files.capture.published',
    outcome: 'succeeded',
    turnId: next.turnId,
  });
}, 120_000);

it('ends a Turn whose Worker never got its start without a collection, although the Host was away', async () => {
  const { core, host } = await openWorkers(seed);
  const { workspaceId, owner } = seed.team;
  // The Harness opens the session and then asks for nothing more.
  host.collected = () => {
    host.harnessAsks = false;
    return undefined;
  };
  const task = await startTask(core, workspaceId, owner);
  await expect
    .poll(async () => (await readTask(core, task, owner)).status, PATIENCE)
    .toBe('running');
  await host.disconnect();
  const { threadId, turnId } = task;
  ok(await core.call('turn.interrupt', { workspaceId, threadId, turnId }, owner.session));
  const modes: string[] = [];
  host.collected = (mode) => {
    modes.push(mode);
    return undefined;
  };
  await host.connect();
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'interrupted',
    error: { code: 'turn_interrupted' },
  });
  await released(core);
  expect([host.turns, modes, fileRecords(core)]).toEqual([[], [], []]);

  host.harnessAsks = true;
  const next = await startTask(core, workspaceId, owner, threadId);
  expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
}, 120_000);

it('holds only the directory while the Host gives no answer, until another process of the Host takes its place', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  const { workspaceId, owner } = seed.team;
  host.reads = false;
  begin();
  await expect
    .poll(async () => (await heldSandboxes(core))[0]?.state.lifecycleState, PATIENCE)
    .toBe('open');
  await core.kill();
  const again = await restart(core);
  // The request to read the directory is still open, and nobody proved that its reader ended.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(await heldSandboxes(again)).toHaveLength(1);
  expect(fileRecords(again)).toEqual([]);

  await host.restart();
  await released(again);
  expect(fileRecords(again)).toEqual([
    { action: 'files.capture.unavailable', outcome: 'failed', turnId: task.turnId },
  ]);
  host.reads = true;
  host.worker = completeTurn;
  const next = await startTask(again, workspaceId, owner, task.threadId);
  expect((await endOfTask(again, host, next, owner)).status).toBe('completed');
  expect(storedFiles(again)).toEqual([{ candidate: ARCHIVE }]);
}, 120_000);

it('ends the Turn of a Worker whose Host started again, and brings its files with the next Worker of the Thread', async () => {
  const { core, host, task, begin } = await taskWithFiles((turn) => turn.start());
  const { workspaceId, owner } = seed.team;
  begin();
  await eventually('the changed file', async () => host.turns[0], host);
  await host.restart();
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'interrupted',
    error: { message: expect.stringContaining('The Host restarted while the Worker was running') },
  });
  await released(core);
  expect(fileRecords(core)).toEqual([
    { action: 'files.capture.unavailable', outcome: 'failed', turnId: task.turnId },
  ]);
  host.worker = completeTurn;
  const next = await startTask(core, workspaceId, owner, task.threadId);
  expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
  expect(storedFiles(core)).toEqual([{ candidate: ARCHIVE }]);
}, 120_000);

/** The Host reads the files and can never send what it found. */
const failsToSend = (host: OutsideHost) => {
  host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
};

it.each([
  [
    'an interrupted Turn',
    CANCELLED,
    { status: 'interrupted', code: 'turn_interrupted', reason: 'interrupted by request' },
  ],
  [
    'a Turn whose Worker failed',
    { status: 'failed', stopReason: 'model_error' },
    { status: 'failed', code: 'worker_turn_failed', reason: 'ended with status failed' },
  ],
])(
  'keeps the end of %s when the Host refuses its files, and names both reasons',
  async (_which, end, expected) => {
    const { core, host, task, begin } = await taskWithFiles(async (turn) => {
      await turn.start();
      expect((await turn.finish(end)).status).toBe(200);
    });
    host.collected = (mode) =>
      mode === 'capture'
        ? { outcome: 'recovery_required', cause: 'snapshot_unavailable' }
        : undefined;
    begin();
    expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({
      status: expected.status,
      error: {
        code: expected.code,
        message: expect.stringMatching(new RegExp(`${expected.reason}.*snapshot_unavailable`)),
      },
    });
    await released(core);
    expect(fileRecords(core)).toEqual([
      { action: 'files.capture.unavailable', outcome: 'failed', turnId: task.turnId },
    ]);
  }
);

it('gives the capacity of a Sandbox to a waiting Turn of another Thread when its files cannot be collected, and brings them with the next Worker of the first Thread', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  const { workspaceId, owner } = seed.team;
  failsToSend(host);
  begin();
  // The person reads that the changes are not there yet, and what brings them.
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'failed',
    error: {
      code: 'workspace_collection_failed',
      message: expect.stringMatching(/not in the Workspace yet.*next Task of the Thread/),
    },
  });
  expect(await heldSandboxes(core)).toHaveLength(1);

  // The Host still fails, so only the waiting Turn can end the repeats this early.
  let sandboxesAtWork = 0;
  host.worker = async (turn) => {
    sandboxesAtWork = (await heldSandboxes(core)).length;
    await completeTurn(turn);
  };
  const other = await startTask(core, workspaceId, owner);
  await workerTurn(host, other);
  await expect.poll(() => sandboxesAtWork, PATIENCE).toBe(1);
  expect(fileRecords(core)).toEqual([
    { action: 'files.capture.unavailable', outcome: 'failed', turnId: task.turnId },
  ]);
  host.collected = () => undefined;
  await endOfTask(core, host, other, owner);
  await released(core);
  expect(storedFiles(core)).toEqual([]);

  await core.kill();
  await host.disconnect();
  const again = await restart(core);
  await host.connect();
  host.worker = completeTurn;
  const next = await startTask(again, workspaceId, owner, task.threadId);
  expect((await endOfTask(again, host, next, owner)).status).toBe('completed');
  expect(storedFiles(again)).toEqual([{ candidate: ARCHIVE }]);
}, 120_000);

it('starts the next Task of the same Thread when the files of the one before cannot be collected, and brings them with its Worker', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  const { workspaceId, owner } = seed.team;
  failsToSend(host);
  begin();
  await endOfTask(core, host, task, owner);
  expect(await heldSandboxes(core)).toHaveLength(1);

  host.worker = async (turn) => {
    host.collected = () => undefined;
    await completeTurn(turn);
  };
  const next = await startTask(core, workspaceId, owner, task.threadId);
  expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
  await released(core);
  expect(storedFiles(core)).toEqual([{ candidate: ARCHIVE }]);
}, 120_000);

it('asks the Host for the files only once more when Core starts again after the time for them', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  failsToSend(host);
  begin();
  await endOfTask(core, host, task, seed.team.owner);
  await core.kill();
  await host.disconnect();
  // The Worker ended six minutes earlier than it did, and Core repeats a collection for five.
  const places = new Database(nanohostTarget(core.dataRoot).dbPath);
  const { changes } = places
    .prepare(`UPDATE worker_control_records SET accepted_at = ? WHERE operation = 'final_status'`)
    .run(new Date(Date.now() - 360_000).toISOString());
  places.close();
  expect(changes).toBe(1);
  const again = await restart(core);
  expect(fileRecords(again)).toEqual([]);
  let requests = 0;
  host.collected = (mode) => {
    if (mode !== 'capture') return undefined;
    requests += 1;
    return { outcome: 'effect_failed' };
  };
  await host.connect();
  await released(again);
  expect(requests).toBe(1);
  expect(fileRecords(again)).toEqual([
    { action: 'files.capture.unavailable', outcome: 'failed', turnId: task.turnId },
  ]);
}, 120_000);
