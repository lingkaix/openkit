// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE } from '@openkit/protocol/retained';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { workerDelegation } from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { openNotebook } from '../test-support/notebook.js';

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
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

const call = (name: string, input: object, person: Person = team.owner, requestId = randomUUID()) =>
  core.call(name, { workspaceId: team.workspaceId, ...input }, person.session, requestId);

function knowledgePage(
  title: string,
  body: string,
  sensitivity: 'normal' | 'restricted' = 'normal'
) {
  return [
    '---',
    'type: "Rule"',
    'x-openkit-applies-to: ["goal.task.dispatch"]',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
    'generated: {"by":"human:fixture","at":"2026-12-27T15:00:00.000Z"}',
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId: team.workspaceId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    `x-openkit-sensitivity: ${JSON.stringify(sensitivity)}`,
    'x-openkit-freshness: "unknown"',
    '---',
    body,
    '',
  ].join('\n');
}

function goalScopedPage(goalId: string, title: string, body: string) {
  return [
    '---',
    'type: "Rule"',
    'x-openkit-applies-to: ["goal.task.dispatch"]',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
    'generated: {"by":"human:fixture","at":"2026-12-27T15:00:00.000Z"}',
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId: team.workspaceId })}`,
    `x-openkit-goal-id: ${JSON.stringify(goalId)}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1","openkit.knowledge-goal-scope.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    body,
    '',
  ].join('\n');
}

async function createOpenGoal(intent: string) {
  const requestId = randomUUID();
  const goalId = `g_${requestId}`;
  const view = ok(
    await call(
      'goal.create',
      {
        intent,
        delegation: workerDelegation(team.workspaceId, goalId),
      },
      team.owner,
      requestId
    )
  );
  return { threadId: view.goal.threadId as string, goalId: view.goal.goalId as string, view };
}

it('refuses narrower links at write, serves one uniform board, and handles later-unavailable Knowledge attachments across goal.read, dashboard, attention, and approval.respond', async () => {
  const notebook = openNotebook(() => core, team.workspaceId, team.owner);
  ok(await notebook.create('open-guide', knowledgePage('Open guide', 'Shared Workspace guide.')));
  ok(
    await notebook.create('masked-ledger', knowledgePage('Masked ledger', 'Will be masked later.'))
  );

  // 1. Create a private conversation and a restricted Goal; neither may be linked onto an open Goal.
  const privateThread = await notebook.thread('private');
  ok(
    await call('conversation.submit', {
      threadId: privateThread,
      input: 'Private note for owner only',
      targetRef: 'internal-role:assistant',
    })
  );
  const { items: privItems } = ok(await call('thread.items', { threadId: privateThread }));
  const privMsg = privItems.find(
    (entry: { text?: string }) => entry.text === 'Private note for owner only'
  );
  const privatePin = {
    kind: 'item' as const,
    threadId: privateThread,
    turnId: privMsg.turnId as string,
    itemId: privMsg.id as string,
    digest: `sha256:${sha256CanonicalJson(privMsg)}`,
  };

  const restrictedGoal = await createOpenGoal('Existing restricted Goal');
  ok(
    await notebook.create(
      'secret-harbour',
      goalScopedPage(restrictedGoal.goalId, 'Secret harbour', 'Restricted Goal page.')
    )
  );
  await restrictThread(core, team.workspaceId, team.owner, {
    target: restrictedGoal.threadId,
    readers: [team.owner],
    actions: ['thread.read', 'turn.run', 'workspace.write'],
  });

  // Existing restricted Goal stays closed to non-readers and refuses new links, but can be read and cancelled by its reader.
  expect(
    (
      await call(
        'goal.read',
        { threadId: restrictedGoal.threadId, goalId: restrictedGoal.goalId },
        team.member
      )
    ).status
  ).toBe(404);
  const restrictedLinkRefusal = await call('goal.conversation.link', {
    threadId: restrictedGoal.threadId,
    goalId: restrictedGoal.goalId,
  });
  expect(restrictedLinkRefusal.status).toBe(409);
  expect(restrictedLinkRefusal.body.message).toContain(
    'Goal work is visible to the whole Workspace'
  );
  expect(
    ok(
      await call('goal.read', {
        threadId: restrictedGoal.threadId,
        goalId: restrictedGoal.goalId,
      })
    ).goal.goalId
  ).toBe(restrictedGoal.goalId);

  // 2. On an open Goal, narrower links (private origin, private Item pin, sensitive Knowledge page) are refused at write.
  const privateOriginRefusal = await call('goal.create', {
    intent: 'Cannot link private conversation',
    originThreadId: privateThread,
  });
  expect(privateOriginRefusal.status).toBe(409);
  expect(privateOriginRefusal.body.message).toContain(
    'Goal work is visible to the whole Workspace'
  );

  const openGoalCreated = await createOpenGoal('Shared Workspace roadmap');
  const openGoal = { threadId: openGoalCreated.threadId, goalId: openGoalCreated.goalId };
  const privatePinRefusal = await call('goal.card.create', {
    ...openGoal,
    description: 'Card citing private message',
    disposition: 'selected',
    upstreamInputs: [privatePin],
  });
  expect(privatePinRefusal.status).toBe(409);
  expect(privatePinRefusal.body.message).toContain('Goal work is visible to the whole Workspace');

  const narrowerPageRefusal = await call('goal.card.create', {
    ...openGoal,
    description: 'Card citing narrower Goal-scoped page',
    disposition: 'selected',
    designatedKnowledgePages: ['secret-harbour'],
  });
  expect(narrowerPageRefusal.status).toBe(409);
  expect(narrowerPageRefusal.body.message).toContain('Goal work is visible to the whole Workspace');

  // 3. Link workspace-wide Knowledge pages, propose a pending board change citing 'masked-ledger', then mask it.
  const createdCard = ok(
    await call('goal.card.create', {
      ...openGoal,
      description: 'Open card with workspace pages',
      disposition: 'selected',
      designatedKnowledgePages: ['open-guide', 'masked-ledger'],
    })
  );
  const cardId = createdCard.cards[0].cardId as string;

  const pendingProp = ok(
    await call('goal.change.propose', {
      ...openGoal,
      summary: 'Pending board change',
      operations: [
        {
          op: 'card.create',
          description: 'Proposed card with workspace page',
          disposition: 'selected',
          designatedKnowledgePages: ['masked-ledger'],
        },
      ],
      applyDirectly: false,
    })
  );
  const pendingReq = pendingProp.requests[0] as { requestId: string; turnId: string };

  const waitSettled = async () => {
    for (let i = 0; i < 40; i++) {
      const snap = ok(await call('goal.read', openGoal, team.owner));
      if (snap.goal.consideredRevision === snap.goal.changeRevision) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await waitSettled();

  // Two members and an administrator receive the exact same GoalView.
  const ownerBefore = ok(await call('goal.read', openGoal, team.owner));
  const memberBefore = ok(await call('goal.read', openGoal, team.member));
  const adminBefore = ok(await call('goal.read', openGoal, team.administrator));
  expect(memberBefore).toEqual(ownerBefore);
  expect(adminBefore).toEqual(ownerBefore);
  expect(ownerBefore).not.toHaveProperty('detailsWithheld');

  // Mask 'masked-ledger' after linking and proposing.
  const { notebookRevision: baseRevision } = ok(
    await call('knowledge.notebook.list', {}, team.administrator)
  );
  const maskPreview = await call(
    'knowledge.notebook.mask',
    {
      pageId: 'masked-ledger',
      baseRevision,
      reason: 'Withdrawn after linking',
    },
    team.administrator
  );
  expect(maskPreview.status).toBe(409);
  ok(
    await call(
      'knowledge.notebook.mask',
      {
        pageId: 'masked-ledger',
        baseRevision,
        reason: 'Withdrawn after linking',
        confirmationDigest: maskPreview.body.details.confirmationDigest,
      },
      team.administrator
    )
  );
  await waitSettled();

  // 4. After masking: ALL members see 'This attachment is no longer available' uniformly and never the page ID.
  const ownerAfter = ok(await call('goal.read', openGoal, team.owner));
  const memberAfter = ok(await call('goal.read', openGoal, team.member));
  const adminAfter = ok(await call('goal.read', openGoal, team.administrator));
  expect(memberAfter).toEqual(ownerAfter);
  expect(adminAfter).toEqual(ownerAfter);
  expect(JSON.stringify(ownerAfter)).not.toContain('masked-ledger');
  expect(ownerAfter.cards.find((c: { cardId: string }) => c.cardId === cardId)).toMatchObject({
    designatedKnowledgePages: ['open-guide', GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE],
  });
  expect(ownerAfter.board.cardStates[cardId]).toMatchObject({
    status: 'blocked',
    blockedReasons: ['attachment_unavailable'],
  });
  expect(ownerAfter.requests).toHaveLength(1);
  expect(ownerAfter.requests[0].exactIntent).toMatchObject({
    operations: [
      {
        op: 'card.create',
        designatedKnowledgePages: [GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE],
      },
    ],
  });

  // 5. thread.dashboard shows the projected effect with unavailable state (never 'masked-ledger') for both owner and admin.
  for (const decider of [team.owner, team.administrator]) {
    const dashboard = ok(await call('thread.dashboard', { threadId: openGoal.threadId }, decider));
    const dashPending = dashboard.pendingRequests.find(
      (entry: { requestId: string }) => entry.requestId === pendingReq.requestId
    );
    expect(dashPending).toBeDefined();
    expect(dashPending.approvalEffect?.status).toBe('available');
    expect(dashPending.approvalEffect?.detail).toContain(GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE);
    expect(dashPending.approvalEffect?.detail).not.toContain('masked-ledger');
  }

  // 6. attention.list shows the pending request with Approve disabled and Deny enabled.
  const attention = ok(await call('attention.list', {}, team.owner));
  const attRow = attention.items.find(
    (item: { source?: { approvalRequestId?: string } }) =>
      item.source?.approvalRequestId === pendingReq.requestId
  );
  expect(attRow).toBeDefined();
  const grantAction = attRow.actions.find((a: { kind: string }) => a.kind === 'grant_approval');
  const denyAction = attRow.actions.find((a: { kind: string }) => a.kind === 'deny_approval');
  expect(grantAction).toMatchObject({ disabled: true });
  expect(grantAction.reason).toContain(GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE);
  expect(denyAction).toBeDefined();
  expect(denyAction!.disabled).not.toBe(true);

  // 7. Approving the request is refused (409), while declining ALWAYS works!
  const approveAttempt = await call('approval.respond', {
    threadId: openGoal.threadId,
    turnId: pendingReq.turnId,
    approvalRequestId: pendingReq.requestId,
    decision: 'granted',
  });
  expect(approveAttempt.status).toBe(409);
  expect(approveAttempt.body.message).toContain(GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE);

  ok(
    await call('approval.respond', {
      threadId: openGoal.threadId,
      turnId: pendingReq.turnId,
      approvalRequestId: pendingReq.requestId,
      decision: 'denied',
    })
  );
  const afterDecline = ok(await call('goal.read', openGoal, team.member));
  expect(
    afterDecline.requests.find(
      (entry: { requestId: string }) => entry.requestId === pendingReq.requestId
    )
  ).toMatchObject({ state: 'resolved', resolution: 'denied' });
}, 180_000);
