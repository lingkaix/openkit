// openkit-test-platform: posix
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mutateNanoHostDesiredObjectsOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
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
  completeTurn,
  endOfTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import * as files from '../test-support/worker-files.js';
import { crash, PATIENCE, restart, type WorkWithFiles } from '../test-support/worker-files.js';
import { shutdownAllCoreStorageClients, shutdownCoreStorageClient } from './core-write-entry.js';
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
    const { sandboxRuntimeId, runtimeTargetId: targetId } = sandbox;
    await mutateExecutionSandboxLifecycleOffMain(core.dataRoot, {
      ...{ kind: 'begin-stop', sandboxRuntimeId, stopRequestId: 'a'.repeat(64) },
      stopDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(await heldBy(work)).toMatchObject({ lifecycleState: 'closing', desiredWant: 'run' });

    const known = (await readNanoHostRuntimeTargetOffMain(core.dataRoot, targetId))!;
    const { identityId, deploymentId, connectionGeneration } = known;
    const physicalEpoch = known.physicalEpoch!;
    const receiptStoreId = known.receiptStoreId!;
    // A late report that this Sandbox is ready does not open it again.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(core.dataRoot, {
        ...{ kind: 'sandbox-ready', sandboxRuntimeId, physicalEpoch, receiptStoreId },
        createRequestId: work.host.turns[0]!.place.spec.createRequestId,
      })
    ).rejects.toThrow('Lifecycle state precondition failed.');
    const answer = await mutateNanoHostDesiredObjectsOffMain(core.dataRoot, {
      mutation: {
        ...{ kind: 'apply-sync', targetId },
        inventory: {
          schemaVersion: 1,
          session: { physicalEpoch, connectionGeneration, receiptStoreId },
          ...{ appliedRevision: 0, seq: 1_000_000 },
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [
            { id: sandboxRuntimeId, kind: 'sandbox', phase: 'running', attempt: 1, facts: {} },
          ],
        },
        observer: { identityId, deploymentId, receiptStoreId },
      },
      pinnedReady: {
        ...{ deploymentId, identityId, targetId, physicalEpoch, connectionGeneration },
        ...{ receiptStoreId, connectionId: `gen:${connectionGeneration}` },
      },
    });
    if (answer.kind !== 'apply-sync') throw new Error(`Core answered with ${answer.kind}.`);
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
      const initialDesired = host.desiredObjects.find(({ id }) => id === priorSandboxId);
      expect(initialDesired).toMatchObject({
        id: priorSandboxId,
        want: 'absent',
        spec: { deleteRequestId: initialSandbox.stopRequestId },
      });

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
      expect(host.desiredObjects.some(({ id }) => id === priorSandboxId)).toBe(true);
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

    const readStopRecord = (running: Core) =>
      inPlaces(
        running,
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

    const beforeRestart = readStopRecord(core);
    expect(beforeRestart.lifecycleState).toBe('closing');
    expect(beforeRestart.stopRequestId).toEqual(expect.any(String));
    expect(beforeRestart.stopDeadlineAt).toEqual(expect.any(String));

    await core.stop();
    await host.disconnect();
    const again = await restart(core);
    await host.connect();
    await expect
      .poll(() => {
        const entry = host.desiredObjects.find(({ id }) => id === priorSandboxId);
        return entry?.kind === 'sandbox' ? entry.spec.deleteRequestId : null;
      }, PATIENCE)
      .toBe(beforeRestart.stopRequestId);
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
});
