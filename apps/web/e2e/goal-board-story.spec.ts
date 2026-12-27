import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { GoalViewSchema } from '@openkit/protocol/retained';
import { expect, test } from '@playwright/test';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  toolNames,
} from '../../nanocore/src/test-support/model-provider-stub.js';
import { accepted, WORKER_AGENT } from '../../nanocore/src/test-support/outside-host.js';
import { ownerOperations } from './_lib/person-operations.js';
import { type IsolatedWebStack, signInStandInOwner, startWorkerWebStack } from './_lib/servers.js';

let stack: IsolatedWebStack | null = null;
test.afterEach(async () => {
  await stack?.stop();
  stack = null;
});

test('A-FLT-57/A-WRK-16: the board supports a parallel question, an exact edit and a return to the same Worker Thread', async ({
  page,
}) => {
  test.setTimeout(240_000);
  stack = await startWorkerWebStack();
  const { demo, host, owner, provider } = stack;
  if (!demo || !host || !owner || !provider) {
    throw new Error('Expected Demo Workspace, Host, owner, and stand-in ModelProvider.');
  }
  const { workspaceId } = demo;
  const operation = ownerOperations(stack);

  let coordinatorBehavior: (request: ModelRequest) => ReturnType<ModelProvider['answer']> = () => ({
    text: 'Idle.',
  });
  const toolErrors: unknown[] = [];

  provider.answer = (request) => {
    const tools = toolNames(request);
    if (tools.includes('knowledge_result')) {
      return {
        toolCalls: [
          {
            name: 'knowledge_result',
            arguments: { answer: 'Noted.', citationIds: [], uncertainty: 'None.' },
          },
        ],
      };
    }
    if (tools.includes('goal_task_dispatch')) {
      return coordinatorBehavior(request);
    }
    if (request.raw.includes('human-conversation')) {
      return { text: 'Parallel status: Map sheet finished draft 1 and board is active.' };
    }
    return { text: 'Answered.' };
  };

  let workerTurnCount = 0;
  host.worker = async (turn) => {
    workerTurnCount += 1;
    await turn.start();
    turn.say(
      workerTurnCount === 1
        ? 'Draft 1 of the trail map is ready.'
        : 'Draft 2 of the trail map includes the scale bar.'
    );
    accepted(await turn.finish());
  };

  const waitCoordinatorIdle = async (threadId: string) => {
    await expect
      .poll(
        async () => {
          if (host.failure) throw host.failure;
          const res = (await operation('conversation.targets', {
            workspaceId,
            threadId,
          })) as { targets: Array<{ kind: string; availability: string }> };
          return res.targets.find((t) => t.kind === 'goal-coordinator')?.availability;
        },
        { timeout: 30_000 }
      )
      .toBe('available');
  };

  // 1. Create a living-board Goal (no upfront Plan) with whole-Goal human delegation.
  const created = (await operation('goal.create', {
    workspaceId,
    intent: 'Publish the trail field guide',
    goalMode: 'convergent',
  })) as { goal: { goalId: string; threadId: string; intentRevision: number } };
  const goalId = created.goal.goalId;
  const goalThreadId = created.goal.threadId;
  const address = { workspaceId, threadId: goalThreadId, goalId };
  const read = async () => GoalViewSchema.parse(await operation('goal.read', address));
  const items = async (threadId: string) =>
    (await operation('thread.items', { workspaceId, threadId })).items as Array<{
      id: string;
      turnId: string;
      type: string;
      text?: string;
      goalEntry?: { kind: string };
    }>;
  await waitCoordinatorIdle(goalThreadId);

  const delegated = (await operation('goal.intent.revise', {
    workspaceId,
    threadId: goalThreadId,
    goalId,
    expectedRevision: created.goal.intentRevision,
    intent: 'Publish the trail field guide',
    delegation: {
      rootCardId: null,
      scope: {
        subjects: [{ kind: 'agent', id: WORKER_AGENT }],
        resources: [
          {
            kind: 'container',
            container: { kind: 'goal', id: goalId, owner: { kind: 'workspace', workspaceId } },
          },
          {
            kind: 'container',
            container: {
              kind: 'workspace',
              id: workspaceId,
              owner: { kind: 'workspace', workspaceId },
            },
          },
        ],
        actions: ['turn.run', 'tool.use'],
      },
    },
  })) as { goal: { intentRevision: number } };
  await waitCoordinatorIdle(goalThreadId);

  // Add one selected card and let the Coordinator dispatch its first Worker Turn.
  let initialDispatched = false;
  const dispatchIntentRevision = delegated.goal.intentRevision;

  const withCard = (await operation('goal.card.create', {
    workspaceId,
    threadId: goalThreadId,
    goalId,
    description: 'Draft trail map sheet',
    line: 'Maps',
    disposition: 'selected',
  })) as { cards: Array<{ cardId: string; revision: number; description: string }> };
  const { cardId, revision: cardRevision } = withCard.cards[0]!;

  const dispatchRequest = (objective: string) => ({
    objective,
    acceptanceCriteria: ['Complete the card as specified.'],
    contextRefs: [{ kind: 'thread', id: goalThreadId }],
    resources: [
      {
        kind: 'policy',
        resource: {
          kind: 'container',
          container: { kind: 'goal', id: goalId, owner: { kind: 'workspace', workspaceId } },
        },
        reason: 'Work under the active Goal delegation.',
      },
    ],
    expectedArtifacts: [],
    verification: [{ kind: 'manual', description: 'Verify result.' }],
    reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Review once.' },
    escalationConditions: [],
  });

  coordinatorBehavior = (request) => {
    const last = lastToolResult(request);
    if (last && typeof last === 'object' && 'code' in last) toolErrors.push(last);
    if (!initialDispatched && last === undefined) {
      return {
        toolCalls: [
          {
            name: 'goal_task_dispatch',
            arguments: {
              cardId,
              cardRevision,
              intentRevision: dispatchIntentRevision,
              agentId: WORKER_AGENT,
              request: dispatchRequest('Produce draft 1 of the trail map.'),
            },
          },
        ],
      };
    }
    initialDispatched = true;
    return { text: 'Started draft 1 of trail map.' };
  };

  await operation('goal.entry.add', {
    workspaceId,
    threadId: goalThreadId,
    goalId,
    entry: {
      goalId,
      cardId: null,
      cardRevision: null,
      kind: 'note',
      body: 'Dispatch map sheet draft 1.',
    },
  });

  await expect
    .poll(
      () => {
        if (host.failure) throw host.failure;
        if (toolErrors.length > 0) throw new Error(`Tool error: ${JSON.stringify(toolErrors)}`);
        return host.turns.length;
      },
      { timeout: 30_000 }
    )
    .toBe(1);
  const { threadId: firstTaskThreadId, turnId: firstTurnId } = host.turns[0]!.lineage;
  await expect
    .poll(async () => (await read()).tasks[0]?.turns[0]?.status, { timeout: 30_000 })
    .toBe('completed');
  const draft = (await items(firstTaskThreadId)).find(
    (item) => item.turnId === firstTurnId && item.type === 'assistant-message'
  );
  expect(draft).toMatchObject({ text: 'Draft 1 of the trail map is ready.' });
  await waitCoordinatorIdle(goalThreadId);

  // Sign in and open the Goal board page in Chromium.
  await signInStandInOwner(stack, page);
  const boardUrl = `${stack.webUrl}/w/${workspaceId}/t/${goalThreadId}`;
  await page.goto(boardUrl);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Publish the trail field guide' })
  ).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Draft trail map sheet').first()).toBeVisible();
  await expect(page.getByText('1 turn', { exact: true })).toBeVisible({ timeout: 15_000 });

  // 2. Hold the Coordinator work Turn busy, then write to the Coordinator via the board page
  //    ("Start conversation" -> "Conversation 1") and see the parallel answer while work runs!
  let releaseWorkTurn!: () => void;
  let workTurnHeld = false;
  let workTurnReleased = false;
  const workTurnStarted = new Promise<void>((resolve) => {
    coordinatorBehavior = () => {
      if (!workTurnHeld) {
        workTurnHeld = true;
        resolve();
        return new Promise((done) => {
          releaseWorkTurn = () => {
            workTurnReleased = true;
            done({ text: 'Work turn completed after parallel conversation.' });
          };
        });
      }
      return { text: 'Idle.' };
    };
  });

  await operation('goal.entry.add', {
    workspaceId,
    threadId: goalThreadId,
    goalId,
    entry: {
      goalId,
      cardId: null,
      cardRevision: null,
      kind: 'note',
      body: 'Keep background work Turn active for parallel chat check.',
    },
  });
  await workTurnStarted;

  await page.getByRole('button', { name: 'Start conversation' }).click();
  const convLink = page.getByRole('link', { name: 'Conversation 1' });
  await expect(convLink).toBeVisible({ timeout: 15_000 });
  await convLink.click();

  await expect(page.getByRole('button', { name: /Goal Coordinator/ })).toBeVisible({
    timeout: 15_000,
  });
  const composer = page.getByRole('textbox', { name: 'Message' });
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await composer.fill('How is the field guide progressing while work runs?');
  await page.getByRole('button', { name: 'Send message' }).click({ timeout: 15_000 });

  await expect(
    page.getByText('Parallel status: Map sheet finished draft 1 and board is active.')
  ).toBeVisible({ timeout: 20_000 });
  expect(workTurnReleased).toBe(false);
  const duringWork = await read();
  expect(duringWork.goal?.intentRevision).toBe(dispatchIntentRevision);
  expect(duringWork.conversationThreadIds).toHaveLength(1);
  const [linked] = duringWork.conversationThreadIds;
  expect(linked).not.toBe(goalThreadId);
  expect(await items(linked!)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: 'How is the field guide progressing while work runs?' }),
      expect.objectContaining({
        text: 'Parallel status: Map sheet finished draft 1 and board is active.',
      }),
    ])
  );
  releaseWorkTurn();
  await waitCoordinatorIdle(goalThreadId);

  // Edit a separate card. A changed requirement would invalidate the map delivery before review.
  const { cards } = GoalViewSchema.parse(
    await operation('goal.card.create', {
      ...address,
      description: 'Proofread the index',
      disposition: 'backlog',
    })
  );
  const index = cards.find((card) => card.description === 'Proofread the index')!;
  const edit = {
    op: 'card.edit',
    cardId: index.cardId,
    expectedRevision: index.revision,
    description: 'Check every index page number',
  };
  const proposed = GoalViewSchema.parse(
    await operation('goal.change.propose', {
      ...address,
      summary: 'Clarify the index check',
      applyDirectly: false,
      operations: [edit],
    })
  );
  expect(proposed.cards).toEqual(cards);
  expect(proposed.requests).toMatchObject([
    { state: 'pending', exactIntent: { operations: [edit] } },
  ]);

  await page.goto(boardUrl);
  const board = page.getByRole('region', { name: 'Goal board' });
  await expect(board.getByText('Clarify the index check', { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  const preview = board.getByRole('listitem').filter({ hasText: index.cardId });
  await expect(preview).toBeVisible();
  await expect(preview).toHaveText(`card.edit: card ${index.cardId} · ${edit.description}`);
  await board.getByRole('button', { name: 'Approve', exact: true }).click();

  await expect(board.getByRole('heading', { level: 3, name: edit.description })).toBeVisible({
    timeout: 15_000,
  });
  const afterApproval = await read();
  expect(afterApproval.requests).toMatchObject([
    { requestId: proposed.requests[0]!.requestId, resolution: 'granted' },
  ]);
  expect(afterApproval.cards.find((card) => card.cardId === index.cardId)).toMatchObject({
    description: edit.description,
    revision: index.revision + 1,
  });
  expect(afterApproval.cards.find((card) => card.cardId === cardId)).toMatchObject({
    revision: cardRevision,
  });
  await waitCoordinatorIdle(goalThreadId);

  // A wake alone is not a request for a correction. Only the committed return triggers it.
  let continued = false;
  coordinatorBehavior = async (request) => {
    const last = lastToolResult(request);
    if (last && typeof last === 'object' && 'code' in last) toolErrors.push(last);
    if (!continued && last === undefined) {
      if ((await read()).board?.cardStates[cardId]?.returnCount !== 1)
        return { text: 'Waiting for review.' };
      continued = true;
      return {
        toolCalls: [
          {
            name: 'goal_task_dispatch',
            arguments: {
              cardId,
              cardRevision,
              intentRevision: dispatchIntentRevision,
              threadId: firstTaskThreadId,
              agentId: WORKER_AGENT,
              request: dispatchRequest('Add scale bar to the trail map per formal review return.'),
            },
          },
        ],
      };
    }
    return { text: 'Continued map sheet on the same Task Thread.' };
  };

  const cardItem = page.locator(`#goal-card-${cardId}`);
  await cardItem.getByRole('button', { name: 'Details' }).click();
  await cardItem.getByLabel('Entry kind').selectOption('request-changes');
  await cardItem.getByLabel('Card entry').fill('Add a clear 1:25000 scale bar to the map.');
  await cardItem.getByRole('button', { name: 'Post entry' }).click();

  // The formal return names the exact first answer, not the latest Item in the Thread.
  await expect(cardItem.getByText('Formal returns: 1', { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect
    .poll(
      () => {
        if (host.failure) throw host.failure;
        if (toolErrors.length > 0) throw new Error(`Tool error: ${JSON.stringify(toolErrors)}`);
        return host.turns.length;
      },
      { timeout: 30_000 }
    )
    .toBe(2);
  expect(host.turns[1]!.lineage.threadId).toBe(firstTaskThreadId);

  const reviews = (await items(goalThreadId)).filter((item) => item.goalEntry?.kind === 'review');
  expect(reviews).toMatchObject([
    {
      goalEntry: {
        cardId,
        outcome: 'request-changes',
        deliveryItemId: draft!.id,
        deliveryDigest: `sha256:${sha256CanonicalJson(draft)}`,
        body: 'Add a clear 1:25000 scale bar to the map.',
      },
    },
  ]);
  expect((await read()).tasks).toMatchObject([
    {
      threadId: firstTaskThreadId,
      turns: [
        { turnId: firstTurnId },
        {
          turnId: host.turns[1]!.lineage.turnId,
          attempt: { continuesTurnId: firstTurnId, taskSequence: 2 },
        },
      ],
    },
  ]);
  await page.reload();
  await expect(cardItem.getByText('2 turns', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(cardItem.getByText('Finished', { exact: true }).first()).toBeVisible({
    timeout: 15_000,
  });
  await page.screenshot({
    path: test.info().outputPath('goal-board-story-final.png'),
    fullPage: true,
  });
});
