import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { GoalViewSchema } from '@openkit/protocol/retained';
import { expect, type Page, test } from '@playwright/test';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  toolNames,
} from '../../nanocore/src/test-support/model-provider-stub.js';
import { accepted, WORKER_AGENT } from '../../nanocore/src/test-support/outside-host.js';
import { ownerOperations } from './_lib/person-operations.js';
import {
  completeServerBootstrap,
  type IsolatedWebStack,
  signInStandInOwner,
  startIsolatedWebStack,
  startWorkerWebStack,
} from './_lib/servers.js';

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

test('non-responsible Workspace member proposes a card and posts a note; responsible owner selects it', async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  const PASSWORD = 'OpenKit-goal-member-2026!';
  const OWNER = { email: 'goal-owner@example.test', name: 'Goal Owner' };
  const MEMBER = { email: 'goal-member@example.test', name: 'Goal Teammate' };
  stack = await startIsolatedWebStack({ mode: 'server', openRegistration: true });

  // 1. Bootstrap owner, sign in, and create a team Workspace.
  await completeServerBootstrap(stack, { ...OWNER, password: PASSWORD });
  await page.goto(`${stack.webUrl}/`);
  await expect(page.getByRole('heading', { name: 'Account access' })).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole('textbox', { name: 'Email' }).fill(OWNER.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).last().click();
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible({ timeout: 20_000 });
  await page.goto(`${stack.webUrl}/settings/workspaces/new`);
  await page.getByRole('textbox', { name: 'Name' }).fill('Trail Team');
  const wsResponse = page.waitForResponse(
    (candidate) =>
      new URL(candidate.url()).pathname === '/api/app/operations/workspace.create' &&
      candidate.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Create workspace' }).click();
  const { id: workspaceId } = (await (await wsResponse).json()) as { id: string };
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible({ timeout: 20_000 });

  // 2. Owner creates a Goal through the real Web UI.
  await page.getByRole('button', { name: 'Trail Team options' }).click();
  await page.getByRole('menuitem', { name: 'New Goal' }).click();
  const newGoalDialog = page.getByRole('dialog', { name: 'New Goal' });
  await expect(newGoalDialog).toBeVisible({ timeout: 15_000 });
  await newGoalDialog.getByLabel('Goal intent').fill('Prepare coastal trail maps');
  await newGoalDialog.getByRole('button', { name: 'Create Goal' }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Prepare coastal trail maps' })
  ).toBeVisible({ timeout: 20_000 });
  const goalUrl = page.url();
  const goalThreadMatch = /\/w\/[^/]+\/t\/([^/?#]+)/.exec(goalUrl);
  if (!goalThreadMatch?.[1]) throw new Error(`Expected Goal URL, got: ${goalUrl}`);
  const goalThreadId = goalThreadMatch[1];

  // 3. Sign up a real second member in an isolated browser context and invite/accept into Trail Team.
  const memberContext = await browser.newContext();
  const memberPage = await memberContext.newPage();
  try {
    await memberPage.goto(`${stack.webUrl}/`);
    await expect(memberPage.getByRole('heading', { name: 'Account access' })).toBeVisible({
      timeout: 20_000,
    });
    await memberPage.getByRole('button', { name: 'Sign up' }).click();
    await memberPage.getByRole('textbox', { name: 'Display name' }).fill(MEMBER.name);
    await memberPage.getByRole('textbox', { name: 'Email' }).fill(MEMBER.email);
    await memberPage.getByLabel('Password').fill(PASSWORD);
    await memberPage.getByRole('button', { name: 'Sign up' }).last().click();
    await expect(memberPage.getByRole('main', { name: 'Workspace' })).toBeVisible({
      timeout: 20_000,
    });

    await page.goto(`${stack.webUrl}/settings/account`);
    const invitations = page.getByRole('region', { name: 'Workspace invitations' });
    await invitations.getByRole('textbox', { name: 'Invitee email' }).fill(MEMBER.email);
    const inviteRes = page.waitForResponse(
      (candidate) =>
        new URL(candidate.url()).pathname === '/api/app/operations/workspace.invitation-create' &&
        candidate.request().method() === 'POST'
    );
    await invitations.getByRole('button', { name: 'Create invitation' }).click();
    expect((await inviteRes).ok()).toBe(true);

    await memberPage.goto(`${stack.webUrl}/settings/account`);
    const myInvites = memberPage.getByRole('region', { name: 'My invitations' });
    const row = myInvites.getByRole('row', { name: /pending/i }).first();
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.getByRole('button', { name: 'Accept' }).click();
    await memberPage
      .getByRole('dialog', { name: 'Confirm acceptance' })
      .getByRole('button', { name: 'Confirm', exact: true })
      .click();
    await expect(myInvites.getByRole('row', { name: /accepted/i })).toBeVisible({
      timeout: 20_000,
    });

    // 4. Second member opens the Goal board: sees Propose card (not Add card), no responsible-only controls.
    await memberPage.goto(goalUrl);
    await expect(
      memberPage.getByRole('heading', { level: 1, name: 'Prepare coastal trail maps' })
    ).toBeVisible({ timeout: 20_000 });
    await expect(memberPage.getByRole('heading', { level: 3, name: 'Propose card' })).toBeVisible();
    await expect(memberPage.getByRole('button', { name: 'Add card' })).toHaveCount(0);
    await expect(memberPage.getByRole('button', { name: 'Save intent' })).toHaveCount(0);
    await expect(memberPage.getByRole('button', { name: 'Pause Goal' })).toHaveCount(0);
    await expect(memberPage.getByRole('button', { name: 'Goal settings' })).toHaveCount(0);
    await expect(memberPage.getByRole('button', { name: 'Cancel Goal' })).toHaveCount(0);

    // Propose a card -> succeeds without refusal and appears as Proposed.
    await memberPage.getByLabel('New card description').fill('Add tide chart notes');
    await memberPage.getByRole('button', { name: 'Propose card', exact: true }).click();
    const proposedItem = memberPage.getByRole('listitem', { name: 'Add tide chart notes' });
    await expect(proposedItem).toBeVisible({ timeout: 20_000 });
    await expect(proposedItem.getByText('Proposed', { exact: true })).toBeVisible();

    // Open Details on the proposed card: only Note entry is offered; posting a Note succeeds.
    await proposedItem.getByRole('button', { name: 'Details' }).click();
    await expect(proposedItem.getByRole('button', { name: 'Save card' })).toHaveCount(0);
    await expect(proposedItem.getByRole('button', { name: 'Cancel card' })).toHaveCount(0);
    await expect(proposedItem.getByLabel('Entry kind').locator('option')).toHaveText(['Note']);
    await proposedItem.getByLabel('Card entry').fill('Checked harbour soundings');
    await proposedItem.getByRole('button', { name: 'Post entry' }).click();
    await expect(proposedItem.getByLabel('Card entry')).toHaveValue('', { timeout: 15_000 });
  } finally {
    await memberContext.close();
  }

  // 5. Responsible owner opens the Goal board, sees the Proposed card, and selects it.
  await page.goto(goalUrl);
  const ownerCard = page.getByRole('listitem', { name: 'Add tide chart notes' });
  await expect(ownerCard).toBeVisible({ timeout: 20_000 });
  const ownerCardHeader = ownerCard
    .getByRole('heading', { level: 3, name: 'Add tide chart notes' })
    .locator('..');
  await expect(ownerCardHeader.getByText('Proposed', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add card', exact: true })).toBeVisible();
  await ownerCard.getByRole('button', { name: 'Details' }).click();
  await ownerCard.getByLabel('Disposition').selectOption('selected');
  await ownerCard.getByRole('button', { name: 'Save card' }).click();
  await expect(ownerCardHeader.getByText('Selected', { exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(ownerCard.getByLabel('Disposition')).toHaveValue('selected');

  // Verify persisted card disposition in real Core via owner session cookie.
  const cookies = await page.context().cookies(stack.coreUrl);
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const readRes = await fetch(`${stack.coreUrl}/api/app/operations/goal.read`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: stack.webUrl, cookie: cookieHeader },
    body: JSON.stringify({ workspaceId, threadId: goalThreadId }),
  });
  expect(readRes.status).toBe(200);
  const readView = GoalViewSchema.parse(await readRes.json());
  expect(readView.cards).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        description: 'Add tide chart notes',
        disposition: 'selected',
      }),
    ])
  );
});

async function openPhoneGoal(page: Page, answer: ModelProvider['answer']) {
  await page.setViewportSize({ width: 360, height: 800 });
  stack = await startWorkerWebStack();
  const { demo, provider } = stack;
  if (!demo || !provider) throw new Error('Expected Demo Workspace and stand-in ModelProvider.');
  provider.answer = answer;
  await signInStandInOwner(stack, page);
  await page.goto(`${stack.webUrl}/`);
  await page.waitForURL((url) => url.pathname !== '/');
  await page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('button', { name: 'More', exact: true })
    .click();
  await page.getByRole('button', { name: `${demo.workspaceName} options` }).click();
  await page.getByRole('menuitem', { name: 'New Goal' }).click();
  const dialog = page.getByRole('dialog', { name: 'New Goal' });
  await dialog.getByLabel('Goal intent').fill('Publish a guide');
  await dialog.getByRole('button', { name: 'Create Goal' }).click();
}

test('keeps the Goal heading in view when the Coordinator replies on a phone', async ({ page }) => {
  await openPhoneGoal(page, () => ({ text: 'Ready to plan the guide.' }));
  await expect(page.getByText('Ready to plan the guide.', { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole('heading', { name: 'Publish a guide', level: 1 })).toBeInViewport();
});

test('keeps the accepted result in view when the narrative loads after the decision', async ({
  page,
}) => {
  let proposed = false;
  await openPhoneGoal(page, (request) => {
    if (!proposed && toolNames(request).includes('goal_completion_accept')) {
      proposed = true;
      return {
        toolCalls: [
          {
            name: 'goal_completion_accept',
            arguments: {
              candidate: {
                intent: 'Publish a guide',
                intentRevision: 0,
                evidence: [],
                unresolvedWork: [],
                summary: 'Guide complete.',
              },
            },
          },
        ],
      };
    }
    return { text: 'The guide is ready to review.' };
  });
  const reply = page.getByText('The guide is ready to review.', { exact: true });
  await expect(reply).toBeVisible({ timeout: 30_000 });
  await page.mouse.move(160, 320);
  await page.mouse.wheel(0, 220);
  await expect(
    page.getByRole('heading', { name: 'Publish a guide', level: 1 })
  ).not.toBeInViewport();

  const narrative = Promise.withResolvers<void>();
  await page.route('**/api/app/operations/thread.timeline', async (route) => {
    await narrative.promise;
    await route.continue();
  });
  const acceptedHeading = page.getByRole('heading', { name: 'Accepted completion', level: 2 });
  try {
    await page.reload();
    await page
      .getByRole('button', { name: 'Accept completion', exact: true })
      .click({ timeout: 15000 });
    await expect(acceptedHeading).toBeVisible({ timeout: 15000 });
  } finally {
    narrative.resolve();
  }
  await expect(reply).toBeVisible({ timeout: 15000 });
  await expect(acceptedHeading).toBeInViewport();
});

async function prepareGoal(page: Page, answer?: ModelProvider['answer']) {
  stack = answer
    ? await startWorkerWebStack()
    : await startIsolatedWebStack({ mode: 'server', useSimulator: true, withWorkers: true });
  if (answer && stack.provider) stack.provider.answer = answer;
  if (!stack.demo) throw new Error('Expected Demo Workspace.');
  const { workspaceId } = stack.demo;
  const operation = ownerOperations(stack);
  await signInStandInOwner(stack, page);
  const { goal } = GoalViewSchema.parse(
    await operation('goal.create', { workspaceId, intent: 'Prepare the release guide' })
  );
  if (!goal) throw new Error('Expected a Goal.');
  const address = { workspaceId, threadId: goal.threadId };
  const read = async () => GoalViewSchema.parse(await operation('goal.read', address)).goal;
  await expect
    .poll(
      async () => {
        const current = await read();
        if (!current || current.consideredRevision < current.changeRevision) return false;
        const targets = (await operation('conversation.targets', address)) as {
          targets: { kind: string; availability: string }[];
        };
        return targets.targets.some(
          (t) => t.kind === 'goal-coordinator' && t.availability === 'available'
        );
      },
      { timeout: 0 }
    )
    .toBe(true);
  return {
    url: `${stack.webUrl}/w/${workspaceId}/t/${goal.threadId}`,
    read,
    operation,
    address,
    goalId: goal.goalId,
  };
}

async function scrollToGoalEnd(page: Page, gap = 0) {
  return page.getByRole('main', { name: 'Workspace' }).evaluate(async (pane, gap) => {
    // Let the page process the scroll to the end before moving back into the follow distance.
    for (const remaining of [0, gap]) {
      const top = pane.scrollHeight - pane.clientHeight - remaining;
      if (pane.scrollTop === top) continue;
      const settled = new Promise<void>((resolve) => {
        pane.addEventListener('scrollend', () => resolve(), { once: true });
      });
      pane.scrollTo({ top, behavior: 'instant' });
      await settled;
      if (remaining === 0) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
      }
    }
    return pane.scrollHeight - pane.clientHeight - pane.scrollTop;
  }, gap);
}

for (const change of ['unread marker arrives', 'Mark read bar disappears']) {
  test(`opens Cancel Goal when the ${change} during the press`, async ({ page }) => {
    const { url } = await prepareGoal(page);
    const readStarted = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    const mark = Promise.withResolvers<void>();
    let cancellations = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/api/app/operations/goal.cancel')) cancellations++;
    });
    await page.route(
      '**/api/app/operations/thread.read-state',
      async (route) => {
        readStarted.resolve();
        await read.promise;
        await route.continue();
      },
      { times: 1 }
    );
    await page.route('**/api/app/operations/thread.mark-read', async (route) => {
      await mark.promise;
      await route.continue();
    });
    try {
      await page.goto(url);
      await readStarted.promise;
      await page
        .getByRole('textbox', { name: 'Goal cancellation reason' })
        .fill('The guide has already shipped.');
      await page.locator('[data-timeline-entry]').first().waitFor();
      const bar = page.locator('[data-read-dock="bar"]');
      await expect(bar).toBeVisible();
      const marker = page.locator('[data-unread="true"]').first();
      await expect(marker).not.toBeAttached();
      const gap = await scrollToGoalEnd(page, 30);
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThanOrEqual(48);
      const button = page.getByRole('button', { name: 'Cancel Goal', exact: true });
      const box = await button.boundingBox();
      if (!box) throw new Error('Expected Cancel Goal on the board.');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      read.resolve();
      await expect(marker).toBeVisible();
      if (change === 'Mark read bar disappears') {
        mark.resolve();
        await expect(bar).not.toBeAttached();
      }
      await page.mouse.up();
      await expect(page.getByRole('dialog', { name: 'Cancel Goal' })).toBeVisible();
      expect(cancellations).toBe(0);
    } finally {
      read.resolve();
      mark.resolve();
    }
  });
}

test('follows a new reply at the end of a long Goal conversation', async ({ page }) => {
  // Every wait below ends with its event. This limit only stops a case that hangs.
  test.setTimeout(240_000);
  const paragraphs = Array.from(
    { length: 32 },
    (_, i) => `Section ${i + 1} of the release guide.`
  ).join('\n\n');
  const { url, operation, address, goalId } = await prepareGoal(page, () => ({
    text: `${paragraphs}\n\nFirst draft complete.`,
  }));
  await page.goto(url);
  const end = page.getByText('First draft complete.', { exact: true });
  await end.waitFor();
  const start = page.getByText('Section 1 of the release guide.', { exact: true });
  await expect(start).toBeVisible();
  await scrollToGoalEnd(page);
  await expect(end).toBeInViewport();
  await expect(start).not.toBeInViewport();
  if (!stack?.provider) throw new Error('Expected the Goal model provider.');
  stack.provider.answer = () => ({ text: `${paragraphs}\n\nRevised draft complete.` });
  await operation('goal.entry.add', {
    ...address,
    goalId,
    entry: { goalId, cardId: null, cardRevision: null, kind: 'note', body: 'Revise the guide.' },
  });
  const revised = page.getByText('Revised draft complete.', { exact: true });
  await revised.waitFor({ state: 'attached' });
  await expect(revised).toBeInViewport();
});

test('a cancelled Goal stays cancelled when the person asks for the same result again', async ({
  page,
}) => {
  const { url, read } = await prepareGoal(page);
  const attempts: { id: string | undefined; body: string | null }[] = [];
  await page.route('**/api/app/operations/goal.cancel', async (route) => {
    const request = route.request();
    attempts.push({ id: request.headers()['x-openkit-request-id'], body: request.postData() });
    if (attempts.length !== 1) return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    expect(await response.json()).toHaveProperty('affected');
    await route.abort();
  });
  await page.goto(url);
  await page
    .getByRole('textbox', { name: 'Goal cancellation reason' })
    .fill('The guide has already shipped.');
  await page.getByRole('button', { name: 'Cancel Goal' }).click();
  await page
    .getByRole('dialog', { name: 'Cancel Goal' })
    .getByRole('button', { name: 'Confirm cancel' })
    .click();
  const unknown = page.getByText("We don't know if the Goal was cancelled.");
  await expect(unknown).toBeVisible();
  await page.getByRole('button', { name: 'Look again' }).click();
  await expect(
    page.getByText('The Goal is cancelled now. You can leave it.', { exact: true })
  ).toBeVisible();
  await expect(unknown).toBeVisible();
  expect(attempts).toHaveLength(1);
  expect(attempts[0]?.id).toBeTruthy();
  const replay = page.waitForResponse('**/api/app/operations/goal.cancel');
  await page.getByRole('button', { name: 'Send the same again' }).click();
  const result = await replay;
  expect(result.ok()).toBe(true);
  expect(await result.json()).not.toHaveProperty('affected');
  await expect(unknown).toBeHidden();
  await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect((await read())?.disposition).toMatchObject({
    kind: 'cancelled',
    reason: 'The guide has already shipped.',
  });
});
