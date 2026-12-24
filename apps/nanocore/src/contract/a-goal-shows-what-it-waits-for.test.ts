// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, stopCores } from '../test-support/core-process.js';
import { dispatchFor, openGoal, planFirst } from '../test-support/goal-work.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import { accepted, seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { reportOf, restrictTool, SUBMIT, useTool } from '../test-support/worker-tools.js';

/*
 * One public case. A Worker of a Goal calls a Tool that still needs a permission.
 * The person reads the Goal and the attention list. No new Goal ability.
 */

let provider: Awaited<ReturnType<typeof startModelProvider>>;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);
afterEach(stopCores);
afterAll(async () => {
  await disposeCores();
  await provider.close();
});

const PLAN = 'goal.plan.approve';

describe('a Goal whose Worker lacks a permission', () => {
  it('shows the person what that Goal waits for', async () => {
    const restricted = await restrictTool(seed, SUBMIT, 'require_approval');
    const goal = await openGoal(restricted, provider, (view) => {
      const planning = planFirst(view);
      if (planning) return planning;
      if (view.record.tasks.length === 0) return dispatchFor(view.record, 'Write the guide.');
      return { text: 'The Worker works.' };
    });
    await goal.decide(PLAN);
    const worker = await goal.worker();
    accepted(await worker.tools('openkit-work'));
    const { requestId } = await useTool(worker, SUBMIT, reportOf(worker));
    const { tasks } = await goal.read();
    expect(tasks).toMatchObject([
      {
        threadId: worker.lineage.threadId,
        turns: [{ completedAt: null }],
      },
    ]);
    const { items } = ok(await goal.call('attention.list', {})) as {
      items: {
        kind: string;
        title: string;
        summary: string;
        threadId: string;
        source: { type: string; approvalRequestId?: string; threadId?: string; turnId?: string };
      }[];
    };
    const matches = items.filter((item) => item.source.approvalRequestId === requestId);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      kind: 'approval',
      threadId: worker.lineage.threadId,
      title: `Allow one use of ${SUBMIT}`,
      summary: `The Agent asks to use the Tool ${SUBMIT} once, with exactly the arguments of this request.`,
      source: {
        type: 'approval',
        threadId: worker.lineage.threadId,
        turnId: worker.lineage.turnId,
      },
    });
  }, 240_000);
});
