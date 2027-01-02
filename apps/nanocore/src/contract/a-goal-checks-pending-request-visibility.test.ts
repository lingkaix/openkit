// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { mapChange, patient } from '../test-support/goals.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let provider: ModelProvider;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider(() => ({ text: 'Noted.' }));
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
}, 120_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (name: string, body: object, person: Person = team.owner) =>
  core.call(name, { workspaceId: team.workspaceId, ...body }, person.session, randomUUID());

const itemsOf = async (threadId: string, person: Person = team.owner) =>
  ok(await call('thread.items', { threadId }, person)).items;

async function createGoal(intent: string) {
  provider.answer = () => ({ text: 'Ready.' });
  const { goal } = ok(await call('goal.create', { intent, completionEvidence: ['Signed chart'] }));
  const address = { threadId: goal.threadId, goalId: goal.goalId };
  await expect
    .poll(async () => (await itemsOf(address.threadId)).at(-1)?.text, patient)
    .toBe('Ready.');
  return address;
}

it('A-POL-75/A-POL-76: attention.list and pending-request decisions follow Thread reader rights for members and administrators', async () => {
  const open = await createGoal('Open channel markers');
  const openPending = ok(
    await call('goal.change.propose', { ...open, ...mapChange, applyDirectly: false })
  ).requests.find((req: { state: string }) => req.state === 'pending');

  const hidden = await createGoal('Restricted channel markers');
  await restrictThread(core, team.workspaceId, team.owner, {
    target: hidden.threadId,
    readers: [team.owner],
    actions: ['thread.read', 'workspace.write', 'approval.respond'],
  });
  const hiddenPending = ok(
    await call('goal.change.propose', { ...hidden, ...mapChange, applyDirectly: false })
  ).requests.find((req: { state: string }) => req.state === 'pending');

  const ownerAttention = ok(await call('attention.list', {}, team.owner)).items.map(
    (row: { id: string }) => row.id
  );
  expect(ownerAttention).toContain(`approval:${openPending.requestId}`);
  expect(ownerAttention).toContain(`approval:${hiddenPending.requestId}`);

  const adminAttention = ok(await call('attention.list', {}, team.administrator)).items.map(
    (row: { id: string }) => row.id
  );
  expect(adminAttention).toContain(`approval:${openPending.requestId}`);
  expect(adminAttention).not.toContain(`approval:${hiddenPending.requestId}`);

  const memberAttention = ok(await call('attention.list', {}, team.member)).items.map(
    (row: { id: string }) => row.id
  );
  expect(memberAttention).not.toContain(`approval:${hiddenPending.requestId}`);

  // Administrator cannot withdraw or approve the hidden Goal's request.
  expect([403, 404]).toContain(
    (
      await call(
        'pending-request.withdraw',
        { threadId: hidden.threadId, pendingRequestId: hiddenPending.requestId },
        team.administrator
      )
    ).status
  );

  // Restricted Goal that explicitly names the administrator: visible in attention.list and decidable.
  await joinWorkspace(core, team.workspaceId, team.owner, team.administrator);
  const named = await createGoal('Named restricted markers');
  await restrictThread(core, team.workspaceId, team.owner, {
    target: named.threadId,
    readers: [team.owner, team.administrator],
    actions: ['thread.read', 'workspace.write', 'approval.respond'],
  });
  const namedPending = ok(
    await call('goal.change.propose', { ...named, ...mapChange, applyDirectly: false })
  ).requests.find((req: { state: string }) => req.state === 'pending');

  const namedAdminAttention = ok(await call('attention.list', {}, team.administrator)).items.map(
    (row: { id: string }) => row.id
  );
  expect(namedAdminAttention).toContain(`approval:${namedPending.requestId}`);
  expect(namedAdminAttention).not.toContain(`approval:${hiddenPending.requestId}`);

  // Named administrator can actually approve the visible request on the restricted Goal.
  const approved = ok(
    await call(
      'goal.change.propose',
      { ...named, pendingRequestId: namedPending.requestId, decision: 'granted' },
      team.administrator
    )
  );
  expect(approved.requests).toContainEqual(
    expect.objectContaining({
      requestId: namedPending.requestId,
      state: 'resolved',
      resolution: 'granted',
      decidingActorId: team.administrator.userId,
    })
  );
  expect(approved.cards.map((card: { description: string }) => card.description)).toContain(
    mapChange.operations[0]!.description
  );
}, 120_000);
