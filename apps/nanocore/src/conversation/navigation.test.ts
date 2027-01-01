// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import type { HumanAttentionRow } from '@openkit/app-api-schemas';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { QUICK_CHAT_AGENT_ID } from '../history/core-agent-ids.js';
import { conversationHandoffItemId } from '../history/core-run-turns.js';
import { createGate } from '../history/gate.js';
import { pendingRequestAttention } from '../history/history-attention.js';
import { openThread } from '../history/thread-commands.js';
import { markItemsSeen } from '../history/thread-read-receipts.js';
import { getTurn, workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { confirmCascade, expectGoalNotCancelling } from '../test-support/goal-work.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { readConversationNavigation } from './navigation.js';

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});
afterAll(disposeCores);

const call = (operation: string, input: object, person = team.owner) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, person.session, randomUUID());

it('lists what works first, counts unread messages, and shows no private Thread of another', async () => {
  const origin = ok(await call('thread.create', { name: 'Origin', visibility: 'workspace' }));
  const mine = ok(await call('thread.create', { name: 'Mine' }));
  const { goal } = ok(
    await call('goal.create', { originThreadId: origin.id, intent: 'Build an itinerary' })
  );
  const list = async (input: object = {}, person = team.owner) =>
    ok(await call('conversation.navigation', input, person));
  const brief = ({ items }: { items: { thread: { id: string } }[] }) =>
    items.map(({ thread, ...row }) => ({ id: thread.id, ...row }));

  const all = await list();
  expect(brief(all)).toMatchObject([
    { id: goal.threadId, activity: 'goal', state: 'working', unreadCount: 0 },
    // The origin got the message that the Goal exists.
    { id: origin.id, state: 'idle', unreadCount: 1 },
    // Nothing has run here, so nothing tells what kind of work it is.
    { id: mine.id, activity: 'unknown', state: 'idle', unreadCount: 0 },
  ]);
  expect(brief(await list({}, team.member)).map(({ id }) => id)).toEqual([
    goal.threadId,
    origin.id,
  ]);

  ok(await call('thread.mark-read', { threadId: origin.id }));
  expect(brief(await list())[1]).toMatchObject({ id: origin.id, unreadCount: 0 });
  // Reading is personal.
  expect(brief(await list({}, team.member))[1]).toMatchObject({ unreadCount: 1 });

  const pages: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ limit: 1, ...(cursor ? { cursor } : {}) });
    pages.push(...brief(page).map(({ id }) => id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor && pages.length < 9);
  expect(pages).toEqual(brief(all).map(({ id }) => id));
  expect(await call('conversation.navigation', { cursor: 'bm90LWEtY3Vyc29y' })).toMatchObject({
    status: 400,
    body: { code: 'invalid_request' },
  });

  const address = { goalId: goal.goalId, threadId: goal.threadId };
  ok(
    await confirmCascade({
      call,
      operation: 'goal.cancel',
      address,
      input: { expectedRevision: goal.changeRevision, reason: 'Enough.' },
      unchanged: async () => {
        const current = ok(await call('goal.read', address)).goal;
        expectGoalNotCancelling(current);
        expect(current.changeRevision).toBe(goal.changeRevision);
      },
    })
  );
  await expect
    .poll(async () => brief(await list()))
    .toContainEqual(
      expect.objectContaining({ id: goal.threadId, activity: 'goal', state: 'idle' })
    );
  ok(await call('thread.archive', { threadId: mine.id }));
  expect(brief(await list()).map(({ id }) => id)).not.toContain(mine.id);
});

const [OWNER, MEMBER] = [1, 2].map((n) => `usr_00000000-0000-7000-8000-00000000000${n}`) as [
  string,
  string,
];
const TIME = '2026-12-22T00:00:00.000Z';

/** One Workspace without a running Core, so that a case can arrange Turns that no command makes. */
async function arrange() {
  const fixture = await createWorkspaceFixture([OWNER, MEMBER]);
  const { dataRoot, workspaceId } = fixture;
  const as = (userId: string) =>
    workspaceHistory(dataRoot, workspaceId, {
      kind: 'user',
      userId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    });
  const core = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  return {
    fixture,
    as,
    core,
    openThread: async () =>
      (
        await openThread(as(OWNER), {
          actor: { kind: 'user', id: OWNER },
          authentication: null,
          userId: OWNER,
          visibility: 'workspace',
          requestId: randomUUID(),
          name: 'Plan',
        })
      ).id,
    addTurn: async (threadId: string, agentId: string | null, start = true) =>
      (
        await createTurn(core, {
          turn: {
            id: allocateEntityId('tu'),
            owner: { kind: 'workspace', workspaceId },
            threadId,
            triggerActor: { kind: 'user', id: OWNER },
            agentId,
            error: null,
            configVersion: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
          preview: 'Do it',
          start,
        })
      ).id,
    end: (threadId: string, turnId: string, texts: readonly string[] = []) =>
      endTurn(core, turnId, {
        outcome: 'completed',
        items: texts.map(
          (text) =>
            ({
              id: allocateEntityId('it'),
              type: 'assistant-message',
              owner: core.owner,
              threadId,
              turnId,
              text,
              status: 'completed',
              createdAt: TIME,
              completedAt: TIME,
            }) as Item
        ),
      }),
    list: async (
      userId = OWNER,
      attention: () => Promise<readonly HumanAttentionRow[]> = async () => []
    ) =>
      (
        await readConversationNavigation(
          as(userId),
          {},
          { isWorker: (agentId) => agentId === 'builder', attention }
        )
      ).items,
  };
}

it('names the kind of work from the current Turn, and only when an Agent is recorded', async () => {
  const { fixture, openThread, addTurn, end, list } = await arrange();
  try {
    const threadId = await openThread();
    const unassigned = await addTurn(threadId, null);
    expect(await list()).toMatchObject([{ activity: 'unknown', state: 'working' }]);
    await end(threadId, unassigned);
    expect(await list()).toMatchObject([{ activity: 'unknown', state: 'idle' }]);
    await end(threadId, await addTurn(threadId, QUICK_CHAT_AGENT_ID));
    expect(await list()).toMatchObject([{ activity: 'chat', state: 'idle' }]);
    // It has not started yet, so it has no time that is later than the chat before it.
    await addTurn(threadId, 'builder', false);
    expect(await list()).toMatchObject([{ activity: 'task', state: 'working' }]);
  } finally {
    await fixture.close();
  }
});

it('classifies a direct Task handoff parent Thread as chat and preserves an earlier Worker activity after a handoff', async () => {
  const { fixture, core, openThread, addTurn, end, list } = await arrange();
  try {
    const parentId = await openThread();
    const handoffTurn = await addTurn(parentId, null);
    await endTurn(core, handoffTurn, {
      outcome: 'completed',
      items: [
        {
          id: conversationHandoffItemId(handoffTurn),
          type: 'status',
          owner: core.owner,
          threadId: parentId,
          turnId: handoffTurn,
          status: 'completed',
          level: 'info',
          title: 'Task Mode handoff',
          summary: 'Work directed to a child Task.',
          createdAt: TIME,
          completedAt: TIME,
        } as Item,
      ],
    });
    expect(await list()).toMatchObject([
      { thread: { id: parentId }, activity: 'chat', state: 'idle' },
    ]);

    // A Thread that already ran a Worker keeps activity 'task' after handing off a follow-up Task.
    const workerThreadId = await openThread();
    const workerTurn = await addTurn(workerThreadId, 'builder');
    await end(workerThreadId, workerTurn);
    const secondHandoff = await addTurn(workerThreadId, null);
    await endTurn(core, secondHandoff, {
      outcome: 'completed',
      items: [
        {
          id: conversationHandoffItemId(secondHandoff),
          type: 'status',
          owner: core.owner,
          threadId: workerThreadId,
          turnId: secondHandoff,
          status: 'completed',
          level: 'info',
          title: 'Task Mode handoff',
          summary: 'Work directed to a child Task.',
          createdAt: TIME,
          completedAt: TIME,
        } as Item,
      ],
    });
    const rows = await list();
    expect(rows.find(({ thread }) => thread.id === workerThreadId)).toMatchObject({
      activity: 'task',
      state: 'idle',
    });
  } finally {
    await fixture.close();
  }
});

it.each([
  { what: 'few short messages', texts: ['One.', ' ', 'Two.'], unread: 2 },
  { what: 'one long message', texts: ['x'.repeat(70_000)], unread: null },
  { what: 'long messages together', texts: Array(30).fill('x'.repeat(2_400)), unread: null },
  { what: 'too many messages', texts: Array(65).fill('x'), unread: null },
])('counts unread messages only while the count can be proved: $what', async (sample) => {
  const { fixture, as, openThread, addTurn, end, list } = await arrange();
  try {
    const threadId = await openThread();
    const turnId = await addTurn(threadId, 'builder');
    await end(threadId, turnId, sample.texts);
    expect(await list()).toMatchObject([{ unreadCount: sample.unread }]);
    const { items } = await getTurn(as(OWNER), turnId);
    await markItemsSeen(
      fixture.dataRoot,
      {
        kind: 'user',
        userId: OWNER,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      },
      { workspaceId: fixture.workspaceId, threadId, itemIds: items.map(({ id }) => id) }
    );
    expect(await list()).toMatchObject([{ unreadCount: sample.unread === null ? null : 0 }]);
  } finally {
    await fixture.close();
  }
});

it('shows a Thread as needing the person who can decide, and only that person', async () => {
  const { fixture, openThread, addTurn, end, list } = await arrange();
  try {
    const { dataRoot, workspaceId } = fixture;
    const threadId = await openThread();
    const turnId = await addTurn(threadId, 'builder');
    // Birth writes revision 1 and the start writes the next one. Nothing writes the Turn again before the ask.
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    await createGate(dataRoot, target, {
      requestId: allocateEntityId('ar'),
      workspaceId,
      threadId,
      raisingTurnId: turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'worker',
      responsibleUserId: OWNER,
      expectedGeneration: 1,
      expectedTurnRevision: 2,
      policyVersionId: 'pol_v1',
      approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
      blocking: true,
    });
    const waitingFor = (userId: string) =>
      list(userId, () =>
        pendingRequestAttention(
          dataRoot,
          { workspaceId, context: {} } as Parameters<typeof pendingRequestAttention>[1],
          {
            actorId: userId,
            actorAuthority: {
              isDeploymentAdministrator: false,
              policyPermits: true,
              policyVersionId: 'pol_v1',
            },
          },
          async () => true
        )
      );
    expect(await waitingFor(OWNER)).toMatchObject([{ activity: 'task', state: 'needs-you' }]);
    expect(await waitingFor(MEMBER)).toMatchObject([{ activity: 'task', state: 'working' }]);

    // An Artifact Review that is not about an open Goal waits in its own list.
    const other = await openThread();
    await end(other, await addTurn(other, 'builder'));
    const review = { threadId: other, kind: 'artifact_review', actions: [] };
    const items = await list(MEMBER, async () => [review as unknown as HumanAttentionRow]);
    expect(items.find(({ thread }) => thread.id === other)).toMatchObject({ state: 'idle' });
  } finally {
    await fixture.close();
  }
});
