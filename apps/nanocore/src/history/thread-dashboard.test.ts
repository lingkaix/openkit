// openkit-test-platform: posix
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  lastToolResult,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';

const providers: Awaited<ReturnType<typeof startModelProvider>>[] = [];
afterAll(async () => {
  await disposeCores();
  for (const provider of providers) await provider.close();
});

const patient = { timeout: 20_000 };

/** The Coordinator proposes one Plan and then keeps its run open. */
async function arrangeGoalWithOpenPlan() {
  const team = await seedTeam();
  const provider = await startModelProvider((request) => {
    if (lastToolResult(request) !== undefined) return { text: 'The Plan waits.', hold: true };
    const last = request.body.messages.findLast(({ role }: { role: string }) => role === 'user');
    const { goal } = JSON.parse(last.content.map(({ text }: { text: string }) => text).join(''));
    const owner = { kind: 'workspace', workspaceId: goal.workspaceId };
    const container = { kind: 'goal', id: goal.goalId, owner };
    return {
      toolCalls: [
        {
          name: 'goal_plan_propose',
          arguments: {
            expectedRevision: goal.changeRevision,
            commitment: {
              intentBasis: { revision: goal.intentRevision, intent: goal.intent },
              cards: [],
              permittedAdjustments: 'The order of the walks',
              completionEvidence: ['The published guide'],
              boundaries: 'Local walks only',
            },
            goalDomain: {
              id: 'field-guide',
              scope: {
                subjects: [{ kind: 'agent', id: 'local-worker' }],
                actions: ['knowledge.read'],
                resources: [{ kind: 'container', container }],
              },
              lifetime: { anchor: container },
            },
          },
        },
      ],
    };
  });
  providers.push(provider);
  await useModelProvider(team.dataRoot, provider);
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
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
    await arrangeGoalWithOpenPlan();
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
  // The effect is the exact Plan that an approval puts in force, not a description of it.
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
