// openkit-test-platform: posix
import { setTimeout } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import { disposeCores, ok, startCore, stopCores } from '../test-support/core-process.js';
import {
  type CoordinatorView,
  dispatchFor,
  openGoal,
  planFirst,
} from '../test-support/goal-work.js';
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
}, 300_000);
afterEach(stopCores);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Long enough for a Worker to start, if one would. */
const moment = () => setTimeout(5_000);

describe('while the work of agents is paused', () => {
  it('a Turn that waits for its Host stays queued, also after a restart, and runs after the pause', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    const task = await startTask(core, workspaceId, owner);
    await pauseAgentWork(core, administrator, true);
    await host.connect();
    await moment();
    expect(host.turns).toEqual([]);
    expect(await readTask(core, task, owner)).toMatchObject({ status: 'pending', error: null });

    await host.disconnect();
    await core.stop();
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    await moment();
    expect(host.turns).toEqual([]);
    expect(await readTask(next, task, owner)).toMatchObject({ status: 'pending', error: null });

    await pauseAgentWork(next, administrator, false);
    expect(await endOfTask(next, host, task, owner)).toMatchObject({ status: 'completed' });
    expect(host.turns).toHaveLength(1);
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

  it('a Goal waits with its approved Plan, and gives its work after the pause', async () => {
    const goal = await openGoal(seed, provider, (view: CoordinatorView) => {
      const planning = planFirst(view);
      if (planning) return planning;
      return view.record.tasks.length + view.results.length === 0
        ? dispatchFor(view.record, 'Write the guide.')
        : { text: 'Given.' };
    });
    await goal.shows('the request to approve the Plan', ({ requests }) => requests[0]);
    await pauseAgentWork(goal.core(), seed.team.administrator, true);
    await goal.decide('goal.plan.approve');
    await moment();
    expect(goal.host.turns).toEqual([]);
    await pauseAgentWork(goal.core(), seed.team.administrator, false);
    expect((await goal.worker()).input).toContain('Write the guide.');
  }, 240_000);
});
