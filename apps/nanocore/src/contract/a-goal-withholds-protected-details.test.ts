// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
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
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { openNotebook } from '../test-support/notebook.js';

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider(() => ({ text: 'Noted.' }));
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  await useModelProvider(team.dataRoot, provider);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
}, 120_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (name: string, input: object, person: Person = team.owner, requestId = randomUUID()) =>
  core.call(name, { workspaceId: team.workspaceId, ...input }, person.session, requestId);

function knowledgePage(title: string, body: string, sourceRef?: string) {
  return [
    '---',
    'type: "Rule"',
    'x-openkit-applies-to: ["goal.task.dispatch"]',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    `sources: ${JSON.stringify(sourceRef ? [sourceRef] : [])}`,
    'generated: {"by":"human:fixture","at":"2026-12-27T15:00:00.000Z"}',
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId: team.workspaceId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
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

async function createOpenGoal(intent: string, extraResources?: object[]) {
  const requestId = randomUUID();
  const goalId = `g_${requestId}`;
  const view = ok(
    await call(
      'goal.create',
      {
        intent,
        delegation: workerDelegation(
          team.workspaceId,
          goalId,
          extraResources ? { resources: extraResources } : {}
        ),
      },
      team.owner,
      requestId
    )
  );
  return { threadId: view.goal.threadId as string, goalId: view.goal.goalId as string, view };
}

async function createNotePin(
  address: { threadId: string; goalId: string },
  body: string,
  person: Person = team.owner
) {
  ok(
    await call(
      'goal.entry.add',
      {
        threadId: address.threadId,
        goalId: address.goalId,
        entry: {
          goalId: address.goalId,
          kind: 'note',
          cardId: null,
          cardRevision: null,
          body,
        },
      },
      person
    )
  );
  const { items } = ok(await call('thread.items', { threadId: address.threadId }, person));
  const item = items.find(
    (entry: { goalEntry?: { body?: string } }) => entry.goalEntry?.body === body
  );
  if (!item) throw new Error(`Missing note "${body}" in thread ${address.threadId}`);
  return {
    kind: 'item' as const,
    threadId: address.threadId,
    turnId: item.turnId as string,
    itemId: item.id as string,
    digest: `sha256:${sha256CanonicalJson(item)}`,
  };
}

it('withholds protected delegation resources, earlier input revisions, Knowledge pages, and unreadable-input readiness with detailsWithheld and waiting_restricted', async () => {
  // 1. Create a restricted Goal readable only by the owner (for a restricted Thread resource, restricted input, and protected Knowledge page).
  const secretGoal = await createOpenGoal('Private harbour survey');
  const restrictedThread = secretGoal.threadId;
  const restrictedPin = await createNotePin(secretGoal, 'Secret survey coordinates');
  await restrictThread(core, team.workspaceId, team.owner, {
    target: restrictedThread,
    readers: [team.owner],
    actions: ['thread.read', 'turn.run', 'workspace.write'],
  });

  const notebook = openNotebook(() => core, team.workspaceId, team.owner);
  ok(await notebook.create('open-guide', knowledgePage('Open guide', 'Public channel depths.')));
  ok(
    await notebook.create(
      'secret-harbour',
      goalScopedPage(secretGoal.goalId, 'Secret harbour', 'Restricted berths.')
    )
  );

  // 2. Create an open Goal whose initial delegation names the restricted Thread, then revise to remove it.
  const openGoal = await createOpenGoal('Publish harbour handbook', [
    {
      kind: 'container',
      container: {
        kind: 'thread',
        id: restrictedThread,
        owner: { kind: 'workspace', workspaceId: team.workspaceId },
      },
    },
  ]);
  const revised = ok(
    await call('goal.intent.revise', {
      threadId: openGoal.threadId,
      goalId: openGoal.goalId,
      expectedRevision: openGoal.view.goal.intentRevision,
      intent: 'Publish harbour handbook v2',
      delegation: workerDelegation(team.workspaceId, openGoal.goalId),
    })
  );
  expect(revised.goal.intentHistory).toHaveLength(2);

  // Create an open Item inside the Goal Thread for an open pin control.
  ok(
    await call('goal.entry.add', {
      threadId: openGoal.threadId,
      goalId: openGoal.goalId,
      entry: {
        goalId: openGoal.goalId,
        kind: 'note',
        cardId: null,
        cardRevision: null,
        body: 'Public tide table',
      },
    })
  );
  const openGoalItems = ok(await call('thread.items', { threadId: openGoal.threadId })).items;
  const openNote = openGoalItems.find(
    (entry: { goalEntry?: { body?: string } }) => entry.goalEntry?.body === 'Public tide table'
  );
  const openPin = {
    kind: 'item' as const,
    threadId: openGoal.threadId,
    turnId: openNote.turnId as string,
    itemId: openNote.id as string,
    digest: `sha256:${sha256CanonicalJson(openNote)}`,
  };

  // 3. Create three cards:
  //    - C_rev: starts with [openPin, restrictedPin] + ['open-guide', 'secret-harbour'], then edits to [openPin] only.
  //    - C_blocked: keeps [restrictedPin] on current revision (blocks start for non-readers -> waiting_restricted).
  //    - C_clean: only [openPin] and ['open-guide'] (nothing withheld).
  const withRevCard = ok(
    await call('goal.card.create', {
      threadId: openGoal.threadId,
      goalId: openGoal.goalId,
      description: 'Draft handbook section',
      disposition: 'selected',
      upstreamInputs: [openPin, restrictedPin],
      designatedKnowledgePages: ['open-guide', 'secret-harbour'],
    })
  );
  const revCard = withRevCard.cards.find(
    (card: { description: string }) => card.description === 'Draft handbook section'
  );
  ok(
    await call('goal.card.edit', {
      threadId: openGoal.threadId,
      goalId: openGoal.goalId,
      cardId: revCard.cardId,
      expectedRevision: revCard.revision,
      description: revCard.description,
      upstreamInputs: [openPin],
    })
  );

  const withBlockedCard = ok(
    await call('goal.card.create', {
      threadId: openGoal.threadId,
      goalId: openGoal.goalId,
      description: 'Verify restricted coordinates',
      disposition: 'selected',
      upstreamInputs: [restrictedPin],
    })
  );
  const blockedCard = withBlockedCard.cards.find(
    (card: { description: string }) => card.description === 'Verify restricted coordinates'
  );

  const withCleanCard = ok(
    await call('goal.card.create', {
      threadId: openGoal.threadId,
      goalId: openGoal.goalId,
      description: 'Format public tide table',
      disposition: 'selected',
      upstreamInputs: [openPin],
      designatedKnowledgePages: ['open-guide'],
    })
  );
  const cleanCard = withCleanCard.cards.find(
    (card: { description: string }) => card.description === 'Format public tide table'
  );

  // 4. Owner reads everything within openGoal's own audience:
  //    - intentHistory[0].delegation with restrictedThread is intact for Owner.
  //    - blockedCard's restrictedPin is readable for Owner (ready, no detailsWithheld).
  //    - Cross-Goal page 'secret-harbour' (scoped to secretGoal) is withheld from openGoal per A-KNW-20.
  const ownerView = ok(
    await call('goal.read', { threadId: openGoal.threadId, goalId: openGoal.goalId }, team.owner)
  );
  expect(ownerView.goal.intentHistory[0].delegation).not.toBeNull();
  expect(JSON.stringify(ownerView.goal.intentHistory[0].delegation)).toContain(restrictedThread);
  expect(
    ownerView.cards.find((card: { cardId: string }) => card.cardId === revCard.cardId)
      .designatedKnowledgePages
  ).toEqual(['open-guide']);
  expect(
    ownerView.cards.find((card: { cardId: string }) => card.cardId === revCard.cardId)
      .detailsWithheld
  ).toBe(true);
  expect(
    ownerView.cards.find((card: { cardId: string }) => card.cardId === blockedCard.cardId)
      .upstreamInputs
  ).toEqual([restrictedPin]);
  expect(
    ownerView.cards.find((card: { cardId: string }) => card.cardId === blockedCard.cardId)
      .detailsWithheld
  ).toBeUndefined();
  expect(ownerView.board.cardStates[blockedCard.cardId].status).toBe('ready');
  expect(
    ownerView.cards.find((card: { cardId: string }) => card.cardId === cleanCard.cardId)
      .detailsWithheld
  ).toBeUndefined();

  // Control: on secretGoal itself, Owner sees 'secret-harbour' without detailsWithheld.
  ok(
    await call('goal.card.create', {
      threadId: secretGoal.threadId,
      goalId: secretGoal.goalId,
      description: 'Read own Goal page',
      disposition: 'selected',
      designatedKnowledgePages: ['open-guide', 'secret-harbour'],
    })
  );
  const ownerSecretView = ok(
    await call(
      'goal.read',
      { threadId: secretGoal.threadId, goalId: secretGoal.goalId },
      team.owner
    )
  );
  expect(ownerSecretView.detailsWithheld).toBeUndefined();
  expect(ownerSecretView.cards[0].designatedKnowledgePages).toEqual([
    'open-guide',
    'secret-harbour',
  ]);
  expect(ownerSecretView.cards[0].detailsWithheld).toBeUndefined();

  // 5. Member reads the open Goal:
  //    - intentHistory[0].delegation is wholly withheld (null), restrictedThread never appears.
  //    - C_rev drops 'secret-harbour' and marks card.detailsWithheld = true.
  //    - C_blocked drops restrictedPin, marks card.detailsWithheld = true, and board status is blocked with waiting_restricted.
  //    - C_clean stays ready with no detailsWithheld.
  const memberView = ok(
    await call('goal.read', { threadId: openGoal.threadId, goalId: openGoal.goalId }, team.member)
  );
  const memberSerialized = JSON.stringify(memberView);
  expect(memberSerialized).not.toContain(restrictedThread);
  expect(memberSerialized).not.toContain(restrictedPin.itemId);
  expect(memberSerialized).not.toContain('secret-harbour');
  expect(memberView.detailsWithheld).toBe(true);
  expect(memberView.goal.intentHistory[0].delegation).toBeNull();
  expect(memberView.goal.intentHistory[1].delegation).not.toBeNull();

  const memberRevCard = memberView.cards.find(
    (card: { cardId: string }) => card.cardId === revCard.cardId
  );
  expect(memberRevCard.designatedKnowledgePages).toEqual(['open-guide']);
  expect(memberRevCard.detailsWithheld).toBe(true);

  const memberBlockedCard = memberView.cards.find(
    (card: { cardId: string }) => card.cardId === blockedCard.cardId
  );
  expect(memberBlockedCard.upstreamInputs).toEqual([]);
  expect(memberBlockedCard.detailsWithheld).toBe(true);
  expect(memberView.board.cardStates[blockedCard.cardId]).toMatchObject({
    status: 'blocked',
  });
  expect(memberView.board.cardStates[blockedCard.cardId].blockedReasons).toContain(
    'waiting_restricted'
  );

  const memberCleanCard = memberView.cards.find(
    (card: { cardId: string }) => card.cardId === cleanCard.cardId
  );
  expect(memberCleanCard.upstreamInputs).toEqual([openPin]);
  expect(memberCleanCard.designatedKnowledgePages).toEqual(['open-guide']);
  expect(memberCleanCard.detailsWithheld).toBeUndefined();
  expect(memberView.board.cardStates[cleanCard.cardId].status).toBe('ready');

  // 6. Earlier revision query (inputAt) follows today's rights and sets detailsWithheld on the card and view.
  const memberHistoryView = ok(
    await call(
      'goal.read',
      {
        threadId: openGoal.threadId,
        goalId: openGoal.goalId,
        inputAt: { cardId: revCard.cardId, revision: 1 },
      },
      team.member
    )
  );
  expect(JSON.stringify(memberHistoryView)).not.toContain(restrictedPin.itemId);
  expect(memberHistoryView.inputsAtRevision).toEqual({
    cardId: revCard.cardId,
    revision: 1,
    upstreamInputs: [openPin],
  });
  expect(memberHistoryView.detailsWithheld).toBe(true);
  expect(
    memberHistoryView.cards.find((card: { cardId: string }) => card.cardId === revCard.cardId)
      .detailsWithheld
  ).toBe(true);
}, 120_000);
