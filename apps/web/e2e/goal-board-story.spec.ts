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

  // 1. Sign in and create a living-board Goal through the New Goal dialog (no permission preselected).
  await signInStandInOwner(stack, page);
  await page.goto(`${stack.webUrl}/`);
  await page.getByRole('button', { name: `${demo.workspaceName} options` }).click();
  await page.getByRole('menuitem', { name: 'New Goal' }).click();
  const newGoalDialog = page.getByRole('dialog', { name: 'New Goal' });
  await expect(newGoalDialog).toBeVisible({ timeout: 15_000 });
  const optInBox = newGoalDialog.getByRole('checkbox', {
    name: 'Give the Coordinator permission to start Workers now',
  });
  await expect(optInBox).not.toBeChecked();
  await expect(
    newGoalDialog.getByText(/Without permission, no Worker work starts yet\./)
  ).toBeVisible();
  await newGoalDialog.getByLabel('Goal intent').fill('Publish the trail field guide');
  await newGoalDialog.getByRole('button', { name: 'Create Goal' }).click();

  await expect(
    page.getByRole('heading', { level: 1, name: 'Publish the trail field guide' })
  ).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('No active permission', { exact: true })).toBeVisible();
  const goalThreadMatch = /\/w\/[^/]+\/t\/([^/?#]+)/.exec(page.url());
  if (!goalThreadMatch?.[1]) {
    throw new Error(`Expected Goal route URL after creation, got: ${page.url()}`);
  }
  const goalThreadId = goalThreadMatch[1];
  const initialView = GoalViewSchema.parse(
    await operation('goal.read', { workspaceId, threadId: goalThreadId })
  );
  if (!initialView.goal) throw new Error('Expected created Goal from goal.read.');
  const goalId = initialView.goal.goalId;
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

  // Add one selected card through the page, then grant permission for that card and all cards below it.
  await page.getByLabel('New card description').fill('Draft trail map sheet');
  await page.getByLabel('Line (optional)').fill('Maps');
  await page.getByLabel('Labels (optional, comma-separated)').fill('cartography');
  await page.getByRole('button', { name: 'Add card' }).click();
  await expect(page.getByRole('heading', { level: 3, name: 'Draft trail map sheet' })).toBeVisible({
    timeout: 15_000,
  });
  const afterCard = await read();
  const mapCard = afterCard.cards.find((card) => card.description === 'Draft trail map sheet')!;
  const { cardId, revision: cardRevision } = mapCard;

  const permSection = page.getByRole('region', { name: 'Coordinator permission' });
  await permSection.getByRole('button', { name: 'Grant permission' }).click();
  await permSection.getByText('One card and all cards below it', { exact: true }).click();
  await permSection.getByLabel('Card to cover (and all cards below it)').selectOption(cardId);
  await permSection.getByRole('checkbox', { name: new RegExp(WORKER_AGENT) }).check();
  await permSection.getByRole('checkbox', { name: /Start and continue Worker runs/ }).check();
  await permSection
    .getByRole('checkbox', { name: /Let Workers use allowed Workspace tools/ })
    .check();
  await expect(
    permSection.getByText(/Covers “Draft trail map sheet” and all cards below it\./)
  ).toBeVisible();
  await permSection.getByRole('button', { name: 'Save permission' }).click();
  await expect(page.getByText('Allowed: Draft trail map sheet and sub-cards')).toBeVisible({
    timeout: 15_000,
  });
  await expect(permSection.getByText('Coordinator permission granted.')).toBeVisible();
  await waitCoordinatorIdle(goalThreadId);

  // Let the Coordinator dispatch the first Worker Turn under the page-granted card permission.
  let initialDispatched = false;
  const dispatchIntentRevision = (await read()).goal!.intentRevision;

  const dispatchRequest = (objective: string) => ({
    objective,
    acceptanceCriteria: ['Complete the card as specified.'],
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

  // Open the refreshed Goal board page and confirm the Worker turn is visible.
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

  // Propose a board change with a replacement and group (wave) on a separate card so approval
  // discloses exact replacement titles, group, and small IDs before Approve.
  const { cards } = GoalViewSchema.parse(
    await operation('goal.card.create', {
      ...address,
      description: 'Proofread the index',
      line: 'Editing',
      disposition: 'backlog',
    })
  );
  const index = cards.find((card) => card.description === 'Proofread the index')!;
  const replacementOps = [
    {
      op: 'card.create' as const,
      tempId: 'index-v2',
      description: 'Check every index page number',
      line: 'Editing',
      wave: 'Final check',
      disposition: 'backlog' as const,
    },
    {
      op: 'card.replace' as const,
      sources: [{ cardId: index.cardId, expectedRevision: index.revision }],
      replacementCardIds: ['index-v2'],
      reason: 'Use a more specific verification check',
    },
  ];
  const proposed = GoalViewSchema.parse(
    await operation('goal.change.propose', {
      ...address,
      summary: 'Replace index check with page-by-page verification',
      applyDirectly: false,
      operations: replacementOps,
    })
  );
  expect(proposed.cards).toEqual(cards);
  expect(proposed.requests).toMatchObject([
    { state: 'pending', exactIntent: { operations: replacementOps } },
  ]);

  await page.goto(boardUrl);
  const board = page.getByRole('region', { name: 'Goal board' });
  await expect(
    board.getByText('Replace index check with page-by-page verification', { exact: true })
  ).toBeVisible({ timeout: 15_000 });
  const decisionArticle = board.getByRole('article').first();
  await expect(decisionArticle.getByText('Group:')).toBeVisible();
  await expect(decisionArticle.getByText('Final check')).toBeVisible();
  await expect(decisionArticle.getByText('Replaces:')).toBeVisible();
  await expect(decisionArticle.getByText('Proofread the index')).toBeVisible();
  await expect(decisionArticle.getByText('Replaced by:')).toBeVisible();
  await expect(decisionArticle.getByText('Check every index page number').first()).toBeVisible();
  await decisionArticle.getByRole('button', { name: 'Approve', exact: true }).click();

  await expect(
    board.getByRole('heading', { level: 3, name: 'Check every index page number' })
  ).toBeVisible({ timeout: 15_000 });
  const afterApproval = await read();
  expect(afterApproval.requests).toMatchObject([
    { requestId: proposed.requests[0]!.requestId, resolution: 'granted' },
  ]);
  const replacedCard = afterApproval.cards.find((card) => card.cardId === index.cardId)!;
  expect(replacedCard.replacedBy).toHaveLength(1);
  expect(
    afterApproval.cards.find((card) => card.description === 'Check every index page number')
  ).toMatchObject({ wave: 'Final check' });
  expect(afterApproval.cards.find((card) => card.cardId === cardId)).toMatchObject({
    revision: cardRevision,
  });
  await waitCoordinatorIdle(goalThreadId);

  // Filter the loaded board by label across lines, then clear.
  const filterBox = board.getByRole('textbox', { name: 'Filter board' });
  await filterBox.fill('cartography');
  await expect(
    board.getByRole('heading', { level: 3, name: 'Draft trail map sheet' })
  ).toBeVisible();
  await expect(
    board.getByRole('heading', { level: 3, name: 'Check every index page number' })
  ).toHaveCount(0);
  await board.getByRole('button', { name: 'Clear filter' }).click();
  await expect(
    board.getByRole('heading', { level: 3, name: 'Check every index page number' })
  ).toBeVisible();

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

  // Take back Coordinator permission in one step from the Goal page and verify Core state.
  const permAfterReload = page.getByRole('region', { name: 'Coordinator permission' });
  await permAfterReload.getByRole('button', { name: 'Take back permission' }).click();
  await expect(
    permAfterReload.getByText(
      'Coordinator permission taken back. No new Worker runs can start under it.'
    )
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('No active permission', { exact: true })).toBeVisible();
  expect((await read()).goal?.delegationRevision).toBeNull();

  // Pause and resume the Goal directly on the Goal page.
  await page.getByLabel('Pause reason').fill('Waiting for field survey');
  await page.getByRole('button', { name: 'Pause Goal' }).click();
  await expect(page.getByText('Paused: Waiting for field survey', { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await page.getByRole('button', { name: 'Resume Goal' }).click();
  await expect(page.getByRole('button', { name: 'Pause Goal' })).toBeVisible({ timeout: 15_000 });

  // Record an accepted delivery for Turn 2 and accept Goal completion through the UI.
  const secondTurnId = host.turns[1]!.lineage.turnId;
  const secondDraft = (await items(firstTaskThreadId)).find(
    (item) =>
      item.turnId === secondTurnId &&
      item.type === 'assistant-message' &&
      item.text === 'Draft 2 of the trail map includes the scale bar.'
  );
  expect(secondDraft).toBeTruthy();
  await operation('goal.entry.add', {
    ...address,
    entry: {
      goalId,
      cardId,
      cardRevision,
      kind: 'review',
      outcome: 'accept',
      category: 'quality',
      deliveryItemId: secondDraft!.id,
      deliveryDigest: `sha256:${sha256CanonicalJson(secondDraft)}`,
      body: 'Scale bar verified.',
    },
  });
  await page.reload();
  await expect(cardItem.getByText('Accepted delivery recorded.', { exact: true })).toBeVisible({
    timeout: 15_000,
  });

  // Have the Coordinator propose completion acceptance, then accept completion from the board UI.
  const completionIntentRevision = (await read()).goal!.intentRevision;
  let completionProposed = false;
  coordinatorBehavior = (request) => {
    const last = lastToolResult(request);
    if (last && typeof last === 'object' && 'code' in last) toolErrors.push(last);
    if (!completionProposed && last === undefined) {
      completionProposed = true;
      return {
        toolCalls: [
          {
            name: 'goal_completion_accept',
            arguments: {
              candidate: {
                intent: 'Publish the trail field guide',
                intentRevision: completionIntentRevision,
                evidence: [{ kind: 'item', id: secondDraft!.id }],
                unresolvedWork: [],
                summary: 'Trail map sheet with scale bar accepted.',
              },
            },
          },
        ],
      };
    }
    return { text: 'Completion proposed for acceptance.' };
  };
  await waitCoordinatorIdle(goalThreadId);
  await operation('goal.entry.add', {
    ...address,
    entry: {
      goalId,
      cardId: null,
      cardRevision: null,
      kind: 'note',
      body: 'Propose Goal completion now that the trail map sheet is accepted.',
    },
  });
  await expect
    .poll(
      async () => {
        if (toolErrors.length > 0) throw new Error(`Tool error: ${JSON.stringify(toolErrors)}`);
        return (await read()).requests.some((r) => r.state === 'pending');
      },
      { timeout: 30_000 }
    )
    .toBe(true);
  await waitCoordinatorIdle(goalThreadId);
  await page.reload();
  await expect(page.getByRole('heading', { level: 3, name: 'Completion acceptance' })).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole('button', { name: 'Accept completion', exact: true }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Accepted completion' })).toBeVisible({
    timeout: 15_000,
  });
  expect((await read()).goal?.disposition?.kind).toBe('accepted');

  await page.screenshot({
    path: test.info().outputPath('goal-board-story-final.png'),
    fullPage: true,
  });
});
