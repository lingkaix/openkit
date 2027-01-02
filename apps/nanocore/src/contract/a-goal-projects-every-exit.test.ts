// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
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
import {
  dispatchFor,
  openGoal,
  toolResource,
  workerDelegation,
} from '../test-support/goal-work.js';
import { patient } from '../test-support/goals.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelReply,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { openNotebook } from '../test-support/notebook.js';
import { accepted, seedWorkers, WORKER_AGENT } from '../test-support/outside-host.js';
import { useTool } from '../test-support/worker-tools.js';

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

const itemsOf = async (threadId: string, person: Person = team.owner) =>
  ok(await call('thread.items', { threadId }, person)).items;

const WORKSPACE_VISIBILITY_REFUSAL = /Goal work is visible to the whole Workspace/i;
const SHARE_REMEDY = /share/i;
const PRIVATE_REMEDY = /private/i;
const UNAVAILABLE_ATTACHMENT = /This attachment is no longer available/i;

function workspacePage(workspaceId: string, title: string, body: string) {
  return [
    '---',
    'type: "Rule"',
    'x-openkit-applies-to: ["goal.task.dispatch"]',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
    'generated: {"by":"human:fixture","at":"2026-12-28T00:00:00.000Z"}',
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    body,
    '',
  ].join('\n');
}

function goalScopedPage(workspaceId: string, goalId: string, title: string, body: string) {
  return [
    '---',
    'type: "Rule"',
    'x-openkit-applies-to: ["goal.task.dispatch"]',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
    'generated: {"by":"human:fixture","at":"2026-12-28T00:00:00.000Z"}',
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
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

async function maskPage(
  nb: ReturnType<typeof openNotebook>,
  pageId: string,
  administrator: Person
) {
  const input = {
    pageId,
    baseRevision: await nb.revision(),
    reason: 'Withheld from Workspace.',
  };
  const preview = await nb.call('knowledge.notebook.mask', input, administrator);
  expect(preview.status).toBe(409);
  const confirmationDigest = preview.body?.details?.confirmationDigest as string | undefined;
  expect(confirmationDigest).toBeTruthy();
  ok(await nb.call('knowledge.notebook.mask', { ...input, confirmationDigest }, administrator));
}

async function createOpenGoal(intent: string) {
  provider.answer = () => ({ text: 'Initial wake done.' });
  const requestId = randomUUID();
  const goalId = `g_${requestId}`;
  const view = ok(
    await call(
      'goal.create',
      {
        intent,
        completionEvidence: ['Signed harbour chart'],
        delegation: workerDelegation(team.workspaceId, goalId),
      },
      team.owner,
      requestId
    )
  );
  const address = { threadId: view.goal.threadId as string, goalId: view.goal.goalId as string };
  await expect
    .poll(async () => (await itemsOf(address.threadId)).at(-1)?.text, patient)
    .toBe('Initial wake done.');
  return address;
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
  const items = await itemsOf(address.threadId, person);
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

async function createPrivateArtifactPin(privateThreadId: string, title: string, body: string) {
  const bytes = Buffer.from(body);
  const imported = ok(
    await call('artifact.import-inline', {
      title,
      mediaType: 'text/plain',
      byteLength: bytes.byteLength,
      contentDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      contentBase64: bytes.toString('base64'),
    })
  );
  const committed = ok(
    await call('artifact.version-commit', {
      threadId: privateThreadId,
      artifactId: imported.artifactId,
      expectedArtifactVersion: 1,
      title,
      summary: null,
      content: { format: 'text', body },
    })
  );
  return {
    kind: 'artifact' as const,
    sourceCardId: null,
    sourceDeliveryItemId: null,
    artifactId: imported.artifactId as string,
    artifactVersion: committed.version.artifactVersion as number,
    digest: committed.version.contentDigest as string,
  };
}

function expectWorkspaceBoundaryRefusal(
  reply: { status: number; body: unknown },
  label: string,
  forbiddenDetails: readonly string[] = []
) {
  expect(reply.status, `${label} refused with 4xx`).toBeGreaterThanOrEqual(400);
  expect(reply.status, `${label} not 5xx`).toBeLessThan(500);
  const text = JSON.stringify(reply.body);
  expect(text, `${label} explains Workspace visibility boundary`).toMatch(
    WORKSPACE_VISIBILITY_REFUSAL
  );
  expect(text, `${label} names share remedy`).toMatch(SHARE_REMEDY);
  expect(text, `${label} names private-work remedy`).toMatch(PRIVATE_REMEDY);
  for (const detail of forbiddenDetails) {
    expect(text, `${label} hides unreadable detail`).not.toContain(detail);
  }
}

it('refuses every attachment narrower than the Workspace through each command and Tool without disclosing unreadable material', async () => {
  const nb = openNotebook(() => core, team.workspaceId, team.owner);
  const goal = await createOpenGoal('Publish shared harbour guide');
  ok(
    await nb.create(
      'open-control-guide',
      workspacePage(team.workspaceId, 'Open control guide', 'Readable by every Workspace member.')
    )
  );
  const openControlPin = await createNotePin(goal, 'Open Workspace tide control');

  // Positive control: open Workspace inputs, open Knowledge pages, and open linked conversations succeed.
  const openLinkedConv = ok(
    await call('goal.conversation.link', { ...goal, title: 'Open harbour discussion' })
  ).conversationThreadIds.at(-1) as string;
  expect(openLinkedConv).toBeTruthy();

  const cardView = ok(
    await call('goal.card.create', {
      ...goal,
      description: 'Assemble guide sections',
      disposition: 'selected',
      upstreamInputs: [openControlPin],
      designatedKnowledgePages: ['open-control-guide'],
    })
  );
  const card = cardView.cards.find(
    (entry: { description: string }) => entry.description === 'Assemble guide sections'
  );
  expect(card).toBeDefined();
  const baselineRevision = cardView.goal.changeRevision as number;
  const baselineCardCount = cardView.cards.length as number;

  // Narrower sources:
  const privateThreadId = ok(
    await call('thread.create', { name: 'Private harbour scratchpad', visibility: 'private' })
  ).id as string;
  const privateArtifactPin = await createPrivateArtifactPin(
    privateThreadId,
    'Private sonar chart',
    'Owner-only bathymetry bytes'
  );

  const restrictedSource = await createOpenGoal('Restricted owner notes');
  const restrictedPin = await createNotePin(restrictedSource, 'Confidential sounding depth 42m');
  await restrictThread(core, team.workspaceId, team.owner, {
    target: restrictedSource.threadId,
    readers: [team.owner],
    actions: ['thread.read', 'turn.run', 'workspace.write'],
  });

  ok(
    await nb.create(
      'other-goal-only-guide',
      goalScopedPage(
        team.workspaceId,
        restrictedSource.goalId,
        'Other Goal Secret Rule',
        'Belongs only to the restricted Goal.'
      )
    )
  );
  ok(
    await nb.create(
      'masked-harbour-guide',
      workspacePage(team.workspaceId, 'Masked harbour secret', 'Hidden page text.')
    )
  );
  await maskPage(nb, 'masked-harbour-guide', team.administrator);

  const restrictedThreadResource = {
    kind: 'container',
    container: {
      kind: 'thread',
      id: restrictedSource.threadId,
      owner: { kind: 'workspace', workspaceId: team.workspaceId },
    },
  };

  // 1. goal.create with private originThreadId OR restricted delegation resource -> refused.
  expectWorkspaceBoundaryRefusal(
    await call('goal.create', {
      intent: 'Goal from private origin',
      originThreadId: privateThreadId,
    }),
    'goal.create private originThreadId'
  );
  const reqIdWithRestrictedDeleg = randomUUID();
  expectWorkspaceBoundaryRefusal(
    await call(
      'goal.create',
      {
        intent: 'Goal with restricted delegation resource',
        delegation: workerDelegation(team.workspaceId, `g_${reqIdWithRestrictedDeleg}`, {
          resources: [restrictedThreadResource],
        }),
      },
      team.owner,
      reqIdWithRestrictedDeleg
    ),
    'goal.create restricted delegation resource'
  );

  // 2. goal.intent.revise with restricted delegation resource -> refused.
  const goalBeforeRevise = ok(await call('goal.read', goal)).goal;
  expectWorkspaceBoundaryRefusal(
    await call('goal.intent.revise', {
      ...goal,
      intent: goalBeforeRevise.intent,
      expectedRevision: goalBeforeRevise.intentRevision,
      delegation: workerDelegation(team.workspaceId, goal.goalId, {
        resources: [restrictedThreadResource],
      }),
    }),
    'goal.intent.revise restricted delegation resource'
  );

  // 3. goal.conversation.link with private or restricted conversation -> refused.
  expectWorkspaceBoundaryRefusal(
    await call('goal.conversation.link', { ...goal, conversationThreadId: privateThreadId }),
    'goal.conversation.link private'
  );
  expectWorkspaceBoundaryRefusal(
    await call('goal.conversation.link', {
      ...goal,
      conversationThreadId: restrictedSource.threadId,
    }),
    'goal.conversation.link restricted'
  );

  // 4. Restricted Item AND private Artifact version in upstreamInputs across card.create, card.edit,
  //    change.propose (pending), and change.propose (direct batch) -> all refused even for Owner.
  for (const [kindLabel, narrowInput] of [
    ['restricted item', restrictedPin],
    ['private artifact', privateArtifactPin],
  ] as const) {
    expectWorkspaceBoundaryRefusal(
      await call('goal.card.create', {
        ...goal,
        description: `Attach ${kindLabel}`,
        disposition: 'selected',
        upstreamInputs: [narrowInput],
      }),
      `goal.card.create ${kindLabel}`
    );
    expectWorkspaceBoundaryRefusal(
      await call('goal.card.edit', {
        ...goal,
        cardId: card.cardId,
        expectedRevision: card.revision,
        description: card.description,
        upstreamInputs: [narrowInput],
      }),
      `goal.card.edit ${kindLabel}`
    );
    for (const applyDirectly of [false, true]) {
      expectWorkspaceBoundaryRefusal(
        await call('goal.change.propose', {
          ...goal,
          summary: `Propose ${kindLabel} direct=${applyDirectly}`,
          applyDirectly,
          operations: [
            {
              op: 'card.create',
              description: `Proposed ${kindLabel}`,
              disposition: 'selected',
              upstreamInputs: [narrowInput],
            },
          ],
        }),
        `goal.change.propose ${kindLabel} direct=${applyDirectly}`
      );
    }
  }

  // 5. Narrower / masked Knowledge pages across card.create, card.edit, and change.propose (pending + direct) -> refused.
  for (const pageId of ['other-goal-only-guide', 'masked-harbour-guide']) {
    expectWorkspaceBoundaryRefusal(
      await call('goal.card.create', {
        ...goal,
        description: `Attach ${pageId}`,
        disposition: 'selected',
        designatedKnowledgePages: [pageId],
      }),
      `goal.card.create ${pageId}`
    );
    expectWorkspaceBoundaryRefusal(
      await call('goal.card.edit', {
        ...goal,
        cardId: card.cardId,
        expectedRevision: card.revision,
        description: card.description,
        designatedKnowledgePages: [pageId],
      }),
      `goal.card.edit ${pageId}`
    );
    for (const applyDirectly of [false, true]) {
      expectWorkspaceBoundaryRefusal(
        await call('goal.change.propose', {
          ...goal,
          summary: `Propose ${pageId} direct=${applyDirectly}`,
          applyDirectly,
          operations: [
            {
              op: 'card.create',
              description: `Proposed ${pageId}`,
              disposition: 'selected',
              designatedKnowledgePages: [pageId],
            },
          ],
        }),
        `goal.change.propose ${pageId} direct=${applyDirectly}`
      );
    }
  }

  // 6. Coordinator agent Tool attempt in linked conversation -> refused with Workspace boundary message.
  const { targets } = ok(await call('conversation.targets', { threadId: openLinkedConv }));
  const { targetRef } = targets.find(
    (entry: { kind: string }) => entry.kind === 'goal-coordinator'
  );
  let coordToolResult: unknown;
  let coordCalled = false;
  provider.answer = (request) => {
    const result = lastToolResult(request);
    if (result && request.raw.includes('Try attaching masked page')) {
      coordToolResult = result;
      return { text: 'Coordinator refusal observed.' };
    }
    if (!coordCalled && request.raw.includes('Try attaching masked page')) {
      coordCalled = true;
      return {
        toolCalls: [
          {
            name: 'goal_card_create',
            arguments: {
              description: 'Coordinator masked card',
              disposition: 'proposed',
              designatedKnowledgePages: ['masked-harbour-guide'],
            },
          },
        ],
      };
    }
    return { text: 'Noted.' };
  };
  ok(
    await call('conversation.submit', {
      threadId: openLinkedConv,
      targetRef,
      input: 'Try attaching masked page',
      artifactRefs: [],
    })
  );
  await expect
    .poll(async () => (await itemsOf(openLinkedConv)).at(-1)?.text, patient)
    .toBe('Coordinator refusal observed.');
  expect(coordToolResult).toMatchObject({ code: 'goal_workspace_visibility_required' });
  expect(JSON.stringify(coordToolResult)).not.toContain('masked-harbour-guide');

  // 7. Member who CANNOT read restrictedSource probes restrictedPin -> refused with zero confidential disclosure.
  expectWorkspaceBoundaryRefusal(
    await call(
      'goal.card.create',
      {
        ...goal,
        description: 'Member probe',
        disposition: 'proposed',
        upstreamInputs: [restrictedPin],
      },
      team.member
    ),
    'member probe restricted input',
    ['Confidential sounding depth 42m', 'Restricted owner notes', restrictedSource.threadId]
  );

  // 8. Zero refused direct/linked attempts mutated the board.
  const afterRefusals = ok(await call('goal.read', goal));
  expect(afterRefusals.cards).toHaveLength(baselineCardCount);
  expect(afterRefusals.goal.changeRevision).toBe(baselineRevision);

  // 9. Coordinator goal.completion.accept citing narrower evidence -> refused with Workspace visibility code.
  const currentGoal = afterRefusals.goal;
  let completionToolResult: unknown;
  let completionAttempted = false;
  provider.answer = (request) => {
    const result = lastToolResult(request);
    if (result && request.raw.includes(goal.goalId)) {
      completionToolResult = result;
      return { text: 'Completion refusal observed.' };
    }
    if (!completionAttempted && request.raw.includes(goal.goalId)) {
      completionAttempted = true;
      return {
        toolCalls: [
          {
            name: 'goal_completion_accept',
            arguments: {
              candidate: {
                intent: currentGoal.intent,
                intentRevision: currentGoal.intentRevision,
                evidence: [{ kind: 'item', id: restrictedPin.itemId }],
                unresolvedWork: ['Signed harbour chart'],
                summary: 'Completion citing restricted note',
              },
            },
          },
        ],
      };
    }
    return { text: 'Noted.' };
  };
  ok(
    await call('goal.entry.add', {
      ...goal,
      entry: {
        goalId: goal.goalId,
        kind: 'note',
        cardId: null,
        cardRevision: null,
        body: 'Trigger Coordinator completion attempt with restricted evidence.',
      },
    })
  );
  await expect.poll(() => completionToolResult, patient).toBeDefined();
  expect(completionToolResult).toMatchObject({ code: 'goal_workspace_visibility_required' });
  expect(JSON.stringify(completionToolResult)).not.toContain(restrictedPin.itemId);
  expect(
    ok(await call('goal.read', goal)).requests.some(
      (req: { operation: string }) => req.operation === 'goal.completion.accept'
    )
  ).toBe(false);

  // 10. Goal dispatch no longer accepts contextRefs from the model (other material comes only via checked card inputs).
  const goalForDispatch = ok(await call('goal.read', goal)).goal;
  ok(
    await call('goal.intent.revise', {
      ...goal,
      intent: goalForDispatch.intent,
      expectedRevision: goalForDispatch.intentRevision,
      delegation: workerDelegation(team.workspaceId, goal.goalId),
    })
  );
  const refreshedForDispatch = ok(await call('goal.read', goal));
  let dispatchContextRefResult: unknown;
  let dispatchContextRefTried = false;
  provider.answer = (request) => {
    const result = lastToolResult(request);
    if (result && request.raw.includes(goal.goalId)) {
      dispatchContextRefResult = result;
      return { text: 'Dispatch contextRefs refusal observed.' };
    }
    if (!dispatchContextRefTried && request.raw.includes(goal.goalId)) {
      dispatchContextRefTried = true;
      return {
        toolCalls: [
          {
            name: 'goal_task_dispatch',
            arguments: {
              cardId: card.cardId,
              cardRevision: card.revision,
              intentRevision: refreshedForDispatch.goal.intentRevision,
              agentId: WORKER_AGENT,
              request: {
                objective: 'Attempt arbitrary contextRefs dispatch',
                acceptanceCriteria: ['Done.'],
                contextRefs: [{ kind: 'thread', id: restrictedSource.threadId }],
                resources: [],
                expectedArtifacts: [],
                verification: [{ kind: 'manual', description: 'Check.' }],
                reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Once.' },
                escalationConditions: [],
              },
            },
          },
        ],
      };
    }
    return { text: 'Noted.' };
  };
  ok(
    await call('goal.entry.add', {
      ...goal,
      entry: {
        goalId: goal.goalId,
        kind: 'note',
        cardId: card.cardId,
        cardRevision: card.revision,
        body: 'Trigger Coordinator dispatch with forbidden contextRefs.',
      },
    })
  );
  await expect.poll(() => dispatchContextRefResult, patient).toBeDefined();
  expect(dispatchContextRefResult).toMatchObject({
    code: 'invalid_tool_input',
    message: 'request: Unknown field.',
  });
  expect(ok(await call('goal.read', goal)).tasks).toHaveLength(0);

  // 11. Decision replacesItemId and summary supersedesItemId must name an earlier entry of the same kind in this Goal.
  provider.answer = () => ({ text: 'Noted.' });
  const card2View = ok(
    await call('goal.card.create', {
      ...goal,
      description: 'Second guide section',
      disposition: 'selected',
    })
  );
  const secondCard = card2View.cards.find(
    (entry: { description: string }) => entry.description === 'Second guide section'
  );
  expect(secondCard).toBeDefined();
  ok(
    await call('goal.entry.add', {
      ...goal,
      entry: {
        goalId: goal.goalId,
        kind: 'decision',
        cardId: card.cardId,
        cardRevision: card.revision,
        scope: 'card',
        line: null,
        body: 'Use metric soundings',
        rationale: 'All depths in metres.',
        replacesItemId: null,
      },
    })
  );
  ok(
    await call('goal.entry.add', {
      ...goal,
      entry: {
        goalId: goal.goalId,
        kind: 'summary',
        cardId: card.cardId,
        cardRevision: card.revision,
        requirementRevision: card.requirementRevision,
        nodeOrder: 1,
        taskSequence: 0,
        body: 'Section 1 initial summary.',
        supersedesItemId: null,
      },
    })
  );
  ok(
    await call('goal.entry.add', {
      ...goal,
      entry: {
        goalId: goal.goalId,
        kind: 'summary',
        cardId: secondCard.cardId,
        cardRevision: secondCard.revision,
        requirementRevision: secondCard.requirementRevision,
        nodeOrder: 1,
        taskSequence: 0,
        body: 'Section 2 initial summary.',
        supersedesItemId: null,
      },
    })
  );
  const goalEntryItems = ok(await call('thread.items', { threadId: goal.threadId }))
    .items as Array<{
    id: string;
    goalEntry?: { kind?: string; cardId?: string | null; body?: string };
  }>;
  const noteItemId = goalEntryItems.find((i) => i.goalEntry?.kind === 'note')?.id;
  const decisionItemId = goalEntryItems.find((i) => i.goalEntry?.kind === 'decision')?.id;
  const card1SummaryId = goalEntryItems.find(
    (i) => i.goalEntry?.kind === 'summary' && i.goalEntry.cardId === card.cardId
  )?.id;
  const card2SummaryId = goalEntryItems.find(
    (i) => i.goalEntry?.kind === 'summary' && i.goalEntry.cardId === secondCard.cardId
  )?.id;
  expect(noteItemId && decisionItemId && card1SummaryId && card2SummaryId).toBeTruthy();

  for (const badReplaces of [noteItemId!, restrictedPin.itemId]) {
    const reply = await call('goal.entry.add', {
      ...goal,
      entry: {
        goalId: goal.goalId,
        kind: 'decision',
        cardId: card.cardId,
        cardRevision: card.revision,
        scope: 'card',
        line: null,
        body: 'Invalid replacement',
        rationale: 'Must fail.',
        replacesItemId: badReplaces,
      },
    });
    expect(reply.status).toBe(400);
  }
  expect(
    (
      await call('goal.entry.add', {
        ...goal,
        entry: {
          goalId: goal.goalId,
          kind: 'decision',
          cardId: card.cardId,
          cardRevision: card.revision,
          scope: 'card',
          line: null,
          body: 'Use metric soundings v2',
          rationale: 'Confirmed in metres.',
          replacesItemId: decisionItemId!,
        },
      })
    ).status
  ).toBe(200);

  for (const badSupersedes of [noteItemId!, card2SummaryId!, restrictedPin.itemId]) {
    const reply = await call('goal.entry.add', {
      ...goal,
      entry: {
        goalId: goal.goalId,
        kind: 'summary',
        cardId: card.cardId,
        cardRevision: card.revision,
        requirementRevision: card.requirementRevision,
        nodeOrder: 2,
        taskSequence: 0,
        body: 'Invalid supersede.',
        supersedesItemId: badSupersedes,
      },
    });
    expect(reply.status).toBe(400);
  }
  expect(
    (
      await call('goal.entry.add', {
        ...goal,
        entry: {
          goalId: goal.goalId,
          kind: 'summary',
          cardId: card.cardId,
          cardRevision: card.revision,
          requirementRevision: card.requirementRevision,
          nodeOrder: 2,
          taskSequence: 0,
          body: 'Section 1 revised summary.',
          supersedesItemId: card1SummaryId!,
        },
      })
    ).status
  ).toBe(200);
}, 180_000);

it('every Workspace member and eligible administrator reads the same Goal board and graph including Goal-scoped Knowledge pages, while a non-member gets nothing', async () => {
  const nb = openNotebook(() => core, team.workspaceId, team.owner);
  ok(
    await nb.create(
      'uniform-workspace-guide',
      workspacePage(team.workspaceId, 'Uniform Guide', 'Shared across the Workspace.')
    )
  );
  const goal = await createOpenGoal('Uniform Workspace board check');
  // Goal scope states where a Knowledge page applies within an open Goal; it does not hide it from members.
  ok(
    await nb.create(
      'same-goal-scope-guide',
      goalScopedPage(
        team.workspaceId,
        goal.goalId,
        'Same Goal Scope Guide',
        'Applies to this open Goal and is readable by every Workspace member.'
      )
    )
  );
  const openPin = await createNotePin(goal, 'Shared tide observation');
  const withA = ok(
    await call('goal.card.create', {
      ...goal,
      description: 'Chart main channel',
      disposition: 'selected',
      upstreamInputs: [openPin],
      designatedKnowledgePages: ['uniform-workspace-guide', 'same-goal-scope-guide'],
    })
  );
  const cardA = withA.cards[0]!;
  expect(cardA.designatedKnowledgePages).toEqual([
    'uniform-workspace-guide',
    'same-goal-scope-guide',
  ]);
  const withB = ok(
    await call('goal.card.create', {
      ...goal,
      description: 'Publish harbour chart',
      disposition: 'selected',
      dependsOn: [cardA.cardId],
    })
  );
  const cardB = withB.cards.find((entry: { cardId: string }) => entry.cardId !== cardA.cardId)!;
  const withC = ok(
    await call('goal.card.create', {
      ...goal,
      description: 'Verify chart soundings',
      disposition: 'selected',
      parentCardId: cardA.cardId,
    })
  );
  const cardC = withC.cards.find(
    (entry: { description: string }) => entry.description === 'Verify chart soundings'
  )!;
  await expect
    .poll(async () => {
      const g = ok(await call('goal.read', goal, team.owner)).goal;
      return g.consideredRevision === g.changeRevision;
    }, patient)
    .toBe(true);

  const ownerView = ok(await call('goal.read', goal, team.owner));
  const memberView = ok(await call('goal.read', goal, team.member));
  const adminView = ok(await call('goal.read', goal, team.administrator));

  expect(memberView).toEqual(ownerView);
  expect(adminView).toEqual(ownerView);
  expect(memberView.cards[0].designatedKnowledgePages).toEqual([
    'uniform-workspace-guide',
    'same-goal-scope-guide',
  ]);
  expect(ownerView).not.toHaveProperty('detailsWithheld');
  expect(ownerView.cards[0]).not.toHaveProperty('detailsWithheld');
  expect(JSON.stringify(ownerView)).not.toContain('waiting_restricted');

  // Non-empty dependency and parent-child graphs agree identically across owner, member, and administrator.
  const ownerGraphB = ok(await call('goal.graph', { ...goal, cardId: cardB.cardId }, team.owner));
  const memberGraphB = ok(await call('goal.graph', { ...goal, cardId: cardB.cardId }, team.member));
  const adminGraphB = ok(
    await call('goal.graph', { ...goal, cardId: cardB.cardId }, team.administrator)
  );
  expect(ownerGraphB.blockers).toContain(cardA.cardId);
  expect(memberGraphB).toEqual(ownerGraphB);
  expect(adminGraphB).toEqual(ownerGraphB);

  const ownerGraphC = ok(await call('goal.graph', { ...goal, cardId: cardC.cardId }, team.owner));
  expect(ownerGraphC.ancestors).toContain(cardA.cardId);
  expect(ok(await call('goal.graph', { ...goal, cardId: cardC.cardId }, team.member))).toEqual(
    ownerGraphC
  );

  const ownerGraphA = ok(await call('goal.graph', { ...goal, cardId: cardA.cardId }, team.owner));
  expect(ownerGraphA.descendants).toContain(cardC.cardId);
  expect(ok(await call('goal.graph', { ...goal, cardId: cardA.cardId }, team.member))).toEqual(
    ownerGraphA
  );

  // Non-member gets nothing on both goal.read and goal.graph.
  const outsiderRead = await call('goal.read', goal, team.outsider);
  expect([403, 404]).toContain(outsiderRead.status);
  expect(JSON.stringify(outsiderRead.body)).not.toContain('Chart main channel');
  const outsiderGraph = await call('goal.graph', { ...goal, cardId: cardB.cardId }, team.outsider);
  expect([403, 404]).toContain(outsiderGraph.status);
}, 120_000);

it('marks a later-narrowed attachment as no longer available uniformly for all members, blocks start and revival, preserves finished Goals, and allows declining pending requests', async () => {
  const workerProvider = await startModelProvider();
  let releaseSettledTurn: (() => void) | undefined;
  let otherGoalAnswer: (request: ModelRequest) => ModelReply | Promise<ModelReply> = () => ({
    text: 'Noted.',
  });
  workerProvider.answer = (request) => otherGoalAnswer(request);
  try {
    const seed = await seedWorkers(workerProvider);
    const { workspaceId, owner, member, administrator } = seed.team;
    const wCall = (name: string, input: object, person: Person = owner, reqId = randomUUID()) =>
      goal.as(person)(name, input, reqId);
    let dispatchCard: { cardId: string; cardRevision: number; description: string } | null = null;
    const goal = await openGoal(
      seed,
      workerProvider,
      ({ record }) => {
        if (!dispatchCard) return { text: 'Waiting.' };
        const next = dispatchCard;
        dispatchCard = null;
        return dispatchFor(record, next.description, {
          cardId: next.cardId,
          cardRevision: next.cardRevision,
        });
      },
      owner
    );
    const nb = openNotebook(goal.core, workspaceId, owner);
    ok(
      await nb.create(
        'open-stable-guide',
        workspacePage(workspaceId, 'Open stable guide', 'Stays open.')
      )
    );
    ok(
      await nb.create(
        'later-masked-guide',
        workspacePage(workspaceId, 'Later masked policy', 'Will be masked after attach.')
      )
    );
    ok(
      await nb.create(
        'settled-masked-guide',
        workspacePage(workspaceId, 'Settled masked policy', 'Masked after approval.')
      )
    );

    // Open source conversation that will be restricted AFTER being attached.
    const openSourceId = ok(
      await wCall('thread.create', { name: 'Open tide briefing', visibility: 'workspace' })
    ).id as string;
    const sourceGoalReq = randomUUID();
    const openSourceView = ok(
      await wCall('goal.create', { intent: 'Open source before restriction' }, owner, sourceGoalReq)
    );
    const openSource = {
      threadId: openSourceView.goal.threadId as string,
      goalId: openSourceView.goal.goalId as string,
    };
    ok(
      await wCall('goal.entry.add', {
        ...openSource,
        entry: {
          goalId: openSource.goalId,
          kind: 'note',
          cardId: null,
          cardRevision: null,
          body: 'Later restricted tide readings',
        },
      })
    );
    const sourceItems = ok(await wCall('thread.items', { threadId: openSource.threadId })).items;
    const sourceNote = sourceItems.find(
      (entry: { goalEntry?: { body?: string } }) =>
        entry.goalEntry?.body === 'Later restricted tide readings'
    );
    const laterRestrictedPin = {
      kind: 'item' as const,
      threadId: openSource.threadId,
      turnId: sourceNote.turnId as string,
      itemId: sourceNote.id as string,
      digest: `sha256:${sha256CanonicalJson(sourceNote)}`,
    };

    // Card 1 starts with [laterRestrictedPin] and ['open-stable-guide', 'later-masked-guide'],
    // then revision 1 edits upstreamInputs to [] so revision 0 tests historical inputAt.
    const withCard1 = ok(
      await wCall('goal.card.create', {
        ...goal.address,
        description: 'Update lighthouse log',
        disposition: 'selected',
        upstreamInputs: [laterRestrictedPin],
        designatedKnowledgePages: ['open-stable-guide', 'later-masked-guide'],
      })
    );
    const card1Rev0 = withCard1.cards.find(
      (entry: { description: string }) => entry.description === 'Update lighthouse log'
    );
    // Isolate each blocker on its own card so neither can hide behind the other:
    // card2Input has only the later-narrowed upstream input; card2Page has only the later-masked page.
    const withCard2Input = ok(
      await wCall('goal.card.create', {
        ...goal.address,
        description: 'Run blocked input check',
        disposition: 'selected',
        upstreamInputs: [laterRestrictedPin],
      })
    );
    const card2Input = withCard2Input.cards.find(
      (entry: { description: string }) => entry.description === 'Run blocked input check'
    );
    const withCard2Page = ok(
      await wCall('goal.card.create', {
        ...goal.address,
        description: 'Run blocked page check',
        disposition: 'selected',
        designatedKnowledgePages: ['open-stable-guide', 'later-masked-guide'],
      })
    );
    const card2Page = withCard2Page.cards.find(
      (entry: { description: string }) => entry.description === 'Run blocked page check'
    );
    ok(
      await wCall('goal.card.edit', {
        ...goal.address,
        cardId: card1Rev0.cardId,
        expectedRevision: card1Rev0.revision,
        description: card1Rev0.description,
        upstreamInputs: [],
      })
    );

    // Dedicated Goal whose Coordinator raising Turn stays LIVE through denial + masking + dashboard preview,
    // so readActiveTurnRow keeps raising_turn_id current and thread.dashboard renders its settled approvalEffect.
    const settledTurnHold = new Promise<void>((resolve) => {
      releaseSettledTurn = resolve;
    });
    let settledProposed = false;
    otherGoalAnswer = async (request) => {
      if (!request.raw.includes('Settled dashboard preview stays clean')) return { text: 'Noted.' };
      if (lastToolResult(request)) {
        await settledTurnHold;
        return { text: 'Settled preview turn finished.' };
      }
      if (!settledProposed) {
        settledProposed = true;
        return {
          toolCalls: [
            {
              name: 'goal_change_propose',
              arguments: {
                summary: 'Attach settled harbour guidance',
                applyDirectly: false,
                operations: [
                  {
                    op: 'card.create',
                    description: 'Settled lighthouse card',
                    disposition: 'selected',
                    designatedKnowledgePages: ['open-stable-guide', 'settled-masked-guide'],
                  },
                ],
              },
            },
          ],
        };
      }
      return { text: 'Noted.' };
    };
    const settledGoalView = ok(
      await wCall('goal.create', { intent: 'Settled dashboard preview stays clean' }, owner)
    );
    const settledGoalAddr = {
      threadId: settledGoalView.goal.threadId as string,
      goalId: settledGoalView.goal.goalId as string,
    };
    let settledProp: { requestId: string; turnId: string } | undefined;
    await expect
      .poll(async () => {
        const v = ok(await wCall('goal.read', settledGoalAddr, owner));
        settledProp = v.requests.find(
          (req: { state: string; operation: string }) =>
            req.state === 'pending' && req.operation === 'goal.change.propose'
        );
        return Boolean(settledProp);
      }, patient)
      .toBe(true);
    ok(
      await wCall('approval.respond', {
        threadId: settledGoalAddr.threadId,
        turnId: settledProp!.turnId,
        approvalRequestId: settledProp!.requestId,
        decision: 'denied',
      })
    );

    // Pending proposal on main Goal (still pending when later-masked-guide is masked).
    const pendingProp = ok(
      await wCall('goal.change.propose', {
        ...goal.address,
        summary: 'Attach pending harbour guidance',
        applyDirectly: false,
        operations: [
          {
            op: 'card.create',
            description: 'Pending lighthouse card',
            disposition: 'selected',
            designatedKnowledgePages: ['open-stable-guide', 'later-masked-guide'],
          },
        ],
      })
    ).requests.find(
      (req: { state: string; operation: string }) =>
        req.state === 'pending' && req.operation === 'goal.change.propose'
    );

    // Card 3: complete and accept A1 on Task T1, then complete and accept A2 on Task T2, then narrow T2 ->
    // A1 MUST NOT revive, and targeting narrowed same-Goal Task T2 with goal.entry.add must be refused!
    const withCard3 = ok(
      await wCall('goal.card.create', {
        ...goal.address,
        description: 'Deliver harbour sounding',
        disposition: 'selected',
      })
    );
    const card3 = withCard3.cards.find(
      (entry: { description: string }) => entry.description === 'Deliver harbour sounding'
    );
    dispatchCard = {
      cardId: card3.cardId,
      cardRevision: card3.revision,
      description: 'First sounding pass',
    };
    await wCall('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'note',
        cardId: card3.cardId,
        cardRevision: card3.revision,
        body: 'Dispatch first sounding pass.',
      },
    });
    const worker1 = await goal.worker();
    worker1.say('Sounding A1 delivered.');
    accepted(await worker1.finish());
    const deliveryA1 = await goal.shows(
      'delivery A1',
      ({ tasks }) =>
        tasks
          .find((t: { threadId: string }) => t.threadId === worker1.lineage.threadId)
          ?.turns.at(-1)?.delivery
    );
    ok(
      await wCall('goal.entry.add', {
        ...goal.address,
        entry: {
          goalId: goal.address.goalId,
          kind: 'review',
          cardId: card3.cardId,
          cardRevision: card3.revision,
          outcome: 'accept',
          category: 'accuracy',
          deliveryItemId: deliveryA1.itemId,
          deliveryDigest: deliveryA1.digest,
          body: 'Accepted A1.',
        },
      })
    );

    // Second attempt A2 on the same card (superseding A1).
    dispatchCard = {
      cardId: card3.cardId,
      cardRevision: card3.revision,
      description: 'Second sounding pass',
    };
    await wCall('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'note',
        cardId: card3.cardId,
        cardRevision: card3.revision,
        body: 'Dispatch second sounding pass.',
      },
    });
    const worker2 = await goal.worker([worker1]);
    worker2.say('Sounding A2 delivered.');
    accepted(await worker2.finish());
    const deliveryA2 = await goal.shows(
      'delivery A2',
      ({ tasks }) =>
        tasks
          .find((t: { threadId: string }) => t.threadId === worker2.lineage.threadId)
          ?.turns.at(-1)?.delivery
    );
    ok(
      await wCall('goal.entry.add', {
        ...goal.address,
        entry: {
          goalId: goal.address.goalId,
          kind: 'review',
          cardId: card3.cardId,
          cardRevision: card3.revision,
          outcome: 'accept',
          category: 'accuracy',
          deliveryItemId: deliveryA2.itemId,
          deliveryDigest: deliveryA2.digest,
          body: 'Accepted A2.',
        },
      })
    );

    // Card 3b: accepted Task on a card with a designated Knowledge page; masking ONLY that page
    // MUST refuse owner follow-up (turn.start) without recording a new attempt or clearing acceptance.
    const withCard3Page = ok(
      await wCall('goal.card.create', {
        ...goal.address,
        description: 'Deliver guidance-backed note',
        disposition: 'selected',
        designatedKnowledgePages: ['later-masked-guide'],
      })
    );
    const card3Page = withCard3Page.cards.find(
      (entry: { description: string }) => entry.description === 'Deliver guidance-backed note'
    );
    dispatchCard = {
      cardId: card3Page.cardId,
      cardRevision: card3Page.revision,
      description: 'Guidance-backed pass',
    };
    await wCall('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'note',
        cardId: card3Page.cardId,
        cardRevision: card3Page.revision,
        body: 'Trigger guidance-backed Worker.',
      },
    });
    const workerPage = await goal.worker([worker1, worker2]);
    workerPage.say('Guidance-backed result delivered.');
    accepted(await workerPage.finish());
    const deliveryPage = await goal.shows(
      'delivery on guidance-backed card',
      ({ tasks }) =>
        tasks
          .find((t: { threadId: string }) => t.threadId === workerPage.lineage.threadId)
          ?.turns.at(-1)?.delivery
    );
    ok(
      await wCall('goal.entry.add', {
        ...goal.address,
        entry: {
          goalId: goal.address.goalId,
          kind: 'review',
          cardId: card3Page.cardId,
          cardRevision: card3Page.revision,
          outcome: 'accept',
          category: 'accuracy',
          deliveryItemId: deliveryPage.itemId,
          deliveryDigest: deliveryPage.digest,
          body: 'Accepted guidance-backed delivery.',
        },
      })
    );

    // Capture pre-narrowing card2 board-change audit items for turn.read / item-body checks.
    const preNarrowItems = ok(
      await wCall('thread.items', { threadId: goal.address.threadId }, owner)
    ).items as Array<{
      id: string;
      turnId: string;
      goalBoardChange?: unknown;
    }>;
    const card2AuditItems = preNarrowItems.filter(
      (item) =>
        item.goalBoardChange &&
        (JSON.stringify(item.goalBoardChange).includes('Run blocked input check') ||
          JSON.stringify(item.goalBoardChange).includes('Run blocked page check'))
    );
    expect(card2AuditItems.length).toBeGreaterThanOrEqual(2);

    // Now apply later Policy restrictions & Knowledge masks (Policy is NOT refused because of the Goal).
    await restrictThread(goal.core(), workspaceId, owner, {
      target: openSource.threadId,
      readers: [owner],
      actions: ['thread.read', 'turn.run', 'workspace.write'],
    });
    await restrictThread(goal.core(), workspaceId, owner, {
      target: worker2.lineage.threadId,
      readers: [owner],
      actions: ['thread.read', 'turn.run', 'workspace.write'],
    });
    await maskPage(nb, 'later-masked-guide', administrator);
    await maskPage(nb, 'settled-masked-guide', administrator);
    await expect
      .poll(async () => {
        const g = ok(await wCall('goal.read', goal.address, owner)).goal;
        return g.consideredRevision === g.changeRevision;
      }, patient)
      .toBe(true);

    // 1. Uniform board for owner, member, and administrator: unaffected fields preserved, affected attachments unavailable.
    const ownerView = ok(await wCall('goal.read', goal.address, owner));
    const memberView = ok(await wCall('goal.read', goal.address, member));
    const adminView = ok(await wCall('goal.read', goal.address, administrator));
    expect(memberView).toEqual(ownerView);
    expect(adminView).toEqual(ownerView);
    expect(ownerView).not.toHaveProperty('detailsWithheld');

    const viewText = JSON.stringify(ownerView);
    expect(viewText).not.toContain('waiting_restricted');
    expect(viewText).not.toContain('later-masked-guide');
    expect(viewText).not.toContain('settled-masked-guide');
    expect(viewText).not.toContain(laterRestrictedPin.itemId);
    expect(viewText).not.toContain(deliveryA2.itemId);

    const projectedCard2Input = ownerView.cards.find(
      (entry: { cardId: string }) => entry.cardId === card2Input.cardId
    );
    expect(projectedCard2Input.description).toBe('Run blocked input check');
    expect(JSON.stringify(projectedCard2Input)).not.toContain(laterRestrictedPin.itemId);
    expect(JSON.stringify(projectedCard2Input)).toMatch(UNAVAILABLE_ATTACHMENT);

    const projectedCard2Page = ownerView.cards.find(
      (entry: { cardId: string }) => entry.cardId === card2Page.cardId
    );
    expect(projectedCard2Page.description).toBe('Run blocked page check');
    expect(projectedCard2Page.designatedKnowledgePages).toContain('open-stable-guide');
    expect(JSON.stringify(projectedCard2Page)).not.toContain('later-masked-guide');
    expect(JSON.stringify(projectedCard2Page)).toMatch(UNAVAILABLE_ATTACHMENT);

    // 2. Non-revival: narrowing A2 MUST NOT revive older visible acceptance A1, must not remain done, and clears acceptedDelivery.
    const projectedCard3 = ownerView.cards.find(
      (entry: { cardId: string }) => entry.cardId === card3.cardId
    );
    expect(projectedCard3.acceptedDelivery).toBeNull();
    expect(ownerView.board?.cardStates?.[card3.cardId]?.status).not.toBe('done');
    expect(
      ownerView.tasks.some(
        (entry: { threadId: string }) => entry.threadId === worker2.lineage.threadId
      )
    ).toBe(false);

    // 3. Targeting a narrowed real same-Goal Task Thread with goal.entry.add OR a human follow-up
    //    is refused with Workspace visibility reason before recording any new attempt.
    expectWorkspaceBoundaryRefusal(
      await wCall('goal.entry.add', {
        ...goal.address,
        targetThreadId: worker2.lineage.threadId,
        entry: {
          goalId: goal.address.goalId,
          kind: 'note',
          cardId: card3.cardId,
          cardRevision: card3.revision,
          body: 'Note into narrowed same-Goal Task',
        },
      }),
      'goal.entry.add narrowed same-Goal Task targetThreadId'
    );
    const task2ItemsBeforeFollowUp = ok(
      await wCall('thread.items', { threadId: worker2.lineage.threadId }, owner)
    ).items.length;
    expectWorkspaceBoundaryRefusal(
      await wCall('turn.start', {
        threadId: worker2.lineage.threadId,
        input: 'Follow up in narrowed Goal Task',
        agentId: WORKER_AGENT,
      }),
      'turn.start follow-up in narrowed Goal Task'
    );
    expect(
      ok(await wCall('thread.items', { threadId: worker2.lineage.threadId }, owner)).items
    ).toHaveLength(task2ItemsBeforeFollowUp);

    // 3b. Masking ONLY a card's designated Knowledge page refuses owner turn.start follow-up
    //     on its open accepted Task without recording a new attempt or superseding acceptance.
    const pageTaskItemsBefore = ok(
      await wCall('thread.items', { threadId: workerPage.lineage.threadId }, owner)
    ).items.length;
    const maskedPageFollowUp = await wCall('turn.start', {
      threadId: workerPage.lineage.threadId,
      input: 'Follow up after designated page was masked',
      agentId: WORKER_AGENT,
    });
    expect(maskedPageFollowUp.status).toBe(409);
    expect(JSON.stringify(maskedPageFollowUp.body)).toMatch(/goal_attachment_unavailable/i);
    expect(
      ok(await wCall('thread.items', { threadId: workerPage.lineage.threadId }, owner)).items
    ).toHaveLength(pageTaskItemsBefore);
    expect(
      ok(await wCall('goal.read', goal.address, owner)).cards.find(
        (entry: { cardId: string }) => entry.cardId === card3Page.cardId
      )?.acceptedDelivery?.itemId
    ).toBe(deliveryPage.itemId);

    // 4. Historical inputAt revision 0 on Card 1 shows unavailable uniformly without leaking laterRestrictedPin.
    const ownerHistory = ok(
      await wCall(
        'goal.read',
        { ...goal.address, inputAt: { cardId: card1Rev0.cardId, revision: 0 } },
        owner
      )
    );
    const memberHistory = ok(
      await wCall(
        'goal.read',
        { ...goal.address, inputAt: { cardId: card1Rev0.cardId, revision: 0 } },
        member
      )
    );
    expect(memberHistory).toEqual(ownerHistory);
    expect(JSON.stringify(ownerHistory.inputsAtRevision)).not.toContain(laterRestrictedPin.itemId);
    expect(JSON.stringify(ownerHistory.inputsAtRevision)).toMatch(UNAVAILABLE_ATTACHMENT);

    // 5. Pending request citing masked page is SHOWN to every member with unaffected fields + unavailable marker;
    //    both pending and settled current-Turn dashboard previews + attention show the request ID and unaffected fields while omitting masked page IDs;
    //    approving is refused with an unavailability reason; declining always succeeds.
    const projectedPending = ownerView.requests.find(
      (req: { requestId: string }) => req.requestId === pendingProp.requestId
    );
    expect(projectedPending).toBeDefined();
    const projectedPendingText = JSON.stringify(projectedPending);
    expect(projectedPendingText).toContain('Pending lighthouse card');
    expect(projectedPendingText).toContain('open-stable-guide');
    expect(projectedPendingText).not.toContain('later-masked-guide');
    expect(projectedPendingText).toMatch(UNAVAILABLE_ATTACHMENT);

    const settledView = ok(await wCall('goal.read', settledGoalAddr, owner));
    const projectedSettled = settledView.requests.find(
      (req: { requestId: string }) => req.requestId === settledProp!.requestId
    );
    expect(projectedSettled).toBeDefined();
    const projectedSettledText = JSON.stringify(projectedSettled);
    expect(projectedSettledText).toContain('Settled lighthouse card');
    expect(projectedSettledText).toContain('open-stable-guide');
    expect(projectedSettledText).not.toContain('settled-masked-guide');
    expect(projectedSettledText).toMatch(UNAVAILABLE_ATTACHMENT);

    for (const reader of [owner, administrator]) {
      const dashboard = ok(
        await wCall('thread.dashboard', { threadId: goal.address.threadId }, reader)
      );
      const pendingDashEntry = dashboard.pendingRequests.find(
        (req: { requestId: string }) => req.requestId === pendingProp.requestId
      );
      expect(pendingDashEntry).toBeDefined();
      const pendingDashText = JSON.stringify(pendingDashEntry);
      expect(pendingDashText).not.toContain('later-masked-guide');
      if (pendingDashEntry.approvalEffect?.status !== 'unavailable') {
        expect(pendingDashText).toContain('Pending lighthouse card');
        expect(pendingDashText).toContain('open-stable-guide');
        expect(pendingDashText).toMatch(UNAVAILABLE_ATTACHMENT);
      }

      const settledDashboard = ok(
        await wCall('thread.dashboard', { threadId: settledGoalAddr.threadId }, reader)
      );
      const settledDashEntry = settledDashboard.pendingRequests.find(
        (req: { requestId: string }) => req.requestId === settledProp!.requestId
      );
      expect(settledDashEntry).toBeDefined();
      const settledDashText = JSON.stringify(settledDashEntry);
      expect(settledDashText).toContain('Settled lighthouse card');
      expect(settledDashText).toContain('open-stable-guide');
      expect(settledDashText).not.toContain('settled-masked-guide');
      expect(settledDashText).toMatch(UNAVAILABLE_ATTACHMENT);

      const attention = ok(await wCall('attention.list', {}, reader));
      const pendingAttention = attention.items.find(
        (row: { source?: { approvalRequestId?: string } }) =>
          row.source?.approvalRequestId === pendingProp.requestId
      );
      expect(pendingAttention).toBeDefined();
      expect(JSON.stringify(pendingAttention)).not.toContain('later-masked-guide');
    }
    releaseSettledTurn?.();

    const grantReply = await wCall(
      'approval.respond',
      {
        threadId: goal.address.threadId,
        turnId: pendingProp.turnId,
        approvalRequestId: pendingProp.requestId,
        decision: 'granted',
      },
      owner
    );
    expect(grantReply.status).toBeGreaterThanOrEqual(400);
    expect(grantReply.status).toBeLessThan(500);
    expect(JSON.stringify(grantReply.body)).toMatch(/no longer available|unavailable/i);
    expect(
      ok(await wCall('goal.read', goal.address, owner)).cards.some(
        (entry: { description: string }) => entry.description === 'Pending lighthouse card'
      )
    ).toBe(false);

    const denyReply = await wCall(
      'approval.respond',
      {
        threadId: goal.address.threadId,
        turnId: pendingProp.turnId,
        approvalRequestId: pendingProp.requestId,
        decision: 'denied',
      },
      owner
    );
    expect(denyReply.status).toBe(200);

    // 6. Both isolated unavailable cards (narrowed input only, masked page only) refuse Coordinator dispatch with reason and start no Task.
    const tasksBeforeBlockedDispatch = ok(await wCall('goal.read', goal.address, owner)).tasks
      .length;
    for (const [label, blockedCard] of [
      ['narrowed input card', card2Input],
      ['masked page card', card2Page],
    ] as const) {
      let blockedDispatchResult: unknown;
      goal.follow(({ record, results }) => {
        const result = results.at(-1);
        if (result) {
          blockedDispatchResult = result;
          return { text: `Blocked dispatch observed for ${label}.` };
        }
        const target = record.cards.find(
          (c: { cardId: string }) => c.cardId === blockedCard.cardId
        );
        if (!target) return { text: 'Waiting.' };
        return dispatchFor(record, `Attempt blocked start (${label})`, {
          cardId: target.cardId,
          cardRevision: target.revision,
        });
      });
      ok(
        await wCall('goal.entry.add', {
          ...goal.address,
          entry: {
            goalId: goal.address.goalId,
            kind: 'note',
            cardId: blockedCard.cardId,
            cardRevision: blockedCard.revision,
            body: `Wake coordinator for ${label}.`,
          },
        })
      );
      await expect.poll(() => blockedDispatchResult, patient).toBeDefined();
      expect(blockedDispatchResult, `${label} returns refusal error`).toMatchObject({
        code: 'goal_attachment_unavailable',
      });
      expect(JSON.stringify(blockedDispatchResult), `${label} names unavailable reason`).toMatch(
        /no longer available|unavailable/i
      );
      expect(ok(await wCall('goal.read', goal.address, owner)).tasks).toHaveLength(
        tasksBeforeBlockedDispatch
      );
    }

    // 6b. Fresh completion offer after A2 is narrowed lists card3 in unresolvedWork and never revives A1.
    let freshCompOffered = false;
    goal.follow(({ record, results }) => {
      if (results.at(-1)) return { text: 'Fresh completion offer observed.' };
      if (!freshCompOffered) {
        freshCompOffered = true;
        return {
          toolCalls: [
            {
              name: 'goal_completion_accept',
              arguments: {
                candidate: {
                  intent: record.goal.intent,
                  intentRevision: record.goal.intentRevision,
                  evidence: [],
                  unresolvedWork: record.goal.completionEvidence,
                  summary: 'Fresh offer after A2 narrowed.',
                },
              },
            },
          ],
        };
      }
      return { text: 'Waiting.' };
    });
    ok(
      await wCall('goal.entry.add', {
        ...goal.address,
        entry: {
          goalId: goal.address.goalId,
          kind: 'note',
          cardId: null,
          cardRevision: null,
          body: 'Check fresh completion selection after A2 narrowed.',
        },
      })
    );
    let freshCompReq:
      | {
          exactIntent: {
            candidate: {
              acceptedCards: Array<{ cardId: string }>;
              unresolvedWork: string[];
            };
          };
        }
      | undefined;
    await expect
      .poll(async () => {
        const v = ok(await wCall('goal.read', goal.address, owner));
        freshCompReq = v.requests.find(
          (req: { state: string; operation: string }) =>
            req.state === 'pending' && req.operation === 'goal.completion.accept'
        );
        return Boolean(freshCompReq);
      }, patient)
      .toBe(true);
    expect(
      freshCompReq!.exactIntent.candidate.acceptedCards.some(
        (entry) => entry.cardId === card3.cardId
      )
    ).toBe(false);
    expect(
      freshCompReq!.exactIntent.candidate.unresolvedWork.some((line) => line.includes(card3.cardId))
    ).toBe(true);

    // 7. Public board history (all thread.items, thread.timeline, plus turn.read and thread.item-body on card2 board-change audits)
    //    omits protected Knowledge page and upstream-input references.
    for (const reader of [member, owner]) {
      const items = ok(
        await wCall('thread.items', { threadId: goal.address.threadId }, reader)
      ).items;
      const allItemsText = JSON.stringify(items);
      expect(allItemsText).not.toContain('designatedKnowledgePages');
      expect(allItemsText).not.toContain('later-masked-guide');
      expect(allItemsText).not.toContain(laterRestrictedPin.itemId);
      const timeline = ok(
        await wCall('thread.timeline', { threadId: goal.address.threadId }, reader)
      );
      const timelineText = JSON.stringify(timeline);
      expect(timelineText).not.toContain('later-masked-guide');
      expect(timelineText).not.toContain(laterRestrictedPin.itemId);
      for (const targetItem of card2AuditItems) {
        const turn = ok(
          await wCall(
            'turn.read',
            { threadId: goal.address.threadId, turnId: targetItem.turnId },
            reader
          )
        );
        const turnText = JSON.stringify(turn);
        expect(turnText).not.toContain('later-masked-guide');
        expect(turnText).not.toContain(laterRestrictedPin.itemId);
        const itemBodyReply = await wCall(
          'thread.item-body',
          { threadId: goal.address.threadId, turnId: targetItem.turnId, itemId: targetItem.id },
          reader
        );
        expect(itemBodyReply.status).toBe(200);
        const itemBodyText = JSON.stringify(itemBodyReply.body);
        expect(itemBodyText).not.toContain('later-masked-guide');
        expect(itemBodyText).not.toContain(laterRestrictedPin.itemId);
      }
    }

    // 8. Finished Goal stays finished when cited source is narrowed afterwards.
    const evidenceSourceView = ok(
      await wCall('goal.create', { intent: 'Evidence source to narrow after completion' })
    );
    const evidenceAddr = {
      threadId: evidenceSourceView.goal.threadId as string,
      goalId: evidenceSourceView.goal.goalId as string,
    };
    ok(
      await wCall('goal.entry.add', {
        ...evidenceAddr,
        entry: {
          goalId: evidenceAddr.goalId,
          kind: 'note',
          cardId: null,
          cardRevision: null,
          body: 'Signed acceptance log',
        },
      })
    );
    const evidenceItem = ok(
      await wCall('thread.items', { threadId: evidenceAddr.threadId })
    ).items.find(
      (entry: { goalEntry?: { body?: string } }) =>
        entry.goalEntry?.body === 'Signed acceptance log'
    );
    let finishedSubmitted = false;
    otherGoalAnswer = (request) => {
      if (!request.raw.includes('Finished Goal stays finished')) return { text: 'Noted.' };
      if (lastToolResult(request)) return { text: 'Finished candidate submitted.' };
      if (!finishedSubmitted) {
        finishedSubmitted = true;
        return {
          toolCalls: [
            {
              name: 'goal_completion_accept',
              arguments: {
                candidate: {
                  intent: 'Finished Goal stays finished',
                  intentRevision: 0,
                  evidence: [{ kind: 'item', id: evidenceItem.id }],
                  unresolvedWork: [],
                  summary: 'Completed with signed log.',
                },
              },
            },
          ],
        };
      }
      return { text: 'Noted.' };
    };
    const finishedGoalReq = randomUUID();
    const finishedGoalView = ok(
      await wCall('goal.create', { intent: 'Finished Goal stays finished' }, owner, finishedGoalReq)
    );
    const finishedAddr = {
      threadId: finishedGoalView.goal.threadId as string,
      goalId: finishedGoalView.goal.goalId as string,
    };
    let compPending: { requestId: string; turnId: string } | undefined;
    await expect
      .poll(async () => {
        const v = ok(await wCall('goal.read', finishedAddr, owner));
        compPending = v.requests.find(
          (req: { state: string; operation: string }) =>
            req.state === 'pending' && req.operation === 'goal.completion.accept'
        );
        return Boolean(compPending);
      }, patient)
      .toBe(true);
    ok(
      await wCall('approval.respond', {
        threadId: finishedAddr.threadId,
        turnId: compPending!.turnId,
        approvalRequestId: compPending!.requestId,
        decision: 'granted',
      })
    );
    expect(ok(await wCall('goal.read', finishedAddr, owner)).goal.disposition).toMatchObject({
      kind: 'accepted',
    });
    await restrictThread(goal.core(), workspaceId, owner, {
      target: evidenceAddr.threadId,
      readers: [owner],
      actions: ['thread.read', 'turn.run', 'workspace.write'],
    });
    const finishedAfterNarrow = ok(await wCall('goal.read', finishedAddr, member));
    expect(finishedAfterNarrow.goal.disposition).toMatchObject({ kind: 'accepted' });
    expect(JSON.stringify(finishedAfterNarrow)).not.toContain(evidenceItem.id);
    expect(JSON.stringify(finishedAfterNarrow.goal.disposition)).toMatch(UNAVAILABLE_ATTACHMENT);
    expect(openSourceId).toBeTruthy();
  } finally {
    releaseSettledTurn?.();
    await workerProvider.close();
  }
}, 240_000);

it('keeps an existing restricted Goal closed to unnamed readers, refuses new links until lifted, and still allows named readers to read, stop, and complete', async () => {
  const goalToStop = await createOpenGoal('Existing restricted Goal to stop');
  const realCard = ok(
    await call('goal.card.create', {
      ...goalToStop,
      description: 'Restricted Goal real card',
      disposition: 'selected',
    })
  ).cards[0];
  expect(realCard?.cardId).toBeTruthy();
  await restrictThread(core, team.workspaceId, team.owner, {
    target: goalToStop.threadId,
    readers: [team.owner],
    actions: ['thread.read', 'turn.run', 'workspace.write', 'approval.respond'],
  });

  // Positive control: named owner reads the real card's graph on the restricted Goal.
  expect(
    (await call('goal.graph', { ...goalToStop, cardId: realCard.cardId }, team.owner)).status
  ).toBe(200);

  // Never becomes visible to unnamed member or unnamed administrator.
  for (const unnamed of [team.member, team.administrator]) {
    expect([403, 404]).toContain((await call('goal.read', goalToStop, unnamed)).status);
    expect([403, 404]).toContain(
      (await call('goal.graph', { ...goalToStop, cardId: realCard.cardId }, unnamed)).status
    );
  }

  // Named owner can read it, but new links (conversation link, new delegation) are refused while restricted.
  const openThreadForDelegation = ok(
    await call('thread.create', { name: 'Open external thread', visibility: 'workspace' })
  ).id as string;
  const stopBefore = ok(await call('goal.read', goalToStop, team.owner));
  expectWorkspaceBoundaryRefusal(
    await call('goal.conversation.link', {
      ...goalToStop,
      title: 'Blocked link on restricted Goal',
    }),
    'restricted Goal new conversation link'
  );
  expectWorkspaceBoundaryRefusal(
    await call('goal.intent.revise', {
      ...goalToStop,
      intent: stopBefore.goal.intent,
      expectedRevision: stopBefore.goal.intentRevision,
      delegation: workerDelegation(team.workspaceId, goalToStop.goalId, {
        resources: [
          {
            kind: 'container',
            container: {
              kind: 'thread',
              id: openThreadForDelegation,
              owner: { kind: 'workspace', workspaceId: team.workspaceId },
            },
          },
        ],
      }),
    }),
    'restricted Goal new delegation resource'
  );

  // Named owner can still stop it.
  expect(
    (
      await call('goal.cancel', {
        ...goalToStop,
        expectedRevision: stopBefore.goal.changeRevision,
        reason: 'Retiring restricted Goal.',
      })
    ).status
  ).toBe(200);

  // Named owner can revoke delegation and complete a restricted Goal without new links,
  // while attaching external open evidence to completion is refused.
  provider.answer = () => ({ text: 'Noted.' });
  const openEvidenceGoal = await createOpenGoal('Open external evidence source');
  const openExternalPin = await createNotePin(
    openEvidenceGoal,
    'Open external completion evidence'
  );
  const goalToComplete = await createOpenGoal('Existing restricted Goal to complete');
  const beforeRestrictComplete = ok(await call('goal.read', goalToComplete, team.owner)).goal;
  ok(
    await call('goal.intent.revise', {
      ...goalToComplete,
      intent: beforeRestrictComplete.intent,
      expectedRevision: beforeRestrictComplete.intentRevision,
      delegation: workerDelegation(team.workspaceId, goalToComplete.goalId),
    })
  );
  await expect
    .poll(async () => {
      const v = ok(await call('goal.read', goalToComplete, team.owner));
      return v.goal.consideredRevision === v.goal.changeRevision;
    }, patient)
    .toBe(true);
  await restrictThread(core, team.workspaceId, team.owner, {
    target: goalToComplete.threadId,
    readers: [team.owner],
    actions: ['thread.read', 'turn.run', 'workspace.write', 'approval.respond'],
  });
  // Revoking delegation on a restricted Goal still succeeds.
  const restrictedBeforeRevoke = ok(await call('goal.read', goalToComplete, team.owner)).goal;
  expect(
    (
      await call('goal.intent.revise', {
        ...goalToComplete,
        intent: restrictedBeforeRevoke.intent,
        expectedRevision: restrictedBeforeRevoke.intentRevision,
        delegation: null,
      })
    ).status
  ).toBe(200);
  const restrictedView = ok(await call('goal.read', goalToComplete, team.owner));
  let externalEvidenceRefusal: unknown;
  let restrictedCompStep = 0;
  provider.answer = (request) => {
    if (!request.raw.includes(goalToComplete.goalId)) return { text: 'Noted.' };
    const result = lastToolResult(request);
    if (result && restrictedCompStep === 1) {
      externalEvidenceRefusal = result;
      restrictedCompStep = 2;
      return {
        toolCalls: [
          {
            name: 'goal_completion_accept',
            arguments: {
              candidate: {
                intent: restrictedView.goal.intent,
                intentRevision: restrictedView.goal.intentRevision,
                evidence: [],
                unresolvedWork: ['Signed harbour chart'],
                summary: 'Completed directly by named owner.',
              },
            },
          },
        ],
      };
    }
    if (result) return { text: 'Restricted completion submitted.' };
    if (restrictedCompStep === 0) {
      restrictedCompStep = 1;
      return {
        toolCalls: [
          {
            name: 'goal_completion_accept',
            arguments: {
              candidate: {
                intent: restrictedView.goal.intent,
                intentRevision: restrictedView.goal.intentRevision,
                evidence: [{ kind: 'item', id: openExternalPin.itemId }],
                unresolvedWork: [],
                summary: 'Attempted completion with external open evidence.',
              },
            },
          },
        ],
      };
    }
    return { text: 'Noted.' };
  };
  ok(
    await call('goal.entry.add', {
      ...goalToComplete,
      entry: {
        goalId: goalToComplete.goalId,
        kind: 'note',
        cardId: null,
        cardRevision: null,
        body: 'Ready to accept restricted Goal completion.',
      },
    })
  );
  let compReq: { requestId: string; turnId: string } | undefined;
  await expect
    .poll(async () => {
      const v = ok(await call('goal.read', goalToComplete, team.owner));
      compReq = v.requests.find(
        (req: { state: string; operation: string }) =>
          req.state === 'pending' && req.operation === 'goal.completion.accept'
      );
      return Boolean(compReq);
    }, patient)
    .toBe(true);
  expect(externalEvidenceRefusal).toMatchObject({ code: 'goal_workspace_visibility_required' });
  provider.answer = () => ({ text: 'Completion settled.' });
  const granted = await call('approval.respond', {
    threadId: goalToComplete.threadId,
    turnId: compReq!.turnId,
    approvalRequestId: compReq!.requestId,
    decision: 'granted',
  });
  expect(granted.status).toBe(200);
  expect(ok(await call('goal.read', goalToComplete, team.owner)).goal.disposition).toMatchObject({
    kind: 'accepted',
    actorId: team.owner.userId,
  });
}, 180_000);

it('bounds a Worker to its Task scope on Goal reads and graphs and returns concise receipts from Worker Goal writes', async () => {
  const workerProvider = await startModelProvider();
  try {
    const seed = await seedWorkers(workerProvider);
    const { workspaceId } = seed.team;
    const resources = [
      'work_goal_read',
      'work_goal_graph',
      'work_goal_entry_add',
      'work_goal_card_propose',
    ].map((name) => toolResource(workspaceId, name));

    let dispatched = false;
    const goal = await openGoal(
      seed,
      workerProvider,
      ({ record }) => {
        if (dispatched) return { text: 'Waiting.' };
        const cardA = record.cards.find(
          (entry: { description: string }) => entry.description === 'Build harbour buoy'
        );
        if (!cardA) return { text: 'Waiting.' };
        dispatched = true;
        return dispatchFor(
          record,
          cardA.description,
          { cardId: cardA.cardId, cardRevision: cardA.revision },
          resources
        );
      },
      seed.team.owner,
      { resources }
    );

    const nb = openNotebook(goal.core, workspaceId, seed.team.owner);
    ok(
      await nb.create('buoy-spec-guide', workspacePage(workspaceId, 'Buoy guide', 'Public spec.'))
    );
    ok(
      await nb.create(
        'sibling-scope-guide',
        workspacePage(workspaceId, 'Sibling guide', 'Unrelated sibling guide.')
      )
    );

    // Create in-scope parent and unrelated sibling chain U -> V BEFORE creating cardA so all exist at dispatch time.
    const withParent = ok(
      await goal.call('goal.card.create', {
        ...goal.address,
        description: 'Harbour buoy specification',
        disposition: 'selected',
      })
    );
    const cardParent = withParent.cards.find(
      (entry: { description: string }) => entry.description === 'Harbour buoy specification'
    );
    const withU = ok(
      await goal.call('goal.card.create', {
        ...goal.address,
        description: 'Unrelated sibling expansion',
        disposition: 'selected',
        designatedKnowledgePages: ['sibling-scope-guide'],
      })
    );
    const cardU = withU.cards.find(
      (entry: { description: string }) => entry.description === 'Unrelated sibling expansion'
    );
    const withV = ok(
      await goal.call('goal.card.create', {
        ...goal.address,
        description: 'Unrelated sibling follow-up',
        disposition: 'selected',
        dependsOn: [cardU.cardId],
      })
    );
    const cardV = withV.cards.find(
      (entry: { description: string }) => entry.description === 'Unrelated sibling follow-up'
    );
    expect(cardV).toBeDefined();

    const withA = ok(
      await goal.call('goal.card.create', {
        ...goal.address,
        description: 'Build harbour buoy',
        disposition: 'selected',
        parentCardId: cardParent.cardId,
        designatedKnowledgePages: ['buoy-spec-guide'],
      })
    );
    const cardA = withA.cards.find(
      (entry: { description: string }) => entry.description === 'Build harbour buoy'
    );

    const worker = await goal.worker();

    // 1. Actual Worker input and staged goal-card-context.md include assigned work and omit unrelated sibling cards and their pages.
    expect(worker.input).toContain('Build harbour buoy');
    expect(worker.input).not.toContain('Unrelated sibling expansion');
    expect(worker.input).not.toContain('Unrelated sibling follow-up');
    expect(worker.input).not.toContain('sibling-scope-guide');
    const contextPath = `context/${workerSessionInputPaths(worker.lineage.launchId).contextRelativePath}/goal-card-context.md`;
    expect(worker.place.files.has(contextPath)).toBe(true);
    const cardContext = worker.place.files.get(contextPath)!.toString('utf8');
    expect(cardContext).toContain('Build harbour buoy');
    expect(cardContext).toContain(cardA.cardId);
    expect(cardContext).toContain('Harbour buoy specification');
    expect(cardContext).not.toContain('Unrelated sibling expansion');
    expect(cardContext).not.toContain('Unrelated sibling follow-up');
    expect(cardContext).not.toContain('sibling-scope-guide');

    // 2. Worker receives clean Task-scoped board on work_goal_read (no unrelated sibling chain, no detailsWithheld).
    const workerRead = (await useTool(worker, 'work_goal_read', {})) as Record<string, unknown>;
    expect(workerRead).not.toHaveProperty('code');
    expect(workerRead).not.toHaveProperty('detailsWithheld');
    const workerReadText = JSON.stringify(workerRead);
    expect(workerReadText).toContain(cardA.cardId);
    expect(workerReadText).not.toContain('Unrelated sibling expansion');
    expect(workerReadText).not.toContain('Unrelated sibling follow-up');
    expect(workerReadText).not.toContain('sibling-scope-guide');

    // 3. In-scope work_goal_graph returns cardA's parent ancestor; out-of-scope probe for cardV never discloses cardU.
    const inScopeGraph = (await useTool(worker, 'work_goal_graph', {
      cardId: cardA.cardId,
    })) as { ancestors?: string[]; code?: string };
    expect(inScopeGraph).not.toHaveProperty('code');
    expect(inScopeGraph.ancestors ?? []).toContain(cardParent.cardId);

    const outOfScopeGraph = (await useTool(worker, 'work_goal_graph', {
      cardId: cardV.cardId,
    })) as Record<string, unknown>;
    expect(JSON.stringify(outOfScopeGraph)).not.toContain(cardU.cardId);

    // 4. Worker write tools return concise receipts matching the real stored note and proposed card (not full boards).
    const entryReceipt = (await useTool(worker, 'work_goal_entry_add', {
      requestId: randomUUID(),
      entry: {
        goalId: goal.address.goalId,
        cardId: cardA.cardId,
        cardRevision: cardA.revision,
        kind: 'note',
        body: 'Buoy frame assembled.',
      },
    })) as Record<string, unknown>;
    expect(entryReceipt).not.toHaveProperty('code');
    expect(entryReceipt).not.toHaveProperty('cards');
    expect(entryReceipt).not.toHaveProperty('tasks');
    expect(entryReceipt).not.toHaveProperty('requests');
    expect(entryReceipt).not.toHaveProperty('board');
    expect(entryReceipt).not.toHaveProperty('goal');

    const proposeReceipt = (await useTool(worker, 'work_goal_card_propose', {
      requestId: randomUUID(),
      description: 'Paint buoy mast',
    })) as Record<string, unknown>;
    expect(proposeReceipt).not.toHaveProperty('code');
    expect(proposeReceipt).not.toHaveProperty('cards');
    expect(proposeReceipt).not.toHaveProperty('tasks');
    expect(proposeReceipt).not.toHaveProperty('requests');
    expect(proposeReceipt).not.toHaveProperty('board');
    expect(proposeReceipt).not.toHaveProperty('goal');

    // Verify both writes actually landed and their stored identities match the returned receipts.
    const workerItems = await goal.items(worker.lineage.threadId);
    const postedNote = workerItems.find(
      (item: { id?: string; goalEntry?: { body?: string } }) =>
        item.goalEntry?.body === 'Buoy frame assembled.'
    );
    expect(postedNote).toBeDefined();
    expect(entryReceipt).toEqual({
      recorded: true,
      goalId: goal.address.goalId,
      cardId: cardA.cardId,
      threadId: postedNote.threadId,
      turnId: postedNote.turnId,
    });

    const afterBoard = await goal.read();
    const proposedCard = afterBoard.cards.find(
      (entry: { cardId: string; description: string; disposition: string }) =>
        entry.description === 'Paint buoy mast' && entry.disposition === 'proposed'
    );
    expect(proposedCard).toBeDefined();
    expect(proposeReceipt).toEqual({
      recorded: true,
      goalId: goal.address.goalId,
      cardId: proposedCard.cardId,
      disposition: 'proposed',
    });
  } finally {
    await workerProvider.close();
  }
}, 180_000);
