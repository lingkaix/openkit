// openkit-test-platform: posix
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  mutateNanoHostDesiredObjectsOffMain,
  readNanoHostDesiredObjectOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import { createNanoHostObjectExchange } from '../hosts/nanohost-object-exchange.js';
import {
  listOpenExecutionSandboxesOffMain,
  mutateExecutionSandboxLifecycleOffMain,
  type OpenExecutionSandboxSummary,
  recordSandboxReleaseHandoffOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import { readWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { type Core, disposeCores, ok } from '../test-support/core-process.js';
import {
  declareShutdownRejection,
  finishDeclaredShutdown,
} from '../test-support/declared-shutdown.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  applyOneWorkerPerSandbox,
  completeTurn,
  endOfTask,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import * as files from '../test-support/worker-files.js';
import { crash, PATIENCE, restart, type WorkWithFiles } from '../test-support/worker-files.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from './core-write-entry.js';
import { coreDbPath, serverStoragePath, workspaceGenerationPath } from './fs-layout.js';

/*
 * Core gives the place of a Sandbox back only with two proofs: a record of the files of each Worker in
 * it, and the end of the Sandbox itself. The anchors are in docs/core/runtime-model.md (Turn Closeout
 * And Sandbox Release) and A-FLT-50 in docs/core/fault-tolerance.md.
 *
 * Each case damages the records of a real deployment, or uses the operations of their owner while Core
 * is away. A trigger is dropped before the next start, which would refuse the changed schema.
 */

let provider: ModelProvider;
let seed: WorkerSeed;

/** Closes the loss-window storage step on a crashed root before restarting Core to recover it. */
async function closeAfterCrash(dataRoot: string): Promise<void> {
  declareShutdownRejection(dataRoot);
  await finishDeclaredShutdown(dataRoot, [() => shutdownCoreStorageClient(dataRoot)]);
}

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});
afterEach(() => shutdownAllCoreStorageClients());
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const heldSandboxes = (core: Core) => files.heldSandboxes(core, seed);
const released = (core: Core) => files.released(core, seed);
const timesTaken = (core: Core) => files.timesTaken(core, seed);

/** Works on one database of this deployment. */
function inDatabase<T>(path: string, use: (db: Database.Database) => T): T {
  const db = new Database(path);
  try {
    db.pragma('busy_timeout = 5000');
    return use(db);
  } finally {
    db.close();
  }
}
const inWorkspace = <T>({ dataRoot }: Core, use: (db: Database.Database) => T): T => {
  const { workspaceId } = seed.team;
  const root = join(dataRoot, 'workspaces', workspaceId);
  return inDatabase(workspaceGenerationPath(root, workspaceId, 1), use);
};
const inPlaces = <T>({ dataRoot }: Core, use: (db: Database.Database) => T): T =>
  inDatabase(serverStoragePath(dataRoot, 'nanohost'), use);

/** What Core has on record about the stop of one Sandbox. */
const stopRecord = (core: Core, sandboxRuntimeId: string) =>
  inPlaces(
    core,
    (db) =>
      db
        .prepare(
          `SELECT lifecycle_state AS lifecycleState,
                  stop_request_id AS stopRequestId,
                  stop_deadline_at AS stopDeadlineAt
           FROM sandbox_runtime_records
           WHERE sandbox_runtime_id = ?`
        )
        .get(sandboxRuntimeId) as {
        readonly lifecycleState: string;
        readonly stopRequestId: string | null;
        readonly stopDeadlineAt: string | null;
      }
  );

/** Takes the Workspace file-capture record out, and gives the way to put it back. */
function loseRecord(core: Core): () => void {
  const record = inWorkspace(core, (db) => {
    const stored = 'FROM workspace_snapshot_collections WHERE candidate IS NOT NULL';
    const row = db.prepare(`SELECT * ${stored}`).get();
    db.prepare(`DELETE ${stored}`).run();
    return row as Record<string, unknown>;
  });
  const columns = Object.keys(record);
  const values = columns.map(() => '?');
  return () =>
    inWorkspace(core, (db) =>
      db
        .prepare(`INSERT INTO workspace_snapshot_collections (${columns}) VALUES (${values})`)
        .run(...Object.values(record))
    );
}

describe('the record of the files', () => {
  /** Makes the Workspace refuse the files of a Worker, as a full disk does. */
  const refuseFiles = (core: Core) =>
    inWorkspace(core, (db) =>
      db.exec(
        `CREATE TRIGGER refuse_files BEFORE INSERT ON workspace_snapshot_collections
         BEGIN SELECT RAISE(ABORT, 'no space'); END`
      )
    );
  const takeFiles = (core: Core) => inWorkspace(core, (db) => db.exec('DROP TRIGGER refuse_files'));

  it('is made from what the Host already sent after the first write failed and Core restarted, without the Host', async () => {
    const work = await files.taskWithFiles(seed);
    const { core, host, task, begin } = work;
    refuseFiles(core);
    begin();
    expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_publication_failed' },
    });
    // The Sandbox still has the files, so it stays.
    expect(await heldSandboxes(core)).toHaveLength(1);
    await crash(work);
    takeFiles(core);

    // No Host is there, and Core still has what the Host sent.
    const again = await restart(core);
    await expect.poll(() => timesTaken(again), PATIENCE).toBe(1);
    expect(await heldSandboxes(again)).toHaveLength(1);
    host.collected = () => {
      throw new Error('Core asked for the same files again.');
    };
    await host.connect();
    await released(again);
    expect(await timesTaken(again)).toBe(1);
    expect(host.failure).toBeUndefined();
  });

  it('keeps the Sandbox of a stopped Worker until it is stored, although the Worker reported no end', async () => {
    const work = await files.taskWithFiles(seed, (turn) => turn.start());
    const { core, host, task, begin } = work;
    refuseFiles(core);
    begin();
    const { owner } = seed.team;
    ok(await core.call('turn.interrupt', { ...task }, owner.session));
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'interrupted' });
    expect(await heldSandboxes(core)).toHaveLength(1);
    await crash(work);
    takeFiles(core);

    const again = await restart(core);
    await expect.poll(() => timesTaken(again), PATIENCE).toBe(1);
    await host.connect();
    await released(again);
  }, 120_000);

  it.each([
    ['while Core was away', true],
    ['while Core waited for the end of the Sandbox', false],
  ])(
    'keeps the claim on the Sandbox when it got lost %s',
    async (_when, restarts) => {
      const work = await files.filesWithoutStop(seed);
      const { core, host } = work;
      let running = core;
      if (restarts) await crash(work);
      const putBack = loseRecord(core);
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
});

/** The one Sandbox that still holds a place in a deployment whose Core is away. */
async function heldBy({ core }: WorkWithFiles): Promise<OpenExecutionSandboxSummary> {
  const held = await listOpenExecutionSandboxesOffMain(core.dataRoot);
  expect(held).toHaveLength(1);
  return held[0]!;
}

/** Reports a running Sandbox to a Core that is away, as its Host does. Without a new sequence it is the same report. */
async function reporting({ dataRoot }: Core, sandbox: OpenExecutionSandboxSummary) {
  const { sandboxRuntimeId, runtimeTargetId: targetId } = sandbox;
  const known = (await readNanoHostRuntimeTargetOffMain(dataRoot, targetId))!;
  const { identityId, deploymentId, connectionGeneration } = known;
  const physicalEpoch = known.physicalEpoch!;
  const receiptStoreId = known.receiptStoreId!;
  const running = {
    id: sandboxRuntimeId,
    kind: 'sandbox' as const,
    phase: 'running' as const,
    attempt: 1,
    facts: {},
  };
  const report = async ({
    seq = 1_000_000,
    appliedRevision = 0,
    isThere = true,
    repeatedStopIds = [] as readonly string[],
  } = {}) => {
    const answer = await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
      mutation: {
        ...{ kind: 'apply-sync', targetId },
        inventory: {
          schemaVersion: 1,
          session: { physicalEpoch, connectionGeneration, receiptStoreId },
          ...{ appliedRevision, seq },
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: isThere ? [running] : [],
        },
        observer: { identityId, deploymentId, receiptStoreId },
        ...{ hostRepeatsStops: true, repeatedStopIds: [...repeatedStopIds] },
      },
      pinnedReady: {
        ...{ deploymentId, identityId, targetId, physicalEpoch, connectionGeneration },
        ...{ receiptStoreId, connectionId: `gen:${connectionGeneration}` },
      },
    });
    if (answer.kind !== 'apply-sync') throw new Error(`Core answered with ${answer.kind}.`);
    return answer;
  };
  return { physicalEpoch, receiptStoreId, report };
}

/** A Sandbox whose Worker works, and a Core that ended without a word. */
async function openSandbox(): Promise<WorkWithFiles> {
  const work = await files.taskWithFiles(seed, (turn) => turn.start());
  work.begin();
  await expect
    .poll(async () => (await heldSandboxes(work.core))[0]?.state.lifecycleState, PATIENCE)
    .toBe('open');
  await crash(work);
  return work;
}

/** The orders for one Sandbox in an answer of Core. */
const wantsOf = (
  { objects }: { readonly objects: readonly { readonly id: string; readonly want: string }[] },
  sandboxRuntimeId: string
) => objects.filter(({ id }) => id === sandboxRuntimeId).map(({ want }) => want);

/** What Core has on record as sent about one Sandbox. */
async function sentRecord(core: Core, sandbox: OpenExecutionSandboxSummary) {
  const { runtimeTargetId, sandboxRuntimeId } = sandbox;
  const stored = await readNanoHostDesiredObjectOffMain(
    core.dataRoot,
    runtimeTargetId,
    sandboxRuntimeId
  );
  const { runSentRevision = null, absentSentRevision = null } = stored!.settlementMeta as {
    readonly runSentRevision?: number | null;
    readonly absentSentRevision?: number | null;
  };
  return { runSentRevision, absentSentRevision };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

const beginStop = (
  { dataRoot }: Core,
  { sandboxRuntimeId, desiredDeleteRequestId }: OpenExecutionSandboxSummary,
  deadline: number
) =>
  mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    ...{ kind: 'begin-stop', sandboxRuntimeId, stopRequestId: desiredDeleteRequestId! },
    stopDeadlineAt: new Date(deadline).toISOString(),
  });

/** Core loses the Host, and with it the Sandbox, while the time for its end still runs. */
const loseHost = ({ dataRoot }: Core, { sandboxRuntimeId }: OpenExecutionSandboxSummary) =>
  mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    ...{ kind: 'mark-lost', sandboxRuntimeId, reason: 'host-loss' },
  });

/** Core decides to stop a Sandbox, and loses it when that takes too long. */
async function stopWithoutHost(
  core: Core,
  sandbox: OpenExecutionSandboxSummary,
  state: 'closing' | 'lost',
  whileItStops: () => Promise<unknown> = async () => {}
): Promise<void> {
  const { dataRoot } = core;
  const { sandboxRuntimeId } = sandbox;
  const isLost = state === 'lost';
  await beginStop(core, sandbox, Date.now() + (isLost ? 200 : 60_000));
  await whileItStops();
  if (!isLost) return;
  await pause(400);
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    ...{ kind: 'mark-lost', sandboxRuntimeId, reason: 'stop-expired' },
  });
}

/** A Sandbox that its Host was told to run, and never reported. Core ended without a word. */
async function neverReported() {
  const { core, host } = await openWorkers(seed);
  let named = false;
  // The Host gets the order to run the Sandbox, and says nothing after it.
  host.mayOpenSandbox = () => {
    named = true;
    host.reports = false;
    return false;
  };
  await startTask(core, seed.team.workspaceId, seed.team.owner);
  await expect.poll(() => named, PATIENCE).toBe(true);
  await crash({ core, host });
  const [sandbox] = await listOpenExecutionSandboxesOffMain(core.dataRoot);
  return { core, sandbox: sandbox! };
}

/** Two Sandboxes of one Host whose Workers work, and a Core that ended without a word. */
async function twoSandboxes() {
  const { core, host } = await openBeforeTheHost(seed);
  await applyOneWorkerPerSandbox(core, seed.team.administrator);
  host.capacity = 2;
  host.worker = async (turn) => void (await turn.start());
  await host.connect();
  for (let count = 0; count < 2; count += 1)
    await workerTurn(host, await startTask(core, seed.team.workspaceId, seed.team.owner));
  await expect
    .poll(
      async () => (await heldSandboxes(core)).map(({ state }) => state.lifecycleState),
      PATIENCE
    )
    .toEqual(['open', 'open']);
  await crash({ core, host });
  const [sandbox, sibling] = await listOpenExecutionSandboxesOffMain(core.dataRoot);
  return { core, sandbox: sandbox!, sibling: sibling! };
}

/** The place and the storage of a Sandbox are still taken. */
async function expectHeld({ dataRoot }: Core, sandbox: OpenExecutionSandboxSummary) {
  const { sandboxRuntimeId, storageRef } = sandbox;
  expect(await listOpenExecutionSandboxesOffMain(dataRoot)).toMatchObject([{ sandboxRuntimeId }]);
  expect(await readWorkerStorageBindingOffMain(dataRoot, storageRef!)).toMatchObject({
    state: 'attached',
  });
}

/**
 * The exchange of Core with its Host over the stored records. No Core runs, so nothing else moves the
 * Sandbox. Each report also has the sibling, which runs. The Host takes the same order to end a Sandbox
 * again, unless the case says otherwise.
 */
async function exchanging(
  core: Core,
  sandbox: OpenExecutionSandboxSummary,
  {
    sibling,
    takesRepeatedStops = true,
  }: { sibling?: OpenExecutionSandboxSummary; takesRepeatedStops?: boolean } = {}
) {
  const { dataRoot } = core;
  const { runtimeTargetId: targetId, sandboxRuntimeId } = sandbox;
  const known = (await readNanoHostRuntimeTargetOffMain(dataRoot, targetId))!;
  const { identityId, deploymentId, connectionGeneration } = known;
  const [physicalEpoch, receiptStoreId] = [known.physicalEpoch!, known.receiptStoreId!];
  const session = { physicalEpoch, connectionGeneration, receiptStoreId };
  const readiness = () => ({
    ...{ targetId, identityId, deploymentId, ...session },
    deleteRepeatSupported: takesRepeatedStops,
    connectionId: `gen:${connectionGeneration}`,
  });
  const exchange = createNanoHostObjectExchange({
    now: () => new Date().toISOString(),
    requireExchangeReadiness: readiness,
    readCurrentReadiness: readiness,
    readFallbackTargetId: () => targetId,
    readNativeStorage: () => undefined,
    readCoreDb: () => ({ dataRoot }),
    onReport: () => {},
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {
      throw new Error('There is no image here.');
    },
    // As composition/hosts.ts does it.
    recordStop: async ({ order, signal, ...stop }) => {
      await mutateExecutionSandboxLifecycleOffMain(
        dataRoot,
        order === 'elapsed'
          ? {
              ...{ kind: 'mark-lost', reason: 'stop-expired' },
              sandboxRuntimeId: stop.sandboxRuntimeId,
            }
          : { kind: order === 'first' ? 'resume-stop' : 'repeat-stop', ...stop },
        signal
      );
    },
  });
  const base = { id: sandboxRuntimeId, kind: 'sandbox' };
  const statuses = {
    running: { ...base, phase: 'running', attempt: 1, facts: {} },
    absent: {
      ...{ ...base, phase: 'absent' },
      proof: {
        ...{ kind: 'exact_stop', incarnationId: sandboxRuntimeId, writerObservation: {} },
        sandboxId: sandboxRuntimeId,
        ...{ originPhysicalEpoch: physicalEpoch, observingPhysicalEpoch: physicalEpoch },
      },
    },
  };
  const connection = {};
  let seq = 2_000_000;
  return {
    /** Sends one new report. The Host has the answer `appliedRevision`, and leaves the Sandbox out without a phase. */
    report: (appliedRevision: number, phase?: keyof typeof statuses) => {
      seq += 1;
      const objects = [
        ...(phase ? [statuses[phase]] : []),
        ...(sibling ? [{ ...statuses.running, id: sibling.sandboxRuntimeId }] : []),
      ];
      const health = { status: 'healthy', ownerReviewLagMs: 0 };
      const inventory = { schemaVersion: 1, session, seq, appliedRevision, health, objects };
      return exchange.exchange(connection, Buffer.from(JSON.stringify(inventory)));
    },
    /** Storage is so slow that it writes the answer with the order only after `time`. */
    delayOrder: (time: number) => {
      const client = getCoreStorageClient(dataRoot);
      const write = client.write.bind(client);
      vi.spyOn(client, 'write').mockImplementation((async (...args: Parameters<typeof write>) => {
        const isStopping = stopRecord(core, sandboxRuntimeId).lifecycleState === 'closing';
        if (args[1].op === 'hosts.desired-objects.mutate' && isStopping)
          await pause(time - Date.now());
        return write(...args);
      }) as typeof client.write);
    },
    /**
     * Storage takes everything but the record that this Sandbox is lost, and fails once at the answer
     * with a repeated order for `failsAt`. Gives the way to end that.
     */
    keepsNoLoss: (failsAt?: string) => {
      const client = getCoreStorageClient(dataRoot);
      const write = client.write.bind(client);
      let hasFailed = false;
      const spy = vi.spyOn(client, 'write').mockImplementation((async (
        ...args: Parameters<typeof write>
      ) => {
        const input = JSON.stringify(args[2]);
        if (input.includes('"mark-lost"') && input.includes(sandboxRuntimeId))
          throw new Error('Storage gave no answer.');
        if (failsAt && !hasFailed && input.includes(`"repeatedStopIds":["${failsAt}"]`)) {
          hasFailed = true;
          throw new Error('Storage did not take this answer.');
        }
        return write(...args);
      }) as typeof client.write);
      return () => spy.mockRestore();
    },
  };
}

type Stop = Extract<
  Parameters<typeof mutateExecutionSandboxLifecycleOffMain>[1],
  { readonly kind: 'complete-stop' }
>;

const complete = (core: Core, stop: Omit<Stop, 'kind'>) =>
  mutateExecutionSandboxLifecycleOffMain(core.dataRoot, { kind: 'complete-stop', ...stop });

/** Another process of the Host takes the place of the one that ran the Sandbox, while Core is away. */
async function replaceHost({ dataRoot }: Core, { runtimeTargetId }: OpenExecutionSandboxSummary) {
  const { deploymentId, identityId, receiptStoreId, ...before } =
    (await readNanoHostRuntimeTargetOffMain(dataRoot, runtimeTargetId))!;
  const at = (seconds: number) => new Date(Date.now() + seconds * 1_000).toISOString();
  const target = { targetId: runtimeTargetId };
  const configured = { ...target, identityId, deploymentId };
  const change = (input: Parameters<typeof mutateNanoHostRuntimeTargetOffMain>[1]) =>
    mutateNanoHostRuntimeTargetOffMain(dataRoot, input);
  const closed = { closedGeneration: before.connectionGeneration, authoritativeGeneration: null };
  await change({ kind: 'close', ...target, ...closed, observedAt: at(1) });
  await change({
    ...{ kind: 'lease-expired', ...target, observedAt: at(2) },
    expectedPhysicalEpoch: before.physicalEpoch!,
  });
  const next = await change({ kind: 'allocate', ...configured, observedAt: at(3) });
  const physicalEpoch = 'hepoch_00000000-0000-7000-8000-000000000001';
  await change({
    ...{ kind: 'ready', ...configured, connectionGeneration: next!.connectionGeneration },
    ...{ predecessorFenced: true, ready: true, freshEmpty: true, physicalEpoch },
    ...{ receiptStoreId: receiptStoreId!, hostSequence: 1, slotCount: 1, observedAt: at(4) },
  });
  return {
    physicalEpoch,
    receiptStoreId: receiptStoreId!,
    lastGeneration: before.connectionGeneration,
  };
}

/** The proof that a new process of the Host gives, for the connections that Core knows as closed. */
const replacedBy = (
  { sandboxRuntimeId }: OpenExecutionSandboxSummary,
  { physicalEpoch, receiptStoreId, lastGeneration }: Awaited<ReturnType<typeof replaceHost>>,
  highestCarriedGeneration = lastGeneration
): Omit<Stop, 'kind'> => ({
  ...{ sandboxRuntimeId, physicalEpoch, receiptStoreId },
  stopProof: {
    kind: 'epoch-replacement',
    successorPhysicalEpoch: physicalEpoch,
    highestCarriedGeneration,
  },
});

describe('the end of a Sandbox', () => {
  it('releases nothing while the files of its Worker have no record, and nobody can claim one', async () => {
    const work = await files.taskWithFiles(seed);
    const { core, host, begin } = work;
    host.reads = false;
    begin();
    await expect
      .poll(async () => (await heldSandboxes(core))[0]?.state.lifecycleState, PATIENCE)
      .toBe('open');
    await crash(work);
    const sandbox = await heldBy(work);
    const replaced = await replaceHost(core, sandbox);
    const refused = { code: 'recovery_required' };
    await expect(complete(core, replacedBy(sandbox, replaced))).rejects.toMatchObject(refused);

    const { sandboxRuntimeId, sandboxBindingRef, turnId, threadId, attemptId, launchId } = sandbox;
    const claim = {
      ...{ sandboxRuntimeId, sandboxBindingRef, workspaceId: sandbox.workspaceId! },
      ...{ threadId: threadId!, turnId: turnId!, attemptId: attemptId!, launchId: launchId! },
      ...{ packageSnapshotId: sandbox.packageSnapshotId!, storageRef: sandbox.storageRef! },
      ...{ scopeDigest: sandbox.scopeDigest!, workSlot: sandbox.workSlotRef! },
      attachmentGeneration: sandbox.attachmentGeneration!,
      collectionId: 'col_00000000-0000-7000-8000-000000000001',
    };
    await expect(recordSandboxReleaseHandoffOffMain(core.dataRoot, claim)).rejects.toMatchObject(
      refused
    );
    const elsewhere = { ...claim, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' };
    await expect(
      recordSandboxReleaseHandoffOffMain(core.dataRoot, elsewhere)
    ).rejects.toMatchObject(refused);
    await expect(complete(core, replacedBy(sandbox, replaced))).rejects.toMatchObject(refused);
    expect(await heldBy(work)).toMatchObject({ sandboxRuntimeId });
    await closeAfterCrash(core.dataRoot);
    const recovered = await restart(core);
    expect(await heldSandboxes(recovered)).toMatchObject([{ target: { sandboxRuntimeId } }]);
    await recovered.stop();
  });

  it('is proved by another process of the Host only for the connections that Core knows as closed, and only for this place', async () => {
    const work = await files.filesWithoutStop(seed);
    const { core } = work;
    await crash(work);
    const sandbox = await heldBy(work);
    // The Host still has time for its proof, so the Sandbox does not count as lost.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(core.dataRoot, {
        ...{ kind: 'mark-lost', reason: 'stop-expired' },
        sandboxRuntimeId: sandbox.sandboxRuntimeId,
      })
    ).rejects.toThrow();
    expect(await heldBy(work)).toMatchObject({ lifecycleState: 'closing' });

    const replaced = await replaceHost(core, sandbox);
    const proof = replacedBy(sandbox, replaced);
    await expect(
      complete(core, replacedBy(sandbox, replaced, replaced.lastGeneration + 1))
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // The storage belongs to a later attachment than the one of this Sandbox.
    const attach = (by: number) =>
      inPlaces(core, (db) =>
        db
          .prepare(
            `UPDATE worker_storage_bindings SET attachment_generation = attachment_generation + ?
             WHERE storage_ref = ?`
          )
          .run(by, sandbox.storageRef)
      );
    attach(1);
    await expect(complete(core, proof)).rejects.toMatchObject({ code: 'recovery_required' });
    attach(-1);

    // A second Worker of the same Sandbox has no record of its files.
    inPlaces(core, (db) => {
      const stored = db
        .prepare('SELECT * FROM worker_backend_sessions WHERE attempt_id = ?')
        .get(sandbox.attemptId) as Record<string, unknown>;
      const second = {
        ...stored,
        attempt_id: 'attempt_00000000-0000-7000-8000-000000000001',
        launch_id: 'launch_00000000-0000-7000-8000-000000000001',
        package_snapshot_id: 'aep_00000000-0000-7000-8000-000000000001',
        staging_directory_ref: '/tmp/openkit-staging/second',
        state: 'launching',
        physical_cleaned_at: null,
      };
      const columns = Object.keys(second);
      db.prepare(
        `INSERT INTO worker_backend_sessions (${columns}) VALUES (${columns.map(() => '?')})`
      ).run(...Object.values(second));
    });
    await expect(complete(core, proof)).rejects.toMatchObject({ code: 'recovery_required' });
    inPlaces(core, (db) =>
      db
        .prepare('DELETE FROM worker_backend_sessions WHERE launch_id = ?')
        .run('launch_00000000-0000-7000-8000-000000000001')
    );

    await complete(core, proof);
    expect(await listOpenExecutionSandboxesOffMain(core.dataRoot)).toEqual([]);
    expect(await readWorkerStorageBindingOffMain(core.dataRoot, sandbox.storageRef!)).toMatchObject(
      { state: 'idle' }
    );
    await closeAfterCrash(core.dataRoot);
    const recovered = await restart(core);
    expect(await heldSandboxes(recovered)).toEqual([]);
    await recovered.stop();
  });

  it('changes nothing for the next Sandbox of the same storage when Core reports it a second time', async () => {
    const work = await files.filesWithoutStop(seed);
    const { core, host, task } = work;
    const { workspaceId, owner } = seed.team;
    await crash(work);
    const first = await heldBy(work);
    await closeAfterCrash(core.dataRoot);

    const again = await restart(core);
    host.stops = true;
    await host.connect();
    await released(again);
    host.worker = (turn) => turn.start();
    await workerTurn(host, await startTask(again, workspaceId, owner, task.threadId));
    await crash({ core: again, host });
    const [next] = await listOpenExecutionSandboxesOffMain(core.dataRoot);
    expect(next?.storageRef).toBe(first.storageRef);
    const place = await readWorkerStorageBindingOffMain(core.dataRoot, first.storageRef!);
    expect(place).toMatchObject({ state: 'attached' });

    const { receiptStoreId } = (await readNanoHostRuntimeTargetOffMain(core.dataRoot))!;
    await complete(core, {
      ...{ sandboxRuntimeId: first.sandboxRuntimeId, receiptStoreId: receiptStoreId! },
      physicalEpoch: first.originPhysicalEpoch,
      stopProof: { kind: 'exact-stop', stopRequestId: first.stopRequestId! },
    });
    expect(await readWorkerStorageBindingOffMain(core.dataRoot, first.storageRef!)).toEqual(place);
    expect(await listOpenExecutionSandboxesOffMain(core.dataRoot)).toMatchObject([
      { sandboxRuntimeId: next!.sandboxRuntimeId, lifecycleState: next!.lifecycleState },
    ]);
    await closeAfterCrash(core.dataRoot);
    const recovered = await restart(again);
    expect(await heldSandboxes(recovered)).toMatchObject([
      { target: { sandboxRuntimeId: next!.sandboxRuntimeId } },
    ]);
    await recovered.stop();
  });

  it('is what the Host reads first after Core was lost between the decision to stop and the order for it', async () => {
    const work = await files.taskWithFiles(seed, (turn) => turn.start());
    const { core, task, begin } = work;
    begin();
    await expect
      .poll(async () => (await heldSandboxes(core))[0]?.state.lifecycleState, PATIENCE)
      .toBe('open');
    await crash(work);
    const sandbox = await heldBy(work);
    expect(sandbox).toMatchObject({ desiredWant: 'run', turnId: task.turnId });
    const { sandboxRuntimeId } = sandbox;
    await mutateExecutionSandboxLifecycleOffMain(core.dataRoot, {
      ...{ kind: 'begin-stop', sandboxRuntimeId, stopRequestId: 'a'.repeat(64) },
      stopDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(await heldBy(work)).toMatchObject({ lifecycleState: 'closing', desiredWant: 'run' });

    const { physicalEpoch, receiptStoreId, report } = await reporting(core, sandbox);
    // A late report that this Sandbox is ready does not open it again.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(core.dataRoot, {
        ...{ kind: 'sandbox-ready', sandboxRuntimeId, physicalEpoch, receiptStoreId },
        createRequestId: work.host.turns[0]!.place.spec.createRequestId,
      })
    ).rejects.toThrow('Lifecycle state precondition failed.');
    const answer = await report();
    expect(answer.objects.filter(({ id }) => id === sandboxRuntimeId)).toMatchObject([
      { want: 'absent' },
    ]);
    await closeAfterCrash(core.dataRoot);
    const recovered = await restart(core);
    expect(await heldSandboxes(recovered)).toMatchObject([
      { target: { sandboxRuntimeId }, state: { lifecycleState: 'closing' } },
    ]);
    await recovered.stop();
  });

  it.each([
    ['decided to stop it', 'closing'],
    ['lost it', 'lost'],
  ] as const)(
    'gets no order that Core does not have on record as sent when Core %s and the Host repeats its last report',
    async (_, state) => {
      // [C-S11] A-FLT-53
      const work = await files.taskWithFiles(seed, (turn) => turn.start());
      const { core, begin } = work;
      begin();
      await expect
        .poll(async () => (await heldSandboxes(core))[0]?.state.lifecycleState, PATIENCE)
        .toBe('open');
      await crash(work);
      const sandbox = await heldBy(work);
      const { sandboxRuntimeId } = sandbox;
      const { report } = await reporting(core, sandbox);
      await report();
      await stopWithoutHost(core, sandbox, state);

      // The same report is no new observation, and Core may end again right after its answer.
      const answer = await report();
      const isLost = state === 'lost';
      expect({
        wants: wantsOf(answer, sandboxRuntimeId),
        isOnRecordAsSent: (await sentRecord(core, sandbox)).absentSentRevision !== null,
      }).toEqual(
        isLost
          ? { wants: [], isOnRecordAsSent: false }
          : { wants: ['absent'], isOnRecordAsSent: true }
      );
      // An order that Core repeats needs its own record first, also in the answer to the same report.
      expect(wantsOf(await report(), sandboxRuntimeId)).toEqual([]);
      expect(await heldBy(work)).toMatchObject({ lifecycleState: state });
      await closeAfterCrash(core.dataRoot);
    }
  );

  it.each([
    ['says nothing about it', 'unsent', 'closing'],
    ['says that its order was already sent', 'sent', 'lost'],
  ] as const)(
    'is stopping again after its loss only by an order that Core never sent: its record %s',
    async (_, firstSend, state) => {
      // [C-S11] A-FLT-50, A-FLT-53
      const work = await openSandbox();
      const { core } = work;
      const sandbox = await heldBy(work);
      const { sandboxRuntimeId } = sandbox;
      const { physicalEpoch, receiptStoreId, report } = await reporting(core, sandbox);
      await report();
      await stopWithoutHost(core, sandbox, 'lost');
      inPlaces(core, (db) => {
        db.prepare(
          'UPDATE sandbox_runtime_records SET first_send_state = ? WHERE sandbox_runtime_id = ?'
        ).run(firstSend, sandboxRuntimeId); // write-time-exception: the two stores contradict each other, and no writer of Core does that
      });
      const before = stopRecord(core, sandboxRuntimeId);
      const resumed = mutateExecutionSandboxLifecycleOffMain(core.dataRoot, {
        ...{ kind: 'resume-stop', sandboxRuntimeId, physicalEpoch, receiptStoreId },
      });
      if (state === 'lost') await expect(resumed).rejects.toThrow();
      else await resumed;
      expect(stopRecord(core, sandboxRuntimeId)).toEqual({ ...before, lifecycleState: state });
      await closeAfterCrash(core.dataRoot);
    }
  );

  it('keeps the record of its first order to end when Core repeats that order', async () => {
    // [C-S11] A-FLT-53
    const work = await openSandbox();
    const { core } = work;
    const sandbox = await heldBy(work);
    const { sandboxRuntimeId } = sandbox;
    const { physicalEpoch, receiptStoreId, report } = await reporting(core, sandbox);
    await report();
    await stopWithoutHost(core, sandbox, 'lost', async () => {
      expect(wantsOf(await report({ seq: 1_000_001 }), sandboxRuntimeId)).toEqual(['absent']);
    });
    const first = await sentRecord(core, sandbox);
    expect(first.absentSentRevision).toEqual(expect.any(Number));
    const withheld = await report({ seq: 1_000_002 });
    expect(wantsOf(withheld, sandboxRuntimeId)).toEqual([]);

    const repeatStop = () =>
      mutateExecutionSandboxLifecycleOffMain(core.dataRoot, {
        ...{ kind: 'repeat-stop', sandboxRuntimeId, physicalEpoch, receiptStoreId },
      });
    // The Host has some time to follow the first order before Core repeats it.
    await expect(repeatStop()).rejects.toMatchObject({ code: 'worker_storage_fenced' });
    inPlaces(
      core,
      (db) =>
        db
          .prepare(
            `UPDATE sandbox_runtime_records SET delete_next_repeat_at = updated_at
           WHERE sandbox_runtime_id = ?`
          )
          .run(sandboxRuntimeId) // write-time-exception: that time has passed
    );
    await repeatStop();
    const repeated = await report({ seq: 1_000_003, repeatedStopIds: [sandboxRuntimeId] });
    expect(wantsOf(repeated, sandboxRuntimeId)).toEqual(['absent']);
    expect(repeated.revision).toBeGreaterThan(withheld.revision);
    expect(await sentRecord(core, sandbox)).toEqual(first);
    await closeAfterCrash(core.dataRoot);
  });

  it.each(['closing', 'lost'] as const)(
    'can be missing in a report only when its Host does not yet have the order to run it, or has the answer without it (%s)',
    async (state) => {
      // [C-S11] A-FLT-50, A-FLT-54
      const { core, sandbox } = await neverReported();
      const { report } = await reporting(core, sandbox);
      const { sandboxRuntimeId } = sandbox;
      const running = (await sentRecord(core, sandbox)).runSentRevision!;
      const isRefused = { code: 'nanohost_object_protocol_fault' };
      const missing = (seq: number, appliedRevision: number) =>
        report({ seq: 1_000_000 + seq, appliedRevision, isThere: false });

      await stopWithoutHost(core, sandbox, state);
      await expect(missing(1, running)).rejects.toMatchObject(isRefused);
      const answer = await missing(2, 0);
      expect(wantsOf(answer, sandboxRuntimeId)).toEqual(state === 'lost' ? [] : ['absent']);
      expect(wantsOf(await missing(3, running - 1), sandboxRuntimeId)).toEqual([]);
      // The Host has the order to run it by now, and does not have this answer.
      await expect(missing(4, running)).rejects.toMatchObject(isRefused);
      const last = missing(5, answer.revision);
      if (state === 'lost') expect(wantsOf(await last, sandboxRuntimeId)).toEqual([]);
      else await expect(last).rejects.toMatchObject(isRefused);
      await closeAfterCrash(core.dataRoot);
    }
  );

  it.each(['closing', 'lost'] as const)(
    'cannot be missing in a report once its Host reported it, whatever answer the Host has (%s)',
    async (state) => {
      // [C-S11] A-FLT-50, A-FLT-54
      const work = await openSandbox();
      const { core } = work;
      const sandbox = await heldBy(work);
      const { sandboxRuntimeId } = sandbox;
      const { report } = await reporting(core, sandbox);
      await report();
      await stopWithoutHost(core, sandbox, state, async () => {
        expect(wantsOf(await report({ seq: 1_000_001 }), sandboxRuntimeId)).toEqual(['absent']);
      });
      const withheld = await report({ seq: 1_000_002 });
      expect(wantsOf(withheld, sandboxRuntimeId)).toEqual([]);
      const before = stopRecord(core, sandboxRuntimeId);

      const next = { seq: 1_000_003, appliedRevision: withheld.revision };
      // The earlier report proves that this process had it, and the answer that it has now changes nothing about that.
      for (const appliedRevision of [withheld.revision, 0])
        await expect(report({ ...next, appliedRevision, isThere: false })).rejects.toMatchObject({
          code: 'nanohost_object_protocol_fault',
        });
      expect(stopRecord(core, sandboxRuntimeId)).toEqual(before);
      expect(await heldBy(work)).toMatchObject({ sandboxRuntimeId, lifecycleState: state });
      // Only the missing Sandbox was wrong with that report.
      expect(wantsOf(await report(next), sandboxRuntimeId)).toEqual([]);
      await closeAfterCrash(core.dataRoot);
    }
  );

  it.each(['closing', 'lost'] as const)(
    'keeps its place when Core can no longer tell whether the Host had a repeated order for it (%s)',
    async (state) => {
      // [C-S11] A-FLT-50, A-FLT-54
      const { core, sandbox } = await neverReported();
      const { sandboxRuntimeId } = sandbox;
      const { report: missing } = await exchanging(core, sandbox);
      const isRefused = { code: 'nanohost_object_protocol_fault' };
      const running = (await sentRecord(core, sandbox)).runSentRevision!;

      await beginStop(core, sandbox, Date.now() + 60_000);
      const first = await missing(0);
      const between = await missing(0);
      inPlaces(
        core,
        (db) =>
          db
            .prepare(
              `UPDATE sandbox_runtime_records SET delete_next_repeat_at = updated_at
               WHERE sandbox_runtime_id = ?`
            )
            .run(sandboxRuntimeId) // write-time-exception: the pause before a repeat has passed
      );
      const again = await missing(0);
      expect([first, between, again].map((answer) => wantsOf(answer, sandboxRuntimeId))).toEqual([
        ['absent'],
        [],
        ['absent'],
      ]);
      // While the repeat is the latest answer, Core still knows that it named the Sandbox.
      await expect(missing(again.revision)).rejects.toMatchObject(isRefused);
      if (state === 'lost') await loseHost(core, sandbox);
      const later = await missing(0);
      expect(wantsOf(later, sandboxRuntimeId)).toEqual([]);
      const before = stopRecord(core, sandboxRuntimeId);
      expect(before.lifecycleState).toBe(state);

      // Now no record says which of these answers was the repeat, so none of them proves a fault.
      for (const { revision } of [between, again, later])
        expect(wantsOf(await missing(revision), sandboxRuntimeId)).toEqual([]);
      for (const revision of [running, first.revision])
        await expect(missing(revision)).rejects.toMatchObject(isRefused);
      expect(stopRecord(core, sandboxRuntimeId)).toEqual(before);
      await expectHeld(core, sandbox);
      await closeAfterCrash(core.dataRoot);
    }
  );

  it.each([
    ['stopping', 'while Core writes the order', 'lost'],
    ['lost', 'while Core writes the order', 'lost'],
    ['stopping', 'before the report', 'lost'],
    ['lost', 'before the report', 'lost'],
    ['stopping', 'later', 'closing'],
    ['lost', 'later', 'closing'],
  ] as const)(
    'gets its order to end once, and is lost with that answer when its time is then over: it was %s, and the time ends %s',
    async (state, end, after) => {
      // [C-S10] [C-S11] A-FLT-53, A-FLT-95
      const work = await openSandbox();
      const { core } = work;
      const sandbox = await heldBy(work);
      const { sandboxRuntimeId } = sandbox;
      const { report, delayOrder } = await exchanging(core, sandbox);
      await report(0, 'running');

      const left = { 'while Core writes the order': 1_500, 'before the report': 50, later: 60_000 };
      const deadline = Date.now() + left[end];
      await beginStop(core, sandbox, deadline);
      if (state === 'lost') await loseHost(core, sandbox);
      if (end === 'before the report') await pause(200);
      if (end === 'while Core writes the order') delayOrder(deadline + 200);
      const before = stopRecord(core, sandboxRuntimeId);

      const answer = await report(0, 'running');
      expect(wantsOf(answer, sandboxRuntimeId)).toEqual(['absent']);
      // The request and its time stay the original ones.
      const ended = { ...before, lifecycleState: after };
      expect(stopRecord(core, sandboxRuntimeId)).toEqual(ended);
      const sent = await sentRecord(core, sandbox);
      expect(sent.absentSentRevision).toBe(answer.revision);

      expect(wantsOf(await report(0, 'running'), sandboxRuntimeId)).toEqual([]);
      expect(stopRecord(core, sandboxRuntimeId)).toEqual(ended);
      expect(await sentRecord(core, sandbox)).toEqual(sent);
      await expectHeld(core, sandbox);
      await closeAfterCrash(core.dataRoot);
    }
  );

  it.each(['stopping', 'lost'] as const)(
    'gets no order after its time while Core cannot record that it is lost, and the other Sandbox of the Host keeps its answer: it was %s',
    async (state) => {
      // [C-S10] [C-S11] A-FLT-53, A-FLT-95
      const { core, sandbox, sibling } = await twoSandboxes();
      const { sandboxRuntimeId } = sandbox;
      const { report, keepsNoLoss } = await exchanging(core, sandbox, { sibling });
      let applied = (await report(0, 'running')).revision;
      await beginStop(core, sandbox, Date.now() + 50);
      if (state === 'lost') await loseHost(core, sandbox);
      await pause(200);
      const before = stopRecord(core, sandboxRuntimeId);
      const siblingBefore = stopRecord(core, sibling.sandboxRuntimeId);

      const next = async () => {
        const answer = await report(applied, 'running');
        applied = answer.revision;
        expect(wantsOf(answer, sibling.sandboxRuntimeId)).toEqual(['run']);
        expect(stopRecord(core, sibling.sandboxRuntimeId)).toEqual(siblingBefore);
        return {
          wants: wantsOf(answer, sandboxRuntimeId),
          record: stopRecord(core, sandboxRuntimeId),
        };
      };
      const keepsLoss = keepsNoLoss();
      for (let look = 0; look < 2; look += 1)
        expect(await next()).toEqual({
          wants: [],
          record: { ...before, lifecycleState: 'closing' },
        });

      // The loss is on record before the order goes out, which Core still owes the Host.
      keepsLoss();
      const lost = { ...before, lifecycleState: 'lost' };
      let after = await next();
      expect(after.record).toEqual(lost);
      if (after.wants.length === 0) {
        inPlaces(
          core,
          (db) =>
            db
              .prepare(
                `UPDATE sandbox_runtime_records SET delete_next_repeat_at = updated_at
                 WHERE sandbox_runtime_id = ? AND delete_next_repeat_at IS NOT NULL`
              )
              .run(sandboxRuntimeId) // write-time-exception: the pause before a repeat has passed
        );
        after = await next();
      }
      expect(after).toEqual({ wants: ['absent'], record: lost });
      await closeAfterCrash(core.dataRoot);
    }
  );

  it.each(['fails', 'succeeds'] as const)(
    'gets its last repeated order while Core holds back the order of the other Sandbox, or its Host gets the storage error: the write of that answer %s',
    async (write) => {
      // [C-S10] [C-S11] A-FLT-53, A-FLT-95
      const { core, sandbox: held, sibling: lost } = await twoSandboxes();
      const { report, keepsNoLoss } = await exchanging(core, held, { sibling: lost });
      let applied = (await report(0, 'running')).revision;
      const next = async () => {
        const answer = await report(applied, 'running');
        applied = answer.revision;
        return [wantsOf(answer, held.sandboxRuntimeId), wantsOf(answer, lost.sandboxRuntimeId)];
      };
      const repeats = () =>
        inPlaces(core, (db) =>
          db
            .prepare(
              'SELECT delete_repeat_count FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
            )
            .pluck()
            .get(lost.sandboxRuntimeId)
        );
      const passPause = () =>
        inPlaces(
          core,
          (db) =>
            db
              .prepare(
                `UPDATE sandbox_runtime_records SET delete_next_repeat_at = updated_at
                 WHERE sandbox_runtime_id = ? AND delete_next_repeat_at IS NOT NULL`
              )
              .run(lost.sandboxRuntimeId) // write-time-exception: the pause before a repeat has passed
        );

      // The lost Sandbox still runs, and its time is over. Core sent its order, and all repeats of it
      // but the last one.
      await beginStop(core, lost, Date.now() + 50);
      await loseHost(core, lost);
      await pause(200);
      expect(await next()).toEqual([['run'], ['absent']]);
      for (let count = 1; count < 8; count += 1) {
        passPause();
        expect(await next()).toEqual([['run'], ['absent']]);
        expect(repeats()).toBe(count);
      }
      passPause();

      // The time of the other one is over with its first order, and Core cannot record its loss.
      await beginStop(core, held, Date.now() + 50);
      await pause(200);
      keepsNoLoss(write === 'fails' ? lost.sandboxRuntimeId : undefined);
      const outcome = await next().catch((error: Error) => error);
      const after = {
        outcome,
        repeats: repeats(),
        held: stopRecord(core, held.sandboxRuntimeId).lifecycleState,
        lost: stopRecord(core, lost.sandboxRuntimeId).lifecycleState,
      };
      await closeAfterCrash(core.dataRoot);
      expect(after).toEqual({
        outcome:
          write === 'fails' ? new Error('Storage did not take this answer.') : [[], ['absent']],
        repeats: 8,
        held: 'closing',
        lost: 'lost',
      });
    }
  );

  it.each(['stopping', 'lost'] as const)(
    'is lost and keeps its place without another order when Core held back its only order and its Host takes no second one: it was %s',
    async (state) => {
      // [C-S10] [C-S11] A-FLT-53, A-FLT-95
      const work = await openSandbox();
      const { core } = work;
      const sandbox = await heldBy(work);
      const { sandboxRuntimeId, runtimeTargetId } = sandbox;
      const { report, keepsNoLoss } = await exchanging(core, sandbox, {
        takesRepeatedStops: false,
      });
      let applied = (await report(0, 'running')).revision;
      await beginStop(core, sandbox, Date.now() + 50);
      if (state === 'lost') await loseHost(core, sandbox);
      await pause(200);
      const before = stopRecord(core, sandboxRuntimeId);
      const next = async () => {
        const answer = await report(applied, 'running');
        applied = answer.revision;
        return {
          wants: wantsOf(answer, sandboxRuntimeId),
          record: stopRecord(core, sandboxRuntimeId),
        };
      };
      const keepsLoss = keepsNoLoss();
      expect(await next()).toEqual({ wants: [], record: { ...before, lifecycleState: 'closing' } });

      // The loss needs no order. The order counts as sent, and nothing in the same process sends it.
      keepsLoss();
      const lost = { wants: [], record: { ...before, lifecycleState: 'lost' } };
      for (let look = 0; look < 3; look += 1) {
        expect(await next()).toEqual(lost);
        await expectHeld(core, sandbox);
        inPlaces(
          core,
          (db) =>
            db
              .prepare(
                `UPDATE sandbox_runtime_records SET delete_next_repeat_at = updated_at
                 WHERE sandbox_runtime_id = ? AND delete_next_repeat_at IS NOT NULL`
              )
              .run(sandboxRuntimeId) // write-time-exception: the pause before a repeat has passed
        );
      }

      // Core still takes the proof when the Host gives it.
      await report(applied, 'absent');
      expect(
        await readNanoHostDesiredObjectOffMain(core.dataRoot, runtimeTargetId, sandboxRuntimeId)
      ).toMatchObject({ lastStatus: { phase: 'absent' } });
      await closeAfterCrash(core.dataRoot);
    }
  );

  it.each([
    ['still has it', 'running', 'lost'],
    ['proves its end', 'absent', 'closing'],
  ] as const)(
    'is lost with the first report after its time, unless that report proves its end: the Host %s',
    async (_, phase, after) => {
      // [C-S10] A-FLT-53, A-FLT-95
      const work = await openSandbox();
      const { core } = work;
      const sandbox = await heldBy(work);
      const { sandboxRuntimeId } = sandbox;
      const { report } = await exchanging(core, sandbox);
      await report(0, 'running');
      const deadline = Date.now() + 1_500;
      await beginStop(core, sandbox, deadline);
      const order = await report(0, 'running');
      expect(wantsOf(order, sandboxRuntimeId)).toEqual(['absent']);
      const before = stopRecord(core, sandboxRuntimeId);
      expect(before.lifecycleState).toBe('closing');

      await pause(deadline + 200 - Date.now());
      await report(order.revision, phase);
      // Core keeps the proof, and the release that follows from it.
      const { lastStatus } = (await readNanoHostDesiredObjectOffMain(
        core.dataRoot,
        sandbox.runtimeTargetId,
        sandboxRuntimeId
      ))!;
      expect(lastStatus).toMatchObject({ phase });
      expect(stopRecord(core, sandboxRuntimeId)).toEqual({ ...before, lifecycleState: after });
      await closeAfterCrash(core.dataRoot);
    }
  );

  it('heals unfenced rc.6/rc.7 successor epoch rows on reconnect, omits the old Sandbox, and keeps the original fence immutable across later Epochs', async () => {
    // A-FLT-22, T26
    const work = await files.taskWithFiles(seed, (turn) => turn.start());
    const { core, host, task, begin } = work;
    const { workspaceId, owner, administrator } = seed.team;
    begin();
    await expect
      .poll(async () => (await heldSandboxes(core))[0]?.state.lifecycleState, PATIENCE)
      .toBe('open');
    const priorSandboxId = host.turns[0]!.place.spec.incarnationId as string;
    const epoch1 = ok(await core.call('nanohost.runtime-target', {}, administrator.session))
      .physicalEpoch!;

    await host.restart();
    expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
    await released(core);
    const epoch2 = ok(await core.call('nanohost.runtime-target', {}, administrator.session))
      .physicalEpoch!;
    expect(epoch2).not.toBe(epoch1);

    // Simulate pre-fix rc.6/rc.7 persisted rows: E1 unfenced and old Sandbox still active as absent.
    await core.stop();
    await host.disconnect();
    const targetId = inPlaces(core, (db) => {
      const target = db
        .prepare('SELECT target_id AS targetId FROM nanohost_runtime_targets LIMIT 1')
        .get() as { readonly targetId: string };
      db.prepare(
        `UPDATE nanohost_physical_epochs
         SET fenced_by_epoch = NULL, fence_proof_ref = NULL
         WHERE runtime_target_id = ? AND physical_epoch = ?`
      ).run(target.targetId, epoch1);
      return target.targetId;
    });
    inDatabase(coreDbPath(core.dataRoot), (db) => {
      db.prepare(
        `UPDATE host_desired_objects
         SET want = 'absent', forgotten_at = NULL
         WHERE target_id = ? AND object_id = ?`
      ).run(targetId, priorSandboxId);
    });

    const healed = await restart(core);
    host.holdsPriorEpochClaims = true;
    host.rememberPriorEpochSandbox(priorSandboxId);
    await host.connect();
    await expect
      .poll(() => host.desiredObjects.some(({ id }) => id === priorSandboxId), PATIENCE)
      .toBe(false);

    const epoch1AfterHeal = inPlaces(
      healed,
      (db) =>
        db
          .prepare(
            `SELECT fenced_by_epoch AS fencedByEpoch, fence_proof_ref AS fenceProofRef
           FROM nanohost_physical_epochs
           WHERE runtime_target_id = ? AND physical_epoch = ?`
          )
          .get(targetId, epoch1) as {
          readonly fencedByEpoch: string | null;
          readonly fenceProofRef: string | null;
        }
    );
    expect(epoch1AfterHeal.fencedByEpoch).toBe(epoch2);
    expect(epoch1AfterHeal.fenceProofRef).toMatch(/^host-readiness-seq:/);

    host.worker = completeTurn;
    const next = await startTask(healed, workspaceId, owner, task.threadId);
    expect((await endOfTask(healed, host, next, owner)).status).toBe('completed');

    // A later third Epoch fences E2 while preserving E1's original successor and reference (A-FLT-22).
    await host.restart();
    const epoch3 = ok(await healed.call('nanohost.runtime-target', {}, administrator.session))
      .physicalEpoch!;
    expect(epoch3).not.toBe(epoch2);
    const epochRowsAfterE3 = inPlaces(
      healed,
      (db) =>
        db
          .prepare(
            `SELECT physical_epoch AS physicalEpoch, fenced_by_epoch AS fencedByEpoch, fence_proof_ref AS fenceProofRef
           FROM nanohost_physical_epochs
           WHERE runtime_target_id = ? AND physical_epoch IN (?, ?)`
          )
          .all(targetId, epoch1, epoch2) as {
          readonly physicalEpoch: string;
          readonly fencedByEpoch: string | null;
          readonly fenceProofRef: string | null;
        }[]
    );
    const e1Row = epochRowsAfterE3.find((row) => row.physicalEpoch === epoch1);
    const e2Row = epochRowsAfterE3.find((row) => row.physicalEpoch === epoch2);
    expect(e1Row).toEqual({
      physicalEpoch: epoch1,
      fencedByEpoch: epoch2,
      fenceProofRef: epoch1AfterHeal.fenceProofRef,
    });
    expect(e2Row?.fencedByEpoch).toBe(epoch3);
    expect(e2Row?.fenceProofRef).toMatch(/^host-readiness-seq:/);
  }, 180_000);

  it.each([
    ['period 3 replaces period 2', 'restart'],
    ['period 2 reconnects at generation 3', 'reconnect'],
  ] as const)(
    'settles a period-1 Sandbox after a lost stop answer when cleanup arrives after %s',
    async (_label, mode) => {
      // A-FLT-22, A-FLT-50, A-FLT-53
      const work = await files.filesWithoutStop(seed);
      const { core, host, task } = work;
      const { workspaceId, owner, administrator } = seed.team;
      const firstTurn = host.turns[0]!;
      const priorSandboxId = firstTurn.place.spec.incarnationId as string;
      const priorSandboxBindingRef = firstTurn.place.spec.sandboxBindingRef as string;
      const firstStorageRef = firstTurn.place.spec.storage.storageRef as string;
      const firstWorkSlot = firstTurn.place.spec.storage.workSlot as string;

      const targetBefore = ok(
        await core.call('nanohost.runtime-target', {}, administrator.session)
      );
      const epoch1 = targetBefore.physicalEpoch as string;
      const gen1 = targetBefore.connectionGeneration as number;
      expect(gen1).toBeGreaterThanOrEqual(1);

      const initialSandbox = inPlaces(
        core,
        (db) =>
          db
            .prepare(
              `SELECT runtime_target_id AS targetId,
                      lifecycle_state AS lifecycleState,
                      stop_request_id AS stopRequestId,
                      stop_deadline_at AS stopDeadlineAt
               FROM sandbox_runtime_records
               WHERE sandbox_runtime_id = ?`
            )
            .get(priorSandboxId) as {
            readonly targetId: string;
            readonly lifecycleState: string;
            readonly stopRequestId: string | null;
            readonly stopDeadlineAt: string | null;
          }
      );
      expect(initialSandbox.lifecycleState).toBe('closing');
      expect(initialSandbox.stopRequestId).toEqual(expect.any(String));
      expect(initialSandbox.stopDeadlineAt).toEqual(expect.any(String));
      await expect
        .poll(() => host.stopOrders, PATIENCE)
        .toContainEqual({ id: priorSandboxId, deleteRequestId: initialSandbox.stopRequestId });

      // Keep the Sandbox charged with missing file cleanup through period 2 so nothing settles early.
      const putBack = loseRecord(core);
      host.holdsPriorEpochClaims = true;
      await host.restart();

      const targetAtGen2 = ok(
        await core.call('nanohost.runtime-target', {}, administrator.session)
      );
      const epoch2 = targetAtGen2.physicalEpoch as string;
      const gen2 = gen1 + 1;
      expect(epoch2).not.toBe(epoch1);
      expect(targetAtGen2.connectionGeneration).toBe(gen2);

      // [C-S10]
      await expect
        .poll(async () => (await heldSandboxes(core))[0]?.state.lifecycleState, PATIENCE)
        .toBe('lost');
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(await heldSandboxes(core)).toHaveLength(1);
      // Its place stays taken, but the process that replaced its own gets no order for it.
      expect(host.desiredObjects.some(({ id }) => id === priorSandboxId)).toBe(false);
      expect(
        inPlaces(
          core,
          (db) =>
            db
              .prepare('SELECT state FROM worker_storage_bindings WHERE storage_ref = ?')
              .get(firstStorageRef) as { readonly state: string } | undefined
        )
      ).toEqual({ state: 'attached' });

      const epoch1AtGen2 = inPlaces(
        core,
        (db) =>
          db
            .prepare(
              `SELECT fenced_by_epoch AS fencedByEpoch, closed_up_to_generation AS closedUpToGeneration
               FROM nanohost_physical_epochs
               WHERE runtime_target_id = ? AND physical_epoch = ?`
            )
            .get(initialSandbox.targetId, epoch1) as {
            readonly fencedByEpoch: string | null;
            readonly closedUpToGeneration: number;
          }
      );
      expect(epoch1AtGen2).toEqual({ fencedByEpoch: epoch2, closedUpToGeneration: gen1 });

      // Advance to generation 3 via a third Host Epoch or a reconnect of Epoch 2.
      if (mode === 'restart') {
        await host.restart();
      } else {
        await host.disconnect();
        await host.connect();
      }
      const targetAtGen3 = ok(
        await core.call('nanohost.runtime-target', {}, administrator.session)
      );
      const observingEpoch = targetAtGen3.physicalEpoch as string;
      const gen3 = gen2 + 1;
      expect(targetAtGen3.connectionGeneration).toBe(gen3);
      if (mode === 'restart') {
        expect(observingEpoch).not.toBe(epoch2);
        expect(observingEpoch).not.toBe(epoch1);
      } else {
        expect(observingEpoch).toBe(epoch2);
      }

      const epoch1AtGen3 = inPlaces(
        core,
        (db) =>
          db
            .prepare(
              `SELECT fenced_by_epoch AS fencedByEpoch, closed_up_to_generation AS closedUpToGeneration
               FROM nanohost_physical_epochs
               WHERE runtime_target_id = ? AND physical_epoch = ?`
            )
            .get(initialSandbox.targetId, epoch1) as {
            readonly fencedByEpoch: string | null;
            readonly closedUpToGeneration: number;
          }
      );
      expect(epoch1AtGen3).toEqual({ fencedByEpoch: epoch2, closedUpToGeneration: gen2 });

      // While cleanup is still missing in generation 3, the Sandbox stays held.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(await heldSandboxes(core)).toHaveLength(1);

      // Once cleanup is present, Core settles the period-1 Sandbox under generation 3.
      putBack();
      await released(core);
      await expect
        .poll(() => host.desiredObjects.some(({ id }) => id === priorSandboxId), PATIENCE)
        .toBe(false);

      const finalSandbox = inPlaces(
        core,
        (db) =>
          db
            .prepare(
              `SELECT lifecycle_state AS lifecycleState,
                      stop_request_id AS stopRequestId,
                      stop_deadline_at AS stopDeadlineAt
               FROM sandbox_runtime_records
               WHERE sandbox_runtime_id = ?`
            )
            .get(priorSandboxId) as {
            readonly lifecycleState: string;
            readonly stopRequestId: string | null;
            readonly stopDeadlineAt: string | null;
          }
      );
      // [C-S13]
      expect(finalSandbox).toEqual({
        lifecycleState: 'stopped',
        stopRequestId: initialSandbox.stopRequestId,
        stopDeadlineAt: initialSandbox.stopDeadlineAt,
      });

      const coverageRows = inPlaces(
        core,
        (db) =>
          db
            .prepare(
              `SELECT member_key AS memberKey, record_json AS recordJson
               FROM worker_retirement_coverage
               WHERE physical_key = ?
               ORDER BY member_key`
            )
            .all(priorSandboxId) as {
            readonly memberKey: string;
            readonly recordJson: string;
          }[]
      );
      const originalCoverage = coverageRows.filter(({ memberKey }) => memberKey === 'original');
      const memberCoverage = coverageRows.filter(({ memberKey }) =>
        memberKey.startsWith('member:')
      );
      expect(originalCoverage).toHaveLength(1);
      expect(memberCoverage).toHaveLength(1);
      expect(JSON.parse(originalCoverage[0]!.recordJson)).toMatchObject({
        sandboxRuntimeId: priorSandboxId,
        originPhysicalEpoch: epoch1,
        observingPhysicalEpoch: observingEpoch,
        stopProofKind: 'epoch-replacement',
        stopRequestId: initialSandbox.stopRequestId,
        memberCount: 1,
      });

      // The Sandbox can release its place before the backend records cleanup.
      const backendSessions = () =>
        inPlaces(core, (db) =>
          db
            .prepare(
              `SELECT state, physical_cleaned_at AS physicalCleanedAt
               FROM worker_backend_sessions
               WHERE sandbox_binding_ref = ?`
            )
            .all(priorSandboxBindingRef)
        );
      await expect
        .poll(backendSessions, PATIENCE)
        .toEqual([{ state: 'cleaned', physicalCleanedAt: expect.any(String) }]);
      expect(await timesTaken(core)).toBe(1);
      expect(
        inPlaces(
          core,
          (db) =>
            db
              .prepare('SELECT state FROM worker_storage_bindings WHERE storage_ref = ?')
              .get(firstStorageRef) as { readonly state: string } | undefined
        )
      ).toEqual({ state: 'idle' });

      // The next Task on the same Thread genuinely reuses the freed place and storage.
      host.stops = true;
      host.worker = completeTurn;
      const next = await startTask(core, workspaceId, owner, task.threadId);
      expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
      expect(host.turns).toHaveLength(2);
      expect(host.turns[1]!.place.spec.storage.storageRef).toBe(firstStorageRef);
      expect(host.turns[1]!.place.spec.storage.workSlot).toBe(firstWorkSlot);
      expect(host.failure).toBeUndefined();
    },
    180_000
  );

  it('repeats the original stop on its own period without a second stop identity, physical effect, or deadline', async () => {
    // A-FLT-53
    const work = await files.filesWithoutStop(seed);
    const { core, host, task } = work;
    const { workspaceId, owner } = seed.team;
    const firstTurn = host.turns[0]!;
    const priorSandboxId = firstTurn.place.spec.incarnationId as string;
    const firstStorageRef = firstTurn.place.spec.storage.storageRef as string;
    const firstWorkSlot = firstTurn.place.spec.storage.workSlot as string;

    const readStopRecord = (running: Core) => stopRecord(running, priorSandboxId);

    const beforeRestart = readStopRecord(core);
    expect(beforeRestart.lifecycleState).toBe('closing');
    expect(beforeRestart.stopRequestId).toEqual(expect.any(String));
    expect(beforeRestart.stopDeadlineAt).toEqual(expect.any(String));

    await core.stop();
    await host.disconnect();
    const again = await restart(core);
    const sent = host.stopOrders.length;
    await host.connect();
    await expect
      .poll(() => host.stopOrders.slice(sent).find(({ id }) => id === priorSandboxId), PATIENCE)
      .toEqual({ id: priorSandboxId, deleteRequestId: beforeRestart.stopRequestId });
    const afterRestart = readStopRecord(again);
    expect(afterRestart).toEqual(beforeRestart);

    host.stops = true;
    await released(again);
    expect(readStopRecord(again)).toEqual({
      lifecycleState: 'stopped',
      stopRequestId: beforeRestart.stopRequestId,
      stopDeadlineAt: beforeRestart.stopDeadlineAt,
    });
    const desiredRows = inDatabase(
      coreDbPath(again.dataRoot),
      (db) =>
        db
          .prepare(
            `SELECT object_id AS objectId, spec_json AS specJson
             FROM host_desired_objects
             WHERE object_id = ?`
          )
          .all(priorSandboxId) as { readonly objectId: string; readonly specJson: string }[]
    );
    expect(desiredRows).toHaveLength(1);
    expect(JSON.parse(desiredRows[0]!.specJson)).toMatchObject({
      deleteRequestId: beforeRestart.stopRequestId,
    });
    const coverageRows = inPlaces(
      again,
      (db) =>
        db
          .prepare(
            `SELECT member_key AS memberKey, record_json AS recordJson
             FROM worker_retirement_coverage
             WHERE physical_key = ?
             ORDER BY member_key`
          )
          .all(priorSandboxId) as {
          readonly memberKey: string;
          readonly recordJson: string;
        }[]
    );
    expect(coverageRows.filter(({ memberKey }) => memberKey === 'original')).toHaveLength(1);
    expect(coverageRows.filter(({ memberKey }) => memberKey.startsWith('member:'))).toHaveLength(1);
    expect(
      JSON.parse(coverageRows.find(({ memberKey }) => memberKey === 'original')!.recordJson)
    ).toMatchObject({
      sandboxRuntimeId: priorSandboxId,
      stopProofKind: 'exact-stop',
      stopRequestId: beforeRestart.stopRequestId,
      memberCount: 1,
    });
    expect(
      inPlaces(
        again,
        (db) =>
          db
            .prepare('SELECT state FROM worker_storage_bindings WHERE storage_ref = ?')
            .get(firstStorageRef) as { readonly state: string } | undefined
      )
    ).toEqual({ state: 'idle' });

    host.worker = completeTurn;
    const next = await startTask(again, workspaceId, owner, task.threadId);
    expect((await endOfTask(again, host, next, owner)).status).toBe('completed');
    expect(host.turns).toHaveLength(2);
    expect(host.turns[1]!.place.spec.storage.storageRef).toBe(firstStorageRef);
    expect(host.turns[1]!.place.spec.storage.workSlot).toBe(firstWorkSlot);
    expect(host.failure).toBeUndefined();
  }, 180_000);

  describe('when it is lost and the same process of its Host comes back', () => {
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** The orders to end this Sandbox that the Host got so far, each one once. */
    const ordersFor = (host: OutsideHost, sandboxId: string) => [
      ...new Set(
        host.stopOrders.filter(({ id }) => id === sandboxId).map((order) => order.deleteRequestId)
      ),
    ];

    /** Every copy of an order needs its record first: the first one, and then each repeat. */
    async function expectRecordedOrders(
      core: Core,
      host: OutsideHost,
      sandboxId: string,
      ms: number
    ) {
      const end = Date.now() + ms;
      do {
        const copies = host.stopOrders.filter(({ id }) => id === sandboxId).length;
        const repeats = inPlaces(
          core,
          (db) =>
            db
              .prepare(
                'SELECT delete_repeat_count FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
              )
              .pluck()
              .get(sandboxId) as number
        );
        expect(copies).toBeLessThanOrEqual(1 + (host.takesRepeatedStops ? repeats : 0));
        await pause(100);
      } while (Date.now() < end);
    }

    /** A Sandbox whose Worker works, and which the Host does not end before the case allows it. */
    async function workingSandbox() {
      const work = await files.taskWithFiles(seed, (turn) => turn.start());
      const { core, host, begin } = work;
      host.stops = false;
      begin();
      await expect
        .poll(async () => (await heldSandboxes(core))[0]?.state.lifecycleState, PATIENCE)
        .toBe('open');
      const { incarnationId, deleteRequestId } = host.turns[0]!.place.spec;
      expect(host.stopOrders).toEqual([]);
      return {
        work,
        core,
        host,
        sandboxId: incarnationId as string,
        order: deleteRequestId as string,
      };
    }

    /** Waits until Core gives the silent Host up, and connects the same process of it again. */
    async function giveUpAndReturn(core: Core, host: OutsideHost, sandboxId: string) {
      const { session } = seed.team.administrator;
      await expect
        .poll(
          async () =>
            ok(await core.call('nanohost.runtime-target', {}, session)).physicalEpoch === null,
          { timeout: 100_000, interval: 200 }
        )
        .toBe(true);
      const lost = stopRecord(core, sandboxId);
      expect(lost.lifecycleState).toBe('lost');
      await host.connect();
      return lost;
    }

    /** Waits for the order to end the Sandbox, and gives what Core has on record at that moment. */
    async function recordAtOrder(core: Core, host: OutsideHost, sandboxId: string) {
      await expect.poll(() => ordersFor(host, sandboxId), PATIENCE).toHaveLength(1);
      return stopRecord(core, sandboxId);
    }

    /** Core ended between its decision to stop a working Sandbox and the order for it. */
    async function decidedStop(deadlineInMs: number) {
      const { work, core, host, sandboxId, order } = await workingSandbox();
      await crash(work);
      await mutateExecutionSandboxLifecycleOffMain(core.dataRoot, {
        ...{ kind: 'begin-stop', sandboxRuntimeId: sandboxId },
        stopRequestId: order,
        stopDeadlineAt: new Date(Date.now() + deadlineInMs).toISOString(),
      });
      const decided = stopRecord(core, sandboxId);
      expect(decided).toMatchObject({
        ...{ lifecycleState: 'closing', stopRequestId: order },
      });
      await closeAfterCrash(core.dataRoot);
      return { core, host, sandboxId, order, decided };
    }

    it('is stopping on record, with one request and a deadline, before the Host gets the first order to end it', async () => {
      // [C-S11] A-FLT-50, A-FLT-53, A-FLT-54
      const { core, host, sandboxId, order } = await workingSandbox();
      await host.disconnect();
      const lost = await giveUpAndReturn(core, host, sandboxId);
      expect(lost).toMatchObject({ stopRequestId: null, stopDeadlineAt: null });

      const stopping = await recordAtOrder(core, host, sandboxId);
      expect(stopping).toEqual({
        lifecycleState: 'closing',
        stopRequestId: order,
        stopDeadlineAt: expect.any(String),
      });
      expect(Date.parse(stopping.stopDeadlineAt!)).toBeGreaterThan(Date.now());
      expect(ordersFor(host, sandboxId)).toEqual([order]);
      expect(await heldSandboxes(core)).toMatchObject([
        { state: { lifecycleState: 'closing', physicalEpochRelation: 'same' } },
      ]);

      host.stops = true;
      await released(core);
      expect(stopRecord(core, sandboxId)).toEqual({ ...stopping, lifecycleState: 'stopped' });
      expect(host.failure).toBeUndefined();
    }, 240_000);

    it('gets its order once while it stops when its Host does not take the same order again', async () => {
      // [C-S11] A-FLT-53
      const { core, host, sandboxId, order } = await workingSandbox();
      await host.disconnect();
      host.takesRepeatedStops = false;
      await giveUpAndReturn(core, host, sandboxId);
      expect(await recordAtOrder(core, host, sandboxId)).toMatchObject({
        lifecycleState: 'closing',
      });
      await expectRecordedOrders(core, host, sandboxId, 5_000);
      expect(ordersFor(host, sandboxId)).toEqual([order]);

      host.stops = true;
      await released(core);
      expect(host.failure).toBeUndefined();
    }, 240_000);

    it('is stopping under the stored request and its deadline when Core had not yet sent that request', async () => {
      // [C-S11] A-FLT-50, A-FLT-53
      const { core, host, sandboxId, order, decided } = await decidedStop(200_000);
      const again = await restart(core);
      const lost = await giveUpAndReturn(again, host, sandboxId);
      expect(lost).toEqual({ ...decided, lifecycleState: 'lost' });
      expect(await recordAtOrder(again, host, sandboxId)).toEqual(decided);
      expect(ordersFor(host, sandboxId)).toEqual([order]);

      host.stops = true;
      await released(again);
      expect(stopRecord(again, sandboxId)).toEqual({ ...decided, lifecycleState: 'stopped' });
      expect(host.failure).toBeUndefined();
    }, 240_000);

    it('gets the stored order also after its deadline, and stays lost without a new deadline until the proof', async () => {
      // A-FLT-50, A-FLT-53
      const { core, host, sandboxId, order, decided } = await decidedStop(1_000);
      const lost = { ...decided, lifecycleState: 'lost' };
      const again = await restart(core);
      await expect.poll(() => stopRecord(again, sandboxId), PATIENCE).toEqual(lost);
      const atArrival: unknown[] = [];
      host.onStopOrder = () => atArrival.push(stopRecord(again, sandboxId));
      await host.connect();
      await expect.poll(() => ordersFor(host, sandboxId), PATIENCE).toEqual([order]);
      // Its time is over, so it is lost again before the order leaves Core.
      expect(atArrival[0]).toEqual(lost);
      await expectRecordedOrders(again, host, sandboxId, 1_000);

      for (let look = 0; look < 50; look += 1) {
        expect(stopRecord(again, sandboxId)).toEqual(lost);
        await pause(100);
      }
      expect(await heldSandboxes(again)).toHaveLength(1);

      host.stops = true;
      await released(again);
      expect(stopRecord(again, sandboxId)).toEqual({ ...decided, lifecycleState: 'stopped' });
      expect(host.failure).toBeUndefined();
    }, 120_000);

    it('is not lost at the end of its time while its first order never went out, also when Core already waited for the Host', async () => {
      // [C-S10] [C-S11] A-FLT-53, A-FLT-95
      const { core, host } = await openWorkers(seed);
      host.room = 'full';
      await startTask(core, seed.team.workspaceId, seed.team.owner);
      await expect.poll(() => host.waiting, PATIENCE).toBe(1);
      await crash({ core, host });
      const [sandbox] = await listOpenExecutionSandboxesOffMain(core.dataRoot);
      const { sandboxRuntimeId } = sandbox!;
      const deadline = Date.now() + 20_000;
      await beginStop(core, sandbox!, deadline);
      const decided = stopRecord(core, sandboxRuntimeId);
      await closeAfterCrash(core.dataRoot);

      // The same process of the Host is ready again, and says nothing until the time is over.
      const again = await restart(core);
      host.reports = false;
      await host.connect();
      expect(deadline - Date.now()).toBeGreaterThan(3_000);
      await pause(deadline + 3_000 - Date.now());
      const firstOrder = inDatabase(coreDbPath(again.dataRoot), (db) =>
        db
          .prepare(
            `SELECT settlement_meta_json ->> 'absentSentRevision' FROM host_desired_objects
             WHERE object_id = ?`
          )
          .pluck()
          .get(sandboxRuntimeId)
      );
      expect({ firstOrder, record: stopRecord(again, sandboxRuntimeId) }).toEqual({
        firstOrder: null,
        record: decided,
      });
      expect(host.stopOrders).toEqual([]);

      // Its first order goes out with the next answer, and its loss is on record by then.
      const atArrival: unknown[] = [];
      host.onStopOrder = () => atArrival.push(stopRecord(again, sandboxRuntimeId));
      host.reports = true;
      await expect.poll(() => atArrival.length, PATIENCE).toBeGreaterThan(0);
      expect(atArrival[0]).toEqual({ ...decided, lifecycleState: 'lost' });
      await released(again);
      expect(ordersFor(host, sandboxRuntimeId)).toEqual([decided.stopRequestId]);
      expect(host.failure).toBeUndefined();
    }, 120_000);

    it('stays lost under the first request and its deadline when the Host may already have that request', async () => {
      // A-FLT-50, A-FLT-53, A-FLT-54
      const { core, host } = await files.filesWithoutStop(seed);
      const sandboxId = host.turns[0]!.place.spec.incarnationId as string;
      const stopping = await recordAtOrder(core, host, sandboxId);
      expect(stopping).toEqual({
        lifecycleState: 'closing',
        stopRequestId: ordersFor(host, sandboxId)[0],
        stopDeadlineAt: expect.any(String),
      });
      await expectRecordedOrders(core, host, sandboxId, 2_000);
      await host.disconnect();
      const lost = await giveUpAndReturn(core, host, sandboxId);
      expect(lost).toEqual({ ...stopping, lifecycleState: 'lost' });
      await expectRecordedOrders(core, host, sandboxId, 2_000);

      // Core may repeat this one order. No time gives the place back or brings another request or deadline.
      const isPastDeadline = () => Date.now() > Date.parse(stopping.stopDeadlineAt!) + 3_000;
      for (;;) {
        expect(stopRecord(core, sandboxId)).toEqual(lost);
        if (isPastDeadline()) break;
        await pause(500);
      }
      expect(await heldSandboxes(core)).toMatchObject([
        { state: { lifecycleState: 'lost', physicalEpochRelation: 'same' } },
      ]);
      expect(ordersFor(host, sandboxId)).toEqual([stopping.stopRequestId]);

      host.stops = true;
      await released(core);
      expect(stopRecord(core, sandboxId)).toEqual({ ...lost, lifecycleState: 'stopped' });
      expect(host.failure).toBeUndefined();
    }, 300_000);

    it('keeps its place when it still waited for room, gets no order, and never starts', async () => {
      // A-FLT-50, A-FLT-54: that it waits proves neither that it is there nor that it is gone.
      const { core, host } = await openWorkers(seed);
      const { workspaceId, owner } = seed.team;
      host.room = 'full';
      await startTask(core, workspaceId, owner);
      await expect.poll(() => host.waiting, PATIENCE).toBe(1);
      const [held] = await heldSandboxes(core);
      const { sandboxRuntimeId } = held!.target;
      await host.disconnect();
      const lost = await giveUpAndReturn(core, host, sandboxRuntimeId);
      expect(lost).toMatchObject({ stopRequestId: null, stopDeadlineAt: null });

      host.room = 'free';
      for (let look = 0; look < 50; look += 1) {
        expect(host.stopOrders).toEqual([]);
        expect(stopRecord(core, sandboxRuntimeId)).toEqual(lost);
        await pause(100);
      }
      expect(await heldSandboxes(core)).toHaveLength(1);
      expect(host.reported).not.toContain('sandbox attempting');
      expect(host.failure).toBeUndefined();
    }, 180_000);
  });
});
