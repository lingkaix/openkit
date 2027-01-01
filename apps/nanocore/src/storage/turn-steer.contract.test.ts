// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { globSync } from 'node:fs';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  openHistoryReaderInTx,
  readItemInTx,
  readSteerMembersInTx,
} from '../history/history-tx.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  removeMember,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  endOfTask,
  type HarnessAnswer,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  wordsOf,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator } from '../test-support/stored-credentials.js';
import { withReadOnlyTxInWorker } from './migrate.js';

let provider: ModelProvider;
let seed: WorkerSeed;
let core: Core;
let host: OutsideHost;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  ({ core, host } = await openWorkers(seed));
  host.worker = (turn) => turn.start();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const TAKEN = { status: 200, body: { delivery: 'accepted' } };
const refusedAs = (code: string, status = 409) => ({ status, body: { code } });

/** A Task whose Worker runs and does nothing until the case tells it to. */
async function runningTask(): Promise<WorkerTask> {
  const { workspaceId, owner } = seed.team;
  const task = await startTask(core, workspaceId, owner);
  await workerTurn(host, task);
  await expect
    .poll(async () => (await readTask(core, task, owner)).status, { timeout: 20_000 })
    .toBe('running');
  return task;
}

function steer(
  task: WorkerTask,
  input: string,
  requestId: string = randomUUID(),
  person: Person = seed.team.owner
) {
  // Core waits up to 40 seconds for the Worker, which is longer than an ordinary call may take.
  return core.request(
    '/api/app/operations/task.steer',
    {
      signal: AbortSignal.timeout(75_000),
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
      body: JSON.stringify({ ...task, input }),
    },
    person.session
  );
}

/** The instructions that reached a Worker. */
const delivered = () =>
  host.commands
    .filter(({ operation }) => operation === 'turn.steer')
    .map(({ body }) => wordsOf(body.input));

/** Lets the Worker keep one instruction without an answer, by default the ordinary one, for a while. */
function holdInstruction(text: string, other?: HarnessAnswer): () => void {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  host.answer = ({ operation, body }) => {
    if (operation !== 'turn.steer' || wordsOf(body.input) !== text) return undefined;
    const { turnId, inputItemId, inputDigest } = body;
    return held.then(
      (): HarnessAnswer =>
        other ?? {
          disposition: 'succeeded',
          body: { state: 'accepted', turnId, inputItemId, inputDigest },
        }
    );
  };
  return release;
}

/** The command that carried an instruction. */
const carrierOf = (text: string): string =>
  host.commands.find(
    ({ operation, body }) => operation === 'turn.steer' && wordsOf(body.input) === text
  )!.operationId;

/** What the timeline of the Thread tells a reader about an instruction. */
async function shownState({ workspaceId, threadId }: WorkerTask, text: string) {
  const { runs } = ok(
    await core.call('thread.timeline', { workspaceId, threadId }, seed.team.owner.session)
  );
  type Shown = { detail: { value?: { text?: string } }; steer: unknown };
  const items = (runs as { narrative: Shown[] }[]).flatMap((run) => run.narrative);
  return items.find(({ detail }) => detail.value?.text === text)?.steer;
}

/** The running Worker as the composer of the Thread shows it. */
async function runningWorker({ workspaceId, threadId }: WorkerTask, person: Person) {
  const { targets } = ok(
    await core.call('conversation.targets', { workspaceId, threadId }, person.session)
  );
  return targets.find(({ kind }: { kind: string }) => kind === 'running-worker');
}

/** The file that holds the records of one Workspace. */
function databaseOf({ dataRoot }: Core, workspaceId: string): string {
  const files = globSync(`${dataRoot}/**/${workspaceId}/db/*.sqlite`);
  expect(files).toHaveLength(1);
  return files[0]!;
}

/*
 * The anchors are in docs/core/fault-tolerance.md. "Live steer" is the section of that name in
 * legacy:docs/specs/20260704-task_mode_worker_delegation.md, which still binds this operation.
 */

it('takes work and an instruction also from a program with a Token of the person', async () => {
  const { workspaceId, administrator } = seed.team;
  const program = await openOperator(core, administrator);
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Work', visibility: 'workspace' },
      program
    )
  );
  const work = { workspaceId, threadId, input: 'Do the work.', agentId: WORKER_AGENT };
  const { id: turnId } = ok(await core.call('turn.start', work, program));
  const task = { workspaceId, threadId, turnId };
  await workerTurn(host, task);
  const read = () => readTask(core, task, administrator);
  await expect.poll(async () => (await read()).status, { timeout: 20_000 }).toBe('running');
  expect((await read()).triggerActor).toMatchObject({
    kind: 'integration',
    responsibleUserId: administrator.userId,
  });
  const words = 'Use the walnut oil.';
  expect(
    await steer(task, words, randomUUID(), { ...administrator, session: program })
  ).toMatchObject(TAKEN);
  expect(delivered()).toContain(words);
  await core.call('turn.interrupt', task, administrator.session);
  await endOfTask(core, host, task, administrator);
});

it('takes an instruction only from a person who sees the Task and may run work in it', async () => {
  // Live steer: public operation and actors.
  const { outsider, owner, member } = seed.team;
  const task = await runningTask();
  const asked = delivered().length;
  const [hidden, missing] = [
    await steer(task, 'From outside', randomUUID(), outsider),
    await steer({ ...task, turnId: allocateEntityId('tu') }, 'To nobody'),
  ];
  expect([403, 404]).toContain(hidden.status);
  expect(missing.status).toBe(404);
  await restrictThread(core, task.workspaceId, owner, {
    target: task.threadId,
    readers: [owner, member],
    actions: ['thread.read'],
  });
  expect((await readTask(core, task, member)).status).toBe('running');
  expect(await steer(task, 'From a reader', randomUUID(), member)).toMatchObject(
    refusedAs('not_found', 404)
  );
  expect(delivered()).toHaveLength(asked);
  accepted(await (await workerTurn(host, task)).finish());
  await endOfTask(core, host, task, owner);
});

describe('one instruction on its way', () => {
  it('is shared by the same request, keeps every other one out, and gets its result before the Turn ends', async () => {
    // A-FLT-59, A-FLT-60; live steer: exact duplicate, different concurrent requests, stale target.
    const { owner } = seed.team;
    const task = await runningTask();
    expect(await runningWorker(task, owner)).toMatchObject({
      activeTurnId: task.turnId,
      steerAvailability: 'available',
      steerUnavailableReason: null,
    });

    const release = holdInstruction('Look at the tests');
    const requestId = randomUUID();
    const first = steer(task, 'Look at the tests', requestId);
    await expect.poll(delivered).toContain('Look at the tests');
    const repeat = steer(task, 'Look at the tests', requestId);
    expect(await steer(task, 'Look at the docs', requestId)).toMatchObject(
      refusedAs('idempotency_key_conflict')
    );
    expect(await steer(task, 'Look at the docs')).toMatchObject(refusedAs('steer_busy'));
    expect(await runningWorker(task, owner)).toMatchObject({
      steerAvailability: 'busy',
      steerUnavailableReason: 'steer_busy',
    });

    // The Worker ends its Turn while Core still waits for the answer to the instruction.
    const turn = await workerTurn(host, task);
    turn.say('The work is done.');
    accepted(await turn.finish());
    release();
    expect(await first).toMatchObject(TAKEN);
    expect(await repeat).toMatchObject(TAKEN);
    const { status, items } = await endOfTask(core, host, task, owner);
    expect(status).toBe('completed');
    expect(items).toContainEqual(
      expect.objectContaining({ type: 'user-message', text: 'Look at the tests' })
    );
    expect(delivered().filter((text) => text.startsWith('Look at'))).toEqual(['Look at the tests']);

    // The result outlives the Turn, and the ended Turn takes nothing new.
    expect(await steer(task, 'Look at the tests', requestId)).toMatchObject(TAKEN);
    expect(await steer(task, 'Too late')).toMatchObject(refusedAs('steer_target_stale'));
    expect(await runningWorker(task, owner)).toMatchObject({
      availability: 'available',
      activeTurnId: null,
      steerAvailability: 'unavailable',
    });
  });

  it('is refused when its person loses access before the Worker fetches it', async () => {
    // A-FLT-60; live steer: reconnect, and authorization revoked while pending.
    const { owner, member, workspaceId } = seed.team;
    const task = await runningTask();
    await host.disconnect();
    const requestId = randomUUID();
    const waiting = steer(task, 'From a former member', requestId, member);
    await expect
      .poll(async () => (await runningWorker(task, owner))?.steerAvailability)
      .toBe('busy');
    await removeMember(core, workspaceId, owner, member);
    await host.connect();
    expect(await waiting).toMatchObject(refusedAs('workspace_access_denied', 403));
    // The refusal is stored, the Worker never saw the text, and it takes the next instruction.
    const { items } = await readTask(core, task, owner);
    expect(items).toContainEqual(
      expect.objectContaining({ text: 'From a former member', status: 'failed' })
    );
    expect(await steer(task, 'From the owner')).toMatchObject(TAKEN);
    expect(delivered()).not.toContain('From a former member');
    accepted(await (await workerTurn(host, task)).finish());
    await endOfTask(core, host, task, owner);
  });

  it('keeps every other one out, and the Worker keeps its result, until Core has stored it', async () => {
    // A-FLT-59; live steer: the result is stored before the Worker may forget it.
    const { owner, workspaceId } = seed.team;
    const task = await runningTask();
    const release = holdInstruction('Result without a place');
    const requestId = randomUUID();
    const first = steer(task, 'Result without a place', requestId);
    await expect.poll(delivered).toContain('Result without a place');
    const storage = new Database(databaseOf(core, workspaceId));
    try {
      storage.exec('BEGIN IMMEDIATE');
      release();
      expect(await steer(task, 'Another one')).toMatchObject(refusedAs('steer_busy'));
      expect(await first).toMatchObject(refusedAs('steer_outcome_unknown'));
      // That answer could not be stored either, so nothing tells yet what became of it.
      expect(await steer(task, 'Another one')).toMatchObject(refusedAs('steer_busy'));
      expect(await steer(task, 'Result without a place', requestId)).toMatchObject(
        refusedAs('recovery_required')
      );
      expect(host.settled).not.toContain(carrierOf('Result without a place'));
    } finally {
      storage.close();
    }
    await expect
      .poll(() => steer(task, 'Result without a place', requestId), { timeout: 20_000 })
      .toMatchObject(TAKEN);
    await expect
      .poll(async () => (await runningWorker(task, owner))?.steerAvailability)
      .toBe('available');
    expect(await steer(task, 'Another one')).toMatchObject(TAKEN);
    expect(delivered().filter((text) => text === 'Result without a place')).toHaveLength(1);
    accepted(await (await workerTurn(host, task)).finish());
    await endOfTask(core, host, task, owner);
  }, 120_000);

  it('keeps the answer that it is unknown, and shows beside it what the Worker reported later', async () => {
    // A-FLT-60, A-FLT-75, A-PRT-103: the late report is stored before the Worker may forget it.
    const { owner, workspaceId } = seed.team;
    const task = await runningTask();
    const text = 'Refused too late';
    const release = holdInstruction(text, { disposition: 'refused', body: { reasonCode: 'busy' } });
    const requestId = randomUUID();
    const first = steer(task, text, requestId);
    await expect.poll(delivered).toContain(text);
    expect(await shownState(task, text)).toMatchObject({ requestId, state: 'sending' });
    const answer = refusedAs('steer_outcome_unknown');
    expect(await first).toMatchObject(answer);
    expect(await shownState(task, text)).toEqual({
      requestId,
      state: 'unknown',
      reason: 'steer_outcome_unknown',
    });

    // The report comes while nothing can be stored: the Worker keeps it and takes nothing else.
    const storage = new Database(databaseOf(core, workspaceId));
    try {
      storage.exec('BEGIN IMMEDIATE');
      release();
      await expect.poll(() => host.unstoredResults, { timeout: 20_000 }).toContain(carrierOf(text));
      expect(await steer(task, 'Another one')).toMatchObject(refusedAs('steer_busy'));
      expect(host.settled).not.toContain(carrierOf(text));
    } finally {
      storage.close();
    }
    await expect.poll(() => host.settled, { timeout: 30_000 }).toContain(carrierOf(text));
    expect(await shownState(task, text)).toMatchObject({
      state: 'unknown',
      lateReport: { state: 'not-delivered', reason: 'steer_busy' },
    });
    // The person keeps the first answer, and the Worker takes the next instruction.
    expect(await steer(task, text, requestId)).toMatchObject(answer);
    expect(await steer(task, 'Another one')).toMatchObject(TAKEN);
    expect(delivered().filter((sent) => sent === text)).toHaveLength(1);
    accepted(await (await workerTurn(host, task)).finish());
    await endOfTask(core, host, task, owner);
    expect(await steer(task, text, requestId)).toMatchObject(answer);
  }, 180_000);

  it('shows a report of an unknown outcome as late only when it came after the answer', async () => {
    // A-FLT-60, A-FLT-75, A-PRT-103
    const { owner } = seed.team;
    const task = await runningTask();
    const cannotTell: HarnessAnswer = {
      disposition: 'unknown',
      body: { reasonCode: 'outcome_unknown' },
    };
    const known = { state: 'unknown', reason: 'steer_outcome_unknown' };
    for (const [text, isLate] of [
      ['Unknown at once', false],
      ['Unknown too late', true],
    ] as const) {
      const release = holdInstruction(text, cannotTell);
      if (!isLate) release();
      const requestId = randomUUID();
      const answer = refusedAs('steer_outcome_unknown');
      expect(await steer(task, text, requestId)).toMatchObject(answer);
      release();
      await expect.poll(() => host.settled, { timeout: 30_000 }).toContain(carrierOf(text));
      expect(await shownState(task, text)).toEqual({
        requestId,
        ...known,
        ...(isLate ? { lateReport: { state: 'unknown', reason: null } } : {}),
      });
      expect(await steer(task, text, requestId)).toMatchObject(answer);
    }
    accepted(await (await workerTurn(host, task)).finish());
    await endOfTask(core, host, task, owner);
  }, 120_000);

  it('is taken back when the Turn is stopped before the Worker fetched it', async () => {
    // A-FLT-59; live steer: interrupt races steer, and the Turn ends before dispatch.
    const { owner } = seed.team;
    const task = await runningTask();
    const { workspaceId, threadId, turnId } = task;
    // A Host that lost its connection fetches no command for a while.
    await host.disconnect();
    const waiting = steer(task, 'Never sent');
    await expect
      .poll(async () => (await runningWorker(task, owner))?.steerAvailability)
      .toBe('busy');
    const beforeStop = host.commands.length;
    const stopping = core.call('turn.interrupt', { workspaceId, threadId, turnId }, owner.session);
    expect(await waiting).toMatchObject(refusedAs('steer_target_stale'));
    await host.connect();
    ok(await stopping);
    // The Harness still takes the commands that follow the one that Core took back.
    await expect
      .poll(() => host.commands.slice(beforeStop))
      .toContainEqual(
        expect.objectContaining({
          operation: 'turn.interrupt',
          body: expect.objectContaining({ turnId }),
        })
      );
    accepted(await (await workerTurn(host, task)).finish(CANCELLED));
    expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
    expect(delivered()).not.toContain('Never sent');
  });
});

it('names the exact command that carried it, also when Core was lost before any result', async () => {
  // A-FLT-75, A-FLT-76, and the scheduling model in docs/core/runtime-model.md.
  const { owner, workspaceId } = seed.team;
  const lost = await openWorkers(seed);
  lost.host.worker = (turn) => turn.start();
  const task = await startTask(lost.core, workspaceId, owner);
  await workerTurn(lost.host, task);
  await expect
    .poll(async () => (await readTask(lost.core, task, owner)).status, { timeout: 20_000 })
    .toBe('running');
  let releaseSteer = () => {};
  const heldSteer = new Promise<undefined>((resolve) => {
    releaseSteer = () => resolve(undefined);
  });
  try {
    lost.host.answer = ({ operation }) => (operation === 'turn.steer' ? heldSteer : undefined);
    const text = 'Words on their way';
    const input = { ...task, input: text };
    void lost.core.call('task.steer', input, owner.session, randomUUID()).catch(() => {});
    const sent = () => lost.host.commands.find(({ operation }) => operation === 'turn.steer');
    await expect.poll(sent).toBeDefined();
    await lost.core.kill();

    const { operationId, harnessInstanceId, sequence, body } = sent()!;
    const steerDelivery = {
      operationId,
      harnessInstanceId,
      sequence,
      executionId: body.leaseId,
      inputDigest: body.inputDigest,
    };
    // The timeline omits the Harness command. Read the Item and its delivery from stopped History.
    const { dataRoot } = lost.core;
    const stored = () =>
      withReadOnlyTxInWorker(databaseOf(lost.core, workspaceId), (tx) => {
        const reader = openHistoryReaderInTx(
          { tx, dataRoot, generation: undefined },
          { owner: { kind: 'workspace', workspaceId } }
        );
        return {
          item: readItemInTx(reader, body.inputItemId),
          ...readSteerMembersInTx(reader, body.inputItemId),
        };
      });
    expect(stored()).toMatchObject({ item: { text, status: 'in_progress' }, steerDelivery });
    // The end of the Turn adds no result, and it does not lose the command.
    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    await expect
      .poll(async () => (await readTask(restarted, task, owner)).items, { timeout: 30_000 })
      .toContainEqual(expect.objectContaining({ id: body.inputItemId, status: 'failed' }));
    await restarted.stop();
    const ended = stored();
    expect(ended).toMatchObject({ item: { text, status: 'failed' }, steerDelivery });
    expect(ended).not.toHaveProperty('steerDisposition');
  } finally {
    releaseSteer();
  }
});
