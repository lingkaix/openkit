// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HOST_SILENCE_MS } from '../hosts/nanohost-calls.js';
import {
  type Core,
  disposeCores,
  fixtureRoot,
  MOVABLE_CLOCK,
  ok,
  type Person,
  type Reply,
  stopCores,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  CANCELLED,
  completeTurn,
  endOfTask,
  holdAnswer,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  readTask,
  restart,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  crash,
  fileRecords,
  heldSandboxes,
  PATIENCE,
  released,
} from '../test-support/worker-files.js';
import { openWorkersWithSecret, storeSecret } from '../test-support/worker-secret.js';

/*
 * Archiving a Workspace asks each Worker that runs there to end, and no other Worker. It ends collection
 * at once instead of retrying writes that an Archiving Workspace refuses, stops the Sandbox, commits W5,
 * keeps the files on the Host, and lets the next Task after unarchive bring them.
 * Anchors: W4 and A2 (docs/core/lifecycle-contract.json), A-SBX-32 (docs/core/sandbox.md),
 * A-STO-26, A-STO-57 (docs/core/storage.md),
 * A-RUN-21 (docs/core/runtime-model.md), A-FLT-50, A-FLT-57 (docs/core/fault-tolerance.md).
 */

/** Explicit hang bound far below COLLECT_MS (300s) so a hang fails as a hang, not a test timeout. */
const ARCHIVE_FINISH_LIMIT_MS = 15_000;

const simpleDiff = (filePath: string, line: string): Buffer =>
  Buffer.from(
    `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..${'1'.repeat(40)}\n--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1 @@\n+${line}\n`,
    'utf8'
  );

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterEach(async () => {
  await stopCores();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function workspaceStatusOf(
  core: Core,
  workspaceId: string,
  session: Person['session']
): Promise<string | undefined> {
  const { items } = ok(await core.call('workspace.list', {}, session));
  const found = (
    items as Array<{
      readonly workspace: { readonly id: string; readonly status?: string };
    }>
  ).find((entry) => entry.workspace.id === workspaceId);
  return found?.workspace.status;
}

/** Confirms cascade impact and commits W4 (Archiving) for a Workspace with running work. */
async function confirmArchiveStart(
  core: Core,
  workspaceId: string,
  session: Person['session']
): Promise<Reply & { readonly requestId: string }> {
  const unconfirmed = await core.call('workspace.archive', { workspaceId }, session, randomUUID());
  expect(unconfirmed.status).toBe(409);
  expect(unconfirmed.body.code).toBe('cascade_confirmation_required');
  const confirmCascadeDigest = (unconfirmed.body.details as { readonly confirmationDigest: string })
    .confirmationDigest;
  const requestId = randomUUID();
  const started = await core.call(
    'workspace.archive',
    { workspaceId, confirmCascadeDigest },
    session,
    requestId
  );
  return { ...started, requestId };
}

/** Keeps Core from storing that the attempt of a Worker is closed, until the case lets it go. */
async function holdAttemptClose() {
  const directory = await fixtureRoot();
  const gate = join(directory, 'closing');
  const held = join(directory, 'held');
  await writeFile(gate, '');
  const source = `import { existsSync, writeFileSync } from 'node:fs';
    import { isMainThread, Worker } from 'node:worker_threads';
    if (isMainThread) {
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (request, ...rest) {
        const pass = () => {
          if (existsSync(${JSON.stringify(gate)})) setTimeout(pass, 20);
          else send.call(this, request, ...rest);
        };
        if (request?.op !== 'execution.turn.attempt-update' || !request.payload.kind.startsWith('close')) {
          return send.call(this, request, ...rest);
        }
        if (existsSync(${JSON.stringify(gate)})) writeFileSync(${JSON.stringify(held)}, '');
        pass();
      };
    }`;
  return {
    env: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(source)}` },
    isHeld: () => existsSync(held),
    letGo: () => rm(gate),
  };
}

/** Waits for W5 (`archived`) and zero held Sandboxes within `limitMs`, failing loudly on hang. */
async function waitArchivedAndReleased(
  core: Core,
  workspaceId: string,
  session: Person['session'],
  limitMs = ARCHIVE_FINISH_LIMIT_MS
): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    const status = await workspaceStatusOf(core, workspaceId, session);
    const held = (await heldSandboxes(core, seed)).filter(
      (item) => item.workspaceId === workspaceId || item.scope?.workspaceId === workspaceId
    );
    if (status === 'archived' && held.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const finalStatus = await workspaceStatusOf(core, workspaceId, session);
  const finalHeld = await heldSandboxes(core, seed);
  throw new Error(
    `Archive hung past ${limitMs}ms (far below COLLECT_MS): workspaceStatus=${String(finalStatus)}, heldSandboxes=${finalHeld.length}`
  );
}

type Asked = Pick<WorkerTurn['lineage'], 'launchId' | 'turnId'>;
const byTurn = (asked: readonly Asked[]) =>
  asked
    .map(({ launchId, turnId }) => ({ launchId, turnId }))
    .sort((left, right) => left.turnId.localeCompare(right.turnId));

const commandsOf = (host: OutsideHost, wanted: string) =>
  byTurn(
    host.commands
      .filter(({ operation }) => operation === wanted)
      .map(({ body: { launchId, turnId } }) => ({
        launchId: String(launchId),
        turnId: String(turnId),
      }))
  );

/** The Workers that Core asked to end, each with its Turn. */
const askedToEnd = (host: OutsideHost) => commandsOf(host, 'turn.interrupt');

const these = (...workers: readonly WorkerTurn[]) => byTurn(workers.map(({ lineage }) => lineage));

/** Shorter than the 30 seconds after which Core ends a cancelled Turn without its Worker. */
const ASKED = { timeout: ARCHIVE_FINISH_LIMIT_MS, interval: 100 };

/** A Worker that works until Core asks it to end. */
const worksUntilAsked =
  (host: OutsideHost) =>
  async (turn: WorkerTurn): Promise<void> => {
    await expect.poll(() => askedToEnd(host), ASKED).toContainEqual(these(turn)[0]);
    expect((await turn.finish(CANCELLED)).status).toBe(200);
  };

const notTaken = ({ turnId }: WorkerTask) => ({
  action: 'files.capture.unavailable',
  outcome: 'failed',
  turnId,
  hasChanges: false,
});

const taken = ({ turnId }: WorkerTask) => ({
  action: 'files.capture.published',
  outcome: 'succeeded',
  turnId,
  hasChanges: true,
});

describe('archiving a Workspace with a live Worker ends its Sandbox at once', () => {
  it('finishes W5 without retrying collection, shows why files were not taken, and brings them on the next Task after unarchive', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const savedPatch = simpleDiff('archive-live-work.txt', 'changed before archive');

    let finishWorker = () => {};
    const waitToFinish = new Promise<void>((resolve) => {
      finishWorker = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      host.leave(turn, savedPatch);
      await waitToFinish;
      expect((await turn.finish(CANCELLED)).status).toBe(200);
    };

    const first = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, first);

    let captureAttemptsAfterArchive = 0;
    host.collected = (mode) => {
      if (mode === 'capture') captureAttemptsAfterArchive += 1;
      return undefined;
    };

    expect(askedToEnd(host)).toEqual([]);
    host.stops = false;
    await confirmArchiveStart(core, workspaceId, owner.session);
    // This Worker works until Core asks it to end.
    await expect.poll(() => askedToEnd(host), ASKED).toEqual(these(worker));
    expect(await workspaceStatusOf(core, workspaceId, owner.session)).not.toBe('archived');
    finishWorker();

    // The end of the Worker is not yet the proof that its Sandbox stopped.
    await expect
      .poll(async () => (await heldSandboxes(core, seed))[0]?.state.lifecycleState, PATIENCE)
      .toBe('closing');
    expect(await workspaceStatusOf(core, workspaceId, owner.session)).not.toBe('archived');
    host.stops = true;

    // Must stop the Sandbox and commit W5 well below COLLECT_MS (300s) with zero capture retries.
    await waitArchivedAndReleased(core, workspaceId, owner.session);
    expect(captureAttemptsAfterArchive).toBe(0);
    expect(await heldSandboxes(core, seed)).toHaveLength(0);

    // Unarchive the Workspace and inspect the stopped Task: person sees files were not taken and next Task brings them.
    expect(
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('active');
    const stoppedTurn = await readTask(core, first, owner);
    expect(stoppedTurn.status).toBe('cancelled');

    const stoppedChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: first.threadId, turnId: first.turnId },
        owner.session
      )
    );
    expect(stoppedChanges).toMatchObject({
      status: 'unavailable',
      unavailableCause: 'files_not_stored',
    });
    expect(await fileRecords(core, seed)).toEqual([notTaken(first)]);

    // Next Task in the same Thread makes no new file edits; the earlier changed file comes through cleanly.
    host.collected = () => undefined;
    host.worker = async (turn) => {
      await completeTurn(turn);
    };
    const next: WorkerTask = {
      workspaceId,
      threadId: first.threadId,
      turnId: ok(
        await core.call(
          'task.start',
          { workspaceId, threadId: first.threadId, input: 'Continue after unarchive.' },
          owner.session
        )
      ).turn.id as string,
    };
    expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
    await released(core, seed);

    const nextChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: next.threadId, turnId: next.turnId },
        owner.session
      )
    );
    expect(nextChanges.status).toBe('changed');
    expect(nextChanges.changedPaths).toEqual([
      expect.objectContaining({ path: 'archive-live-work.txt', status: 'added' }),
    ]);
    expect(await fileRecords(core, seed)).toEqual([notTaken(first), taken(next)]);
  }, 120_000);

  it('finishes an already-hanging Archiving Workspace automatically on Core startup without a person', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const savedPatch = simpleDiff('stuck-archive.txt', 'left before upgrade');

    // Leave a Sandbox held with uncollected files (as an earlier Core stuck in Archiving would).
    host.worker = async (turn) => {
      host.leave(turn, savedPatch);
      await completeTurn(turn);
    };
    host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
    const first = await startTask(core, workspaceId, owner);
    await endOfTask(core, host, first, owner);
    expect(await heldSandboxes(core, seed)).toHaveLength(1);

    // Prevent the Sandbox stop before committing W4 so Core crashes mid-Archiving.
    host.stops = false;
    const archiveReply = await core.call(
      'workspace.archive',
      { workspaceId },
      owner.session,
      randomUUID()
    );
    expect(ok(archiveReply).state).toBe('archiving');
    expect(await workspaceStatusOf(core, workspaceId, owner.session)).toBe('active');

    await crash({ core, host });

    // Updated Core starts on the already-Archiving state with Host back: finishes W5 by itself without any caller.
    host.stops = true;
    host.collected = () => undefined;
    const again = await restart(core);
    await host.connect();

    await waitArchivedAndReleased(again, workspaceId, owner.session);
    expect(
      ok(await again.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID()))
        .state
    ).toBe('active');
    const stoppedTurn = await readTask(again, first, owner);
    expect(stoppedTurn.error?.message).toMatch(/next Task of the Thread brings them/i);
    expect(
      ok(
        await again.call(
          'sync.turn-changes',
          { workspaceId, threadId: first.threadId, turnId: first.turnId },
          owner.session
        )
      )
    ).toMatchObject({
      status: 'unavailable',
      unavailableCause: 'files_not_stored',
    });
    expect(await fileRecords(again, seed)).toEqual([notTaken(first)]);

    host.worker = async (turn) => {
      await completeTurn(turn);
    };
    const next: WorkerTask = {
      workspaceId,
      threadId: first.threadId,
      turnId: ok(
        await again.call(
          'task.start',
          { workspaceId, threadId: first.threadId, input: 'Bring earlier files after restart.' },
          owner.session
        )
      ).turn.id as string,
    };
    expect((await endOfTask(again, host, next, owner)).status).toBe('completed');
    await released(again, seed);
    const nextChanges = ok(
      await again.call(
        'sync.turn-changes',
        { workspaceId, threadId: next.threadId, turnId: next.turnId },
        owner.session
      )
    );
    expect(nextChanges.changedPaths).toEqual([
      expect.objectContaining({ path: 'stuck-archive.txt', status: 'added' }),
    ]);
  }, 120_000);

  it('never writes unavailable before the Sandbox is proved stopped when a Host transfer is in flight, and finishes cleanly once stop is proved', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const savedPatch = simpleDiff('inflight-transfer.txt', 'still being read by host');

    let begin = () => {};
    const mayWork = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let workerFinished = false;
    host.worker = async (turn) => {
      await mayWork;
      host.leave(turn, savedPatch);
      await completeTurn(turn);
      workerFinished = true;
    };
    const first = await startTask(core, workspaceId, owner);
    await workerTurn(host, first);
    host.reads = false;
    host.stops = false;
    begin();
    await expect.poll(() => workerFinished, PATIENCE).toBe(true);
    await expect
      .poll(async () => (await heldSandboxes(core, seed))[0]?.state.lifecycleState, PATIENCE)
      .toBe('open');
    // Allow Core to dispatch the open capture transfer to the Host before archiving.
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Commit W4 while the Host collect transfer is open and unanswered.
    const archiveReply = await confirmArchiveStart(core, workspaceId, owner.session);
    const archiveRequestId = archiveReply.requestId;
    expect(ok(archiveReply).state).toBe('archiving');

    // Restart Core while the open capture transfer is still unanswered and stops are blocked so
    // reconciliation enters settle() with workspaceLifecycleState='archiving' and an open transfer.
    await crash({ core, host });
    const again = await restart(core);
    await host.connect();
    await expect
      .poll(async () => (await heldSandboxes(again, seed))[0]?.state.lifecycleState, PATIENCE)
      .toBe('closing');

    // While Sandbox stop is not proved, Core MUST NOT record files as unavailable yet.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await fileRecords(again, seed)).toEqual([]);
    expect(await heldSandboxes(again, seed)).toHaveLength(1);
    const replayWhileOpen = await again.call(
      'workspace.archive',
      { workspaceId },
      owner.session,
      archiveRequestId
    );
    expect(ok(replayWhileOpen).state).toBe('archiving');

    // Once the Host proves the Sandbox stopped, Core records unavailable, commits W5, and next Task brings the files.
    host.stops = true;
    await waitArchivedAndReleased(again, workspaceId, owner.session);
    expect(await fileRecords(again, seed)).toEqual([notTaken(first)]);

    expect(
      ok(await again.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID()))
        .state
    ).toBe('active');
    host.reads = true;
    host.worker = async (turn) => {
      await completeTurn(turn);
    };
    const next: WorkerTask = {
      workspaceId,
      threadId: first.threadId,
      turnId: ok(
        await again.call(
          'task.start',
          { workspaceId, threadId: first.threadId, input: 'Collect after inflight archive.' },
          owner.session
        )
      ).turn.id as string,
    };
    expect((await endOfTask(again, host, next, owner)).status).toBe('completed');
    await released(again, seed);
    const nextChanges = ok(
      await again.call(
        'sync.turn-changes',
        { workspaceId, threadId: next.threadId, turnId: next.turnId },
        owner.session
      )
    );
    expect(nextChanges.changedPaths).toEqual([
      expect.objectContaining({ path: 'inflight-transfer.txt', status: 'added' }),
    ]);
  }, 120_000);

  it('waits visibly when the Host is away during Archiving, and finishes when the Host returns', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const savedPatch = simpleDiff('host-away-archive.txt', 'kept while host away');

    host.worker = async (turn) => {
      host.leave(turn, savedPatch);
      await completeTurn(turn);
    };
    host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
    const first = await startTask(core, workspaceId, owner);
    await endOfTask(core, host, first, owner);
    expect(await heldSandboxes(core, seed)).toHaveLength(1);

    await host.disconnect();
    const archiveRequestId = randomUUID();
    const archiveReply = await core.call(
      'workspace.archive',
      { workspaceId },
      owner.session,
      archiveRequestId
    );
    expect(ok(archiveReply).state).toBe('archiving');

    // While Host is away, the stop cannot be proved so the Workspace stays visibly archiving.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const replayWhileAway = await core.call(
      'workspace.archive',
      { workspaceId },
      owner.session,
      archiveRequestId
    );
    expect(ok(replayWhileAway).state).toBe('archiving');
    const heldWhileAway = await heldSandboxes(core, seed);
    expect(heldWhileAway).toHaveLength(1);
    expect(heldWhileAway[0]?.state?.lifecycleState).toMatch(/^(open|closing)$/);

    // Host returns -> Sandbox stops -> W5 commits -> unarchive + next Task brings the files.
    host.collected = () => undefined;
    await host.connect();
    await waitArchivedAndReleased(core, workspaceId, owner.session);
    expect(
      ok(await core.call('workspace.archive', { workspaceId }, owner.session, archiveRequestId))
        .state
    ).toBe('archived');
    expect(await fileRecords(core, seed)).toEqual([notTaken(first)]);

    expect(
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('active');
    host.worker = async (turn) => {
      await completeTurn(turn);
    };
    const next: WorkerTask = {
      workspaceId,
      threadId: first.threadId,
      turnId: ok(
        await core.call(
          'task.start',
          { workspaceId, threadId: first.threadId, input: 'Collect after host return.' },
          owner.session
        )
      ).turn.id as string,
    };
    expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
    await released(core, seed);
    const nextChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: next.threadId, turnId: next.turnId },
        owner.session
      )
    );
    expect(nextChanges.changedPaths).toEqual([
      expect.objectContaining({ path: 'host-away-archive.txt', status: 'added' }),
    ]);
  }, 120_000);

  it('ends in a normal result when an archive is taken back (W9) in the middle', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const savedPatch = simpleDiff('w9-cancel-archive.txt', 'survived w9');

    let begin = () => {};
    const mayWork = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let workerFinished = false;
    host.worker = async (turn) => {
      await mayWork;
      host.leave(turn, savedPatch);
      await completeTurn(turn);
      workerFinished = true;
    };
    const first = await startTask(core, workspaceId, owner);
    await workerTurn(host, first);
    host.reads = false;
    host.stops = false;
    begin();
    await expect.poll(() => workerFinished, PATIENCE).toBe(true);
    await expect
      .poll(async () => (await heldSandboxes(core, seed))[0]?.state.lifecycleState, PATIENCE)
      .toBe('open');
    await new Promise((resolve) => setTimeout(resolve, 500));

    const archiveReply = await confirmArchiveStart(core, workspaceId, owner.session);
    expect(ok(archiveReply).state).toBe('archiving');

    // Take the archive back (W9) while the Sandbox is still held, then release the Host.
    expect(
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('active');
    host.stops = true;
    host.reads = true;
    await released(core, seed);

    const records = await fileRecords(core, seed);
    expect(records).toHaveLength(1);
    if (records[0]?.action === 'files.capture.published') {
      const changes = ok(
        await core.call(
          'sync.turn-changes',
          { workspaceId, threadId: first.threadId, turnId: first.turnId },
          owner.session
        )
      );
      expect(changes.changedPaths).toEqual([
        expect.objectContaining({ path: 'w9-cancel-archive.txt', status: 'added' }),
      ]);
    } else {
      expect(records).toEqual([notTaken(first)]);
      host.worker = async (turn) => {
        await completeTurn(turn);
      };
      const next: WorkerTask = {
        workspaceId,
        threadId: first.threadId,
        turnId: ok(
          await core.call(
            'task.start',
            { workspaceId, threadId: first.threadId, input: 'Collect after W9.' },
            owner.session
          )
        ).turn.id as string,
      };
      expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
      await released(core, seed);
      const nextChanges = ok(
        await core.call(
          'sync.turn-changes',
          { workspaceId, threadId: next.threadId, turnId: next.turnId },
          owner.session
        )
      );
      expect(nextChanges.changedPaths).toEqual([
        expect.objectContaining({ path: 'w9-cancel-archive.txt', status: 'added' }),
      ]);
    }
  }, 120_000);

  it('opens no session for a Worker when the archive is confirmed while its Sandbox opens', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const { promise: asked, resolve: ask } = Promise.withResolvers<void>();
    let opens = false;
    host.mayOpenSandbox = () => {
      ask();
      return opens;
    };
    const task = await startTask(core, workspaceId, owner);
    await asked;

    await confirmArchiveStart(core, workspaceId, owner.session);
    opens = true;
    await waitArchivedAndReleased(core, workspaceId, owner.session);
    expect(host.commands.map(({ operation }) => operation)).toEqual([]);
    expect((await readTask(core, task, owner)).status).toBe('cancelled');
  }, 120_000);

  it('asks a Worker to end as soon as it answered its start, when the archive was confirmed before that answer', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const start = holdAnswer(host, 'turn.start');
    host.worker = worksUntilAsked(host);
    const task = await startTask(core, workspaceId, owner);
    await start.asked;

    await confirmArchiveStart(core, workspaceId, owner.session);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await workspaceStatusOf(core, workspaceId, owner.session)).not.toBe('archived');
    expect(await heldSandboxes(core, seed)).toHaveLength(1);
    start.letGo();

    const worker = await workerTurn(host, task);
    await expect.poll(() => askedToEnd(host), ASKED).toEqual(these(worker));
    await waitArchivedAndReleased(core, workspaceId, owner.session);
    expect((await readTask(core, task, owner)).status).toBe('cancelled');
  }, 120_000);

  it('answers archiving for a Workspace whose Task still waits for a Host, and archives it although no Host connects', async () => {
    const closing = await holdAttemptClose();
    const { core, host } = await openBeforeTheHost(seed, undefined, { env: closing.env });
    const { workspaceId, owner } = seed.team;
    const queued = await startTask(core, workspaceId, owner);
    // Core gives this reason only after it has prepared all that it can without a Host.
    await expect
      .poll(async () => (await readTask(core, queued, owner)).startWait?.reason, PATIENCE)
      .toBe('no_host_connected');

    // The Turn is cancelled at once. Its attempt is still open when Core answers.
    const answer = await confirmArchiveStart(core, workspaceId, owner.session);
    expect(ok(answer).state).toBe('archiving');
    await expect.poll(closing.isHeld, ASKED).toBe(true);
    expect((await readTask(core, queued, owner)).status).toBe('cancelled');
    expect(await workspaceStatusOf(core, workspaceId, owner.session)).not.toBe('archived');
    await closing.letGo();

    // One confirmation is enough: no Host connects, Core does not restart, and nobody asks again.
    await expect
      .poll(() => workspaceStatusOf(core, workspaceId, owner.session), ASKED)
      .toBe('archived');
    expect((await readTask(core, queued, owner)).status).toBe('cancelled');

    // The cancelled Task is over: it does not hold its Thread, and it does not start on a later Host.
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID()));
    const later = await startTask(core, workspaceId, owner, queued.threadId);
    await host.connect();
    expect((await endOfTask(core, host, later, owner)).status).toBe('completed');
    expect(commandsOf(host, 'turn.start').map(({ turnId }) => turnId)).toEqual([later.turnId]);
    await released(core, seed);
  }, 120_000);

  it('still ends the earlier Worker when the archive is taken back while the Host is away, and leaves a later Task alone', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    host.worker = worksUntilAsked(host);
    const earlier = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, earlier);
    host.worker = completeTurn;

    await host.disconnect();
    await confirmArchiveStart(core, workspaceId, owner.session);
    expect(
      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID())).state
    ).toBe('active');
    const later = await startTask(core, workspaceId, owner);

    await host.connect();
    await expect.poll(() => askedToEnd(host), ASKED).toEqual(these(worker));
    expect((await endOfTask(core, host, later, owner)).status).toBe('completed');
    expect((await readTask(core, earlier, owner)).status).toBe('cancelled');
    expect(askedToEnd(host)).toEqual(these(worker));
    await released(core, seed);
  }, 120_000);

  it('keeps normal turn.interrupt collection and another Workspace on the same Host untouched', async () => {
    seed.needHost();
    const { core, host } = await openBeforeTheHost(seed);
    host.capacity = 3;
    await host.connect();
    const { workspaceId, owner, member } = seed.team;
    const cancelPatch = simpleDiff('normal-cancel.txt', 'collected on normal cancel');
    const otherPatch = simpleDiff('other-workspace.txt', 'untouched by sibling archive');

    // 1. Normal Cancel on an active Workspace still collects changed files as before.
    let finishCancel = () => {};
    const waitCancel = new Promise<void>((resolve) => {
      finishCancel = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      host.leave(turn, cancelPatch);
      await waitCancel;
      expect((await turn.finish(CANCELLED)).status).toBe(200);
    };
    const cancelled = await startTask(core, workspaceId, owner);
    const cancelledWorker = await workerTurn(host, cancelled);
    ok(
      await core.call(
        'turn.interrupt',
        { workspaceId, threadId: cancelled.threadId, turnId: cancelled.turnId },
        owner.session
      )
    );
    finishCancel();
    expect((await endOfTask(core, host, cancelled, owner)).status).toBe('interrupted');
    await released(core, seed);
    const cancelChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: cancelled.threadId, turnId: cancelled.turnId },
        owner.session
      )
    );
    expect(cancelChanges.changedPaths).toEqual([
      expect.objectContaining({ path: 'normal-cancel.txt', status: 'added' }),
    ]);

    // 2. Another member's Worker in a second Workspace on the same Host is untouched when workspaceId archives.
    const otherWsId = ok(
      await core.call(
        'workspace.create',
        { name: 'Sibling Workspace on Same Host' },
        member.session,
        randomUUID()
      )
    ).id as string;

    let finishFirstWs = () => {};
    const waitFirstWs = new Promise<void>((resolve) => {
      finishFirstWs = resolve;
    });
    let finishOtherWs = () => {};
    const waitOtherWs = new Promise<void>((resolve) => {
      finishOtherWs = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      if (turn.lineage.workspaceId === otherWsId) {
        host.leave(turn, otherPatch);
        await waitOtherWs;
        expect((await turn.finish({ status: 'completed', stopReason: 'completed' })).status).toBe(
          200
        );
      } else {
        host.leave(turn, simpleDiff('first-ws-archiving.txt', 'archived'));
        await waitFirstWs;
        expect((await turn.finish(CANCELLED)).status).toBe(200);
      }
    };

    const otherTask = await startTask(core, otherWsId, member);
    await workerTurn(host, otherTask);
    const firstWsTask = await startTask(core, workspaceId, owner);
    const firstWsWorker = await workerTurn(host, firstWsTask);
    const secondTask = await startTask(core, workspaceId, owner);
    const secondWorker = await workerTurn(host, secondTask);

    // For the other Workspace, one request has no confirmation and one confirms something else. Both are refused.
    for (const confirmation of [{}, { confirmCascadeDigest: `sha256:${'0'.repeat(64)}` }])
      expect(
        await core.call(
          'workspace.archive',
          { workspaceId: otherWsId, ...confirmation },
          member.session,
          randomUUID()
        )
      ).toMatchObject({ status: 409, body: { code: 'cascade_confirmation_required' } });

    await confirmArchiveStart(core, workspaceId, owner.session);
    const onlyTheirs = these(cancelledWorker, firstWsWorker, secondWorker);
    await expect.poll(() => askedToEnd(host), ASKED).toEqual(onlyTheirs);
    finishFirstWs();
    await waitArchivedAndReleased(core, workspaceId, owner.session);
    expect(askedToEnd(host)).toEqual(onlyTheirs);

    // Sibling Workspace is still active and its Worker finishes and collects its files cleanly.
    expect(await workspaceStatusOf(core, otherWsId, member.session)).toBe('active');
    finishOtherWs();
    expect((await endOfTask(core, host, otherTask, member)).status).toBe('completed');
    expect(askedToEnd(host)).toEqual(onlyTheirs);
    const otherChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId: otherWsId, threadId: otherTask.threadId, turnId: otherTask.turnId },
        member.session
      )
    );
    expect(otherChanges.changedPaths).toEqual([
      expect.objectContaining({ path: 'other-workspace.txt', status: 'added' }),
    ]);
    await released(core, seed);
  }, 120_000);
});

describe('archiving a Workspace whose Host an administrator gave up for good', () => {
  const hostId = 'stand-in-host';
  let withSecret: Awaited<ReturnType<typeof storeSecret>>;
  /** The credential of the Host as each case finds it. The decision removes it. */
  let credentials: string;

  beforeAll(async () => {
    withSecret = await storeSecret(seed, 'synthetic-value-of-a-lost-machine');
    credentials = join(await fixtureRoot(), 'credentials');
    await cp(seed.place.slots, credentials, { recursive: true });
  });

  afterEach(async () => {
    await rm(seed.place.slots, { recursive: true, force: true });
    await cp(credentials, seed.place.slots, { recursive: true });
  });

  /** The administrator says that the machine cannot run again, and Core frees its Sandbox. */
  async function giveUpHost(core: Core): Promise<void> {
    const { workspaceId, owner } = seed.team;
    const { session } = seed.team.administrator;
    const read = async () => ok(await core.call('nanohost.fence-read', { hostId }, session));
    await core.passTime(61_000);
    await expect
      .poll(async () => {
        const { refusal } = await read();
        // Core can see the end of a connection only after a first jump, and it counts as a sign of the Host.
        if (refusal) await core.passTime(HOST_SILENCE_MS);
        return refusal;
      }, PATIENCE)
      .toBeNull();
    const { expectedRevision } = await read();
    // A Host that is only away proves nothing, however long it is silent: an archive still waits.
    expect(await workspaceStatusOf(core, workspaceId, owner.session)).toBe('active');
    const decision = { hostId, expectedRevision, machineCannotRunAgain: true };
    expect(ok(await core.call('nanohost.fence', decision, session))).toMatchObject({
      ended: { sandboxes: 1 },
    });
    await expect
      .poll(async () => {
        const { length } = await heldSandboxes(core, seed);
        if (length > 0) await core.passTime(61_000);
        return length;
      }, PATIENCE)
      .toBe(0);
  }

  it.each(['before', 'after'] as const)(
    'finishes, and deletes the Workspace, without a claim that the Worker stopped: the decision came %s the archive',
    async (decided) => {
      // A-VLT-22, W5, W8
      const { workspaceId, owner, administrator } = seed.team;
      const opened = await openWorkersWithSecret(seed, withSecret);
      const { host } = opened;
      await host.disconnect();
      await opened.core.stop();
      const core = await restart(opened.core, MOVABLE_CLOCK);
      await host.connect();
      host.worker = (turn) => turn.start();
      await workerTurn(host, await startTask(core, workspaceId, owner));
      await host.disconnect();

      /** What people read about the end of the Worker that had the secret. */
      const endOfWorker = async () => {
        const uses = ok(
          await core.call('vault.use-list', { workspaceId }, administrator.session)
        ).vaultUseRecords;
        return uses.map(({ holderEndedAt, holderEndProof }: Record<string, unknown>) => ({
          holderEndedAt,
          holderEndProof,
        }));
      };
      const unknown = [{ holderEndedAt: null, holderEndProof: null }];
      const status = () => workspaceStatusOf(core, workspaceId, owner.session);

      if (decided === 'after') await confirmArchiveStart(core, workspaceId, owner.session);
      await giveUpHost(core);
      if (decided === 'before')
        ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      await expect
        .poll(async () => {
          // An archive that has to wait goes on at its next attempt, and the pauses between them grow.
          if ((await status()) !== 'archived') await core.passTime(61_000);
          return status();
        }, PATIENCE)
        .toBe('archived');

      expect(await endOfWorker()).toEqual(unknown);
      const { auditEvents } = ok(
        await core.call('audit.workspace-list', { workspaceId, limit: 100 }, administrator.session)
      );
      expect(auditEvents.map(({ action }: { action: string }) => action)).not.toContain(
        'vault.holders-stopped'
      );

      const { items } = ok(await core.call('workspace.list', {}, owner.session));
      const { registryRevision } = items.find(
        ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId
      );
      const deletion = {
        workspaceId,
        expectedRegistryRevision: registryRevision,
        confirmation: `permanently-delete-workspace:${workspaceId}:${registryRevision}`,
      };
      ok(await core.call('workspace.delete', deletion, owner.session));
      await expect.poll(status, PATIENCE).toBeUndefined();
    },
    180_000
  );
});
