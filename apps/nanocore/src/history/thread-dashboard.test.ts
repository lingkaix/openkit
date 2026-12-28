// openkit-test-platform: posix
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  startModelProvider,
} from '../test-support/model-provider-stub.js';

const providers: Awaited<ReturnType<typeof startModelProvider>>[] = [];
afterAll(async () => {
  await disposeCores();
  for (const provider of providers) await provider.close();
});

const patient = { timeout: 20_000 };

/** Keep the work Turn open after it has requested a board decision. */
async function arrangeGoalWithOpenChange() {
  const team = await seedTeam();
  const provider = await startModelProvider((request) => {
    if (lastToolResult(request) !== undefined) return { text: 'The map waits.', hold: true };
    return {
      toolCalls: [
        {
          name: 'goal_change_propose',
          arguments: {
            summary: 'Update the guide',
            operations: [{ op: 'card.create', description: 'Local walks only' }],
          },
        },
      ],
    };
  });
  providers.push(provider);
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
  const { workspaceId, owner } = team;
  const { goal } = ok(
    await core.call('goal.create', { workspaceId, intent: 'Publish one guide' }, owner.session)
  );
  const address = { workspaceId, threadId: goal.threadId as string };
  await expect.poll(provider.waiting, patient).toBe(1);
  return { ...team, core, provider, goal, address };
}

it('A-POL-52: a dashboard shows the run of its Thread and the decision to the person who may take it', async () => {
  const { core, provider, goal, address, owner, member, outsider } =
    await arrangeGoalWithOpenChange();
  const show = async (person: typeof owner) =>
    core.call('thread.dashboard', address, person.session);

  const live = ok(await show(owner));
  expect(live).toMatchObject({
    thread: { id: address.threadId },
    turns: [{ agentId: 'goal-coordinator', status: 'running' }],
    workStatus: { pendingApprovalCount: 1, activeTurnStatus: 'running' },
    pendingRequests: [
      { state: 'pending', canRespond: true, approvalEffect: { status: 'available' } },
    ],
    environment: { visibility: 'available', model: { source: 'turn-admission' } },
  });
  expect(live.participants).toEqual(
    expect.arrayContaining([{ kind: 'agent', id: 'goal-coordinator', displayName: 'Coordinator' }])
  );
  // The summary alone omits the proposed card.
  const [request] = live.pendingRequests;
  expect(request.approvalEffect.detail).toContain('Local walks only');
  expect(request.approvalEffect.detail).toContain(goal.goalId);
  expect(live.attention.items).toMatchObject([{ kind: 'approval' }]);

  // A member reads the Thread, but this decision belongs to another person.
  const seen = ok(await show(member));
  expect(seen.pendingRequests).toEqual([]);
  expect(seen.attention.items).toEqual([]);
  expect([403, 404]).toContain((await show(outsider)).status);

  ok(
    await core.call(
      'approval.respond',
      {
        ...address,
        turnId: live.now.turnId,
        approvalRequestId: request.requestId,
        decision: 'denied',
      },
      owner.session
    )
  );
  provider.answer = () => ({ text: 'Considered.' });
  provider.settle('complete');
  await expect
    .poll(async () => ok(await show(owner)).workStatus, patient)
    .toMatchObject({ pendingApprovalCount: 0, activeTurnStatus: 'idle' });
});
