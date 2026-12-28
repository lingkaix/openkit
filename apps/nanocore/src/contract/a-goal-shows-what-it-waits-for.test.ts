// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, type Person } from '../test-support/core-process.js';
import { dispatchFor, openGoal } from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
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
afterAll(async () => {
  await disposeCores();
  await provider.close();
});

/** A Goal with one Task whose Worker waits for the permission to use a Tool. */
async function goalThatWaits() {
  const restricted = await restrictTool(seed, SUBMIT, 'require_approval');
  const goal = await openGoal(restricted, provider, (view) => {
    const { cards, tasks } = view.record;
    if (!view.results.length && tasks.length < cards.length) {
      const card = cards.find(
        ({ cardId }: { cardId: string }) =>
          !tasks.some((task: { cardId: string }) => task.cardId === cardId)
      );
      return dispatchFor(view.record, card.description, {
        cardId: card.cardId,
        cardRevision: card.revision,
      });
    }
    return { text: 'The Worker works.' };
  });
  await goal.host.disconnect();
  goal.host.capacity = 2;
  await goal.host.connect();
  await goal.selectCard('Write the guide.');
  const worker = await goal.worker();
  accepted(await worker.tools('openkit-work'));
  const { requestId } = await useTool(worker, SUBMIT, reportOf(worker));
  expect(requestId).toEqual(expect.any(String));
  return { goal, worker, requestId };
}

describe('a Goal whose Worker lacks a permission', () => {
  it('A-FLT-57: starts an independent card while the first Worker still needs a decision', async () => {
    const { goal, worker, requestId } = await goalThatWaits();
    const pending = async () =>
      ok(await goal.call('attention.list')).items.some(
        (row: { source: { approvalRequestId?: string } }) =>
          row.source.approvalRequestId === requestId
      );
    expect(await pending()).toBe(true);
    await goal.selectCard('Draw the map.');
    const second = await goal.worker([worker]);
    expect(second.input).toContain('Draw the map.');
    expect(second.lineage.threadId).not.toBe(worker.lineage.threadId);
    expect(await pending()).toBe(true);
    const { cards, tasks } = await goal.read();
    expect(tasks).toHaveLength(2);
    for (const [description, turn] of [
      ['Write the guide.', worker],
      ['Draw the map.', second],
    ] as const) {
      const card = cards.find(
        (entry: { description: string }) => entry.description === description
      );
      expect(tasks).toContainEqual(
        expect.objectContaining({
          cardId: card.cardId,
          threadId: turn.lineage.threadId,
          turns: [expect.objectContaining({ turnId: turn.lineage.turnId, completedAt: null })],
        })
      );
    }
  }, 240_000);

  it('shows the person what that Goal waits for', async () => {
    const { goal, worker, requestId } = await goalThatWaits();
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

  it('says on the Thread of the Goal what its open Task waits for, and stops showing a later-narrowed Task uniformly on the Goal while keeping the restricted Task readable only to its named reader', async () => {
    const { goal, worker, requestId } = await goalThatWaits();
    const { threadId: task } = worker.lineage;
    const { owner, administrator } = seed.team;
    const waitsFor = async (person: Person) => {
      const { workStatus, attention, pendingRequests } = ok(
        await goal.as(person)('thread.dashboard', { threadId: goal.address.threadId })
      );
      expect(pendingRequests).toEqual([]);
      return {
        approvals: workStatus.pendingApprovalCount,
        rows: attention.items.map((row: { threadId: string; id: string }) => [
          row.threadId,
          row.id,
        ]),
        more: attention.more,
      };
    };
    const shown = { approvals: 1, rows: [[task, `approval:${requestId}`]], more: false };
    expect(await waitsFor(owner)).toEqual(shown);
    expect(await waitsFor(administrator)).toEqual(shown);

    await restrictThread(goal.core(), goal.workspaceId, owner, { target: task, readers: [owner] });
    // On the Goal dashboard, a later-narrowed Task disappears uniformly for every member.
    expect(await waitsFor(administrator)).toEqual({ approvals: 0, rows: [], more: false });
    expect(await waitsFor(owner)).toEqual({ approvals: 0, rows: [], more: false });
    // On the restricted Task's own dashboard, the named reader still sees its approval while unnamed readers get 404.
    const ownTaskDashboard = ok(await goal.as(owner)('thread.dashboard', { threadId: task }));
    expect(
      ownTaskDashboard.pendingRequests.some(
        (entry: { requestId: string }) => entry.requestId === requestId
      )
    ).toBe(true);
    expect((await goal.as(administrator)('thread.dashboard', { threadId: task })).status).toBe(404);
  }, 240_000);
});
