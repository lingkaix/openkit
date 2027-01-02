// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type CoordinatorView, dispatchFor, openGoal } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  answerQuestion,
  askingTask,
  endOfTask,
  eventually,
  openBeforeTheHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/*
 * An administrator can pause the work of agents (`security.pauseAgentWork`). No agent starts then, also
 * not for work that was accepted before. Nothing is lost: the work goes on when the pause ends.
 */

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  await arrangeConversationPolicy(seed.team.dataRoot, seed.team.administrator.userId);
}, 300_000);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Proven negative-evidence wait confirming paused Core/Coordinator work stays idle across a full wake window while no positive event marks silence. */
const moment = () => setTimeout(5_000);

describe('while the work of agents is paused', () => {
  it('a Turn that waits for its Host stays queued, also after a restart, and runs after the pause', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    const task = await startTask(core, workspaceId, owner);
    await pauseAgentWork(core, administrator, true);
    await host.connect();
    await expect
      .poll(async () => (await readTask(core, task, owner)).startWait?.reason, { timeout: 15_000 })
      .toBe('agent_work_paused');
    await moment();
    expect(host.turns).toEqual([]);
    expect(await readTask(core, task, owner)).toMatchObject({ status: 'pending', error: null });

    await host.disconnect();
    await core.stop();
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    await expect
      .poll(async () => (await readTask(next, task, owner)).startWait?.reason, { timeout: 15_000 })
      .toBe('agent_work_paused');
    await moment();
    expect(host.turns).toEqual([]);
    expect(await readTask(next, task, owner)).toMatchObject({ status: 'pending', error: null });

    await pauseAgentWork(next, administrator, false);
    expect(await endOfTask(next, host, task, owner)).toMatchObject({ status: 'completed' });
    expect(host.turns).toHaveLength(1);
  }, 240_000);

  it('a message that waits for a Worker is found again and starts once after the pause, and a new one is refused', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Talk', visibility: 'workspace' },
        owner.session
      )
    ).id;
    const submit = (input: string, requestId: string) =>
      core.call(
        'conversation.submit',
        { workspaceId, threadId, targetRef: 'new-task-worker', input },
        owner.session,
        requestId
      );
    const requestId = randomUUID();
    const first = ok(await submit('Do it once.', requestId));

    const directThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Direct', visibility: 'workspace' },
        owner.session
      )
    ).id;
    const directRequestId = randomUUID();
    const directFirst = ok(
      await core.call(
        'task.start',
        { workspaceId, threadId: directThreadId, input: 'Direct once.' },
        owner.session,
        directRequestId
      )
    );

    await pauseAgentWork(core, administrator, true);
    expect(ok(await submit('Do it once.', requestId))).toMatchObject({
      receivingThreadId: first.receivingThreadId,
      turn: { id: first.turn.id, status: 'pending' },
    });
    expect(await submit('Do more.', randomUUID())).toMatchObject({
      status: 409,
      body: { code: 'agent_work_paused' },
    });
    expect(
      ok(
        await core.call(
          'task.start',
          { workspaceId, threadId: directThreadId, input: 'Direct once.' },
          owner.session,
          directRequestId
        )
      )
    ).toMatchObject({ turn: { id: directFirst.turn.id, status: 'pending' } });
    expect(
      await core.call(
        'task.start',
        { workspaceId, threadId: directThreadId, input: 'Direct new.' },
        owner.session,
        randomUUID()
      )
    ).toMatchObject({ status: 409, body: { code: 'agent_work_paused' } });

    await host.connect();
    await moment();
    expect(host.turns).toEqual([]);
    await pauseAgentWork(core, administrator, false);
    const task = { workspaceId, threadId: first.receivingThreadId, turnId: first.turn.id };
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    const directTask = { workspaceId, threadId: directThreadId, turnId: directFirst.turn.id };
    expect(await endOfTask(core, host, directTask, owner)).toMatchObject({ status: 'completed' });
    expect(host.turns).toHaveLength(2);
  }, 240_000);

  it('a Turn can be stopped, and one that already has its place ends without its Worker', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.room = 'full';
    const placed = await startTask(core, workspaceId, owner);
    await expect.poll(() => host.waiting, { timeout: 20_000 }).toBe(1);
    const waiting = await startTask(core, workspaceId, owner);
    await pauseAgentWork(core, administrator, true);
    const { threadId, turnId } = waiting;
    ok(await core.call('turn.interrupt', { workspaceId, threadId, turnId }, owner.session));
    host.room = 'free';
    expect(await endOfTask(core, host, placed, owner)).toMatchObject({
      ...{ status: 'failed', error: { code: 'agent_work_paused' } },
    });
    expect((await endOfTask(core, host, waiting, owner)).status).toMatch(/cancelled|interrupted/);
    // The Sandbox got nothing of the work, no secret and no program.
    expect(host.given).toEqual([]);
    expect(host.commands).toEqual([]);
  }, 240_000);

  it('a person can answer a Worker, which goes on after the pause', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { task, requestId } = await askingTask(core, host, workspaceId, owner);
    await pauseAgentWork(core, administrator, true);
    ok(await answerQuestion(core, owner, task, requestId, 'Left, exactly'));
    await moment();
    expect(host.turns).toHaveLength(1);
    await pauseAgentWork(core, administrator, false);
    const next = await eventually('the answer', async () => host.turns[1], host);
    expect(next.lineage.threadId).toBe(task.threadId);
    expect(next.input).toContain('Left, exactly');
  }, 240_000);

  it('a Goal keeps the selected card and gives its work only after the pause', async () => {
    let coordinatorCalls = 0;
    const goal = await openGoal(seed, provider, (view: CoordinatorView) => {
      coordinatorCalls += 1;
      return view.record.tasks.length + view.results.length === 0
        ? dispatchFor(view.record, 'Write the guide.')
        : { text: 'Given.' };
    });
    await pauseAgentWork(goal.core(), seed.team.administrator, true);
    await goal.selectCard();
    expect((await goal.read()).cards).toMatchObject([{ disposition: 'selected' }]);
    await moment();
    // Prove the Goal Coordinator itself did not wake or dispatch a Task while paused (not just the Worker queue).
    expect(coordinatorCalls).toBe(0);
    expect((await goal.read()).tasks).toEqual([]);
    expect(goal.host.turns).toEqual([]);
    await pauseAgentWork(goal.core(), seed.team.administrator, false);
    expect((await goal.worker()).input).toContain('Write the guide.');
    expect(coordinatorCalls).toBeGreaterThanOrEqual(1);
  }, 240_000);
});
