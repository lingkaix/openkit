// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { pendingRequestAttention } from '../history-attention.js';
import { createGate } from '../runtime/gate.js';
import { openThread } from '../runtime/thread-commands.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createTurn } from '../runtime/work-history-writes.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { createStorageFixture } from '../test-support/storage-fixture.js';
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
    { id: mine.id, activity: 'chat', state: 'idle', unreadCount: 0 },
  ]);
  expect(brief(await list({}, team.member)).map(({ id }) => id)).toEqual([
    goal.threadId,
    origin.id,
  ]);

  ok(await call('thread.mark-read', { threadId: origin.id }));
  expect(brief(await list())[1]).toMatchObject({ id: origin.id, unreadCount: 0 });
  // Reading is personal.
  expect(brief(await list({}, team.member))[1]).toMatchObject({ unreadCount: 1 });

  const pages = [];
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

  ok(
    await call('goal.cancel', {
      goalId: goal.goalId,
      threadId: goal.threadId,
      expectedRevision: goal.changeRevision,
      reason: 'Enough.',
    })
  );
  expect(brief(await list())).toContainEqual(
    expect.objectContaining({ id: goal.threadId, activity: 'goal', state: 'idle' })
  );
  ok(await call('thread.archive', { threadId: mine.id }));
  expect(brief(await list()).map(({ id }) => id)).not.toContain(mine.id);
});

it('shows a Thread as needing the person who can decide, and only that person', async () => {
  const [OWNER, MEMBER] = [1, 2].map((n) => `usr_00000000-0000-7000-8000-00000000000${n}`) as [
    string,
    string,
  ];
  const fixture = createStorageFixture([OWNER, MEMBER]);
  try {
    const { dataRoot, workspaceId } = fixture;
    const as = (userId: string) =>
      workspaceHistory(dataRoot, workspaceId, {
        kind: 'user',
        userId,
        isDeploymentAdministrator: false,
      });
    const thread = await openThread(as(OWNER), {
      actor: { kind: 'user', id: OWNER },
      authentication: null,
      userId: OWNER,
      visibility: 'workspace',
      requestId: randomUUID(),
      name: 'Plan',
    });
    const { id: turnId } = await createTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
      turn: {
        id: allocateEntityId('tu'),
        owner: { kind: 'workspace', workspaceId },
        threadId: thread.id,
        triggerActor: { kind: 'user', id: OWNER },
        agentId: 'builder',
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Do it',
      start: true,
    });
    const { revision } = fixture.workspace
      .prepare('SELECT revision FROM control_turns WHERE id = ?')
      .get(turnId) as { revision: number };
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    await createGate(dataRoot, target, {
      requestId: allocateEntityId('ar'),
      workspaceId,
      threadId: thread.id,
      raisingTurnId: turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'worker',
      responsibleUserId: OWNER,
      expectedGeneration: 1,
      expectedTurnRevision: revision,
      policyVersionId: 'pol_v1',
      approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
      blocking: true,
    });
    const rowFor = async (userId: string) => {
      const { items } = await readConversationNavigation(
        as(userId),
        {},
        {
          isWorker: (agentId) => agentId === 'builder',
          attention: () =>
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
            ),
        }
      );
      return items;
    };
    expect(await rowFor(OWNER)).toMatchObject([{ activity: 'task', state: 'needs-you' }]);
    expect(await rowFor(MEMBER)).toMatchObject([{ activity: 'task', state: 'working' }]);
  } finally {
    await fixture.close();
  }
});
