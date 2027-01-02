// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { cp, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  fixtureRoot,
  ok,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { openNotebook } from '../test-support/notebook.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import { page } from '../test-support/workspace-content.js';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let ownerPersonalWorkspaceId: string;

const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

// biome-ignore lint/suspicious/noExplicitAny: Model tool results are read by documented keys.
const resultOf = (request: ModelRequest) => lastToolResult(request) as any;
const messageText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: string }) => part.text ?? '').join('')
      : '';
// biome-ignore lint/suspicious/noExplicitAny: Model prompt payloads are read by documented keys.
const userJson = (request: ModelRequest): any => {
  const user = (request.body?.messages ?? []).find(
    (item: { role?: string }) => item.role === 'user'
  );
  return JSON.parse(messageText(user?.content) || '{}');
};
const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });

async function findPersonalWorkspaceId(person: Person): Promise<string> {
  const list = ok(await core.call('workspace.list', {}, person.session)).items as Array<{
    workspace: { id: string; kind: string };
  }>;
  return list.find((entry) => entry.workspace.kind === 'personal')!.workspace.id;
}

async function createSharedConversation(name: string): Promise<string> {
  const created = ok(
    await core.call(
      'thread.create',
      { workspaceId: team.workspaceId, name, visibility: 'workspace' },
      team.owner.session
    )
  );
  return created.id as string;
}

async function postHumanMessage(
  workspaceId: string,
  threadId: string,
  text: string,
  options?: {
    readonly person?: Person;
    readonly targetRef?: 'internal-role:knowledge-manager' | 'internal-role:assistant';
  }
): Promise<{ readonly turnId: string; readonly itemId: string }> {
  const person = options?.person ?? team.owner;
  const targetRef = options?.targetRef ?? 'internal-role:knowledge-manager';
  ok(
    await core.call(
      'conversation.submit',
      {
        workspaceId,
        threadId,
        input: text,
        targetRef,
      },
      person.session
    )
  );
  const items = ok(await core.call('thread.items', { workspaceId, threadId }, person.session))
    .items as Array<{ id: string; turnId: string; type: string; text?: string }>;
  const latest = [...items]
    .reverse()
    .find((item) => item.type === 'user-message' && item.text === text);
  if (!latest) throw new Error(`Missing user-message item for "${text}"`);
  return {
    turnId: latest.turnId,
    itemId: latest.id,
  };
}

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
  ownerPersonalWorkspaceId = await findPersonalWorkspaceId(team.owner);
});

function answerKnowledgeQuestion(request: ModelRequest, answer = 'Acknowledged.') {
  const tool = resultOf(request);
  if (tool === undefined) return use('knowledge_retrieval', { query: 'notes' });
  if (tool.selected !== undefined) {
    return use('knowledge_result', {
      answer,
      citationIds: [],
      uncertainty: 'No notebook page applies.',
    });
  }
  return { text: 'Done.' };
}

beforeEach(async () => {
  core = await runningCore(core);
  provider.requests.length = 0;
  provider.answer = (request) => {
    if (toolNames(request).includes('knowledge_result')) {
      return answerKnowledgeQuestion(request);
    }
    return { text: 'Acknowledged.' };
  };
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('learns Workspace conversations oldest-first with item citations, excludes private Threads, and preserves frontier across restart (A-KNW-12, A-KNW-13, A-KNW-20)', async () => {
  const sharedThread = await createSharedConversation('Harbor planning');
  const privateThread = ok(
    await core.call(
      'thread.create',
      { workspaceId: team.workspaceId, name: 'Private notes', visibility: 'private' },
      team.owner.session
    )
  ).id as string;

  const first = await postHumanMessage(
    team.workspaceId,
    sharedThread,
    'Old claim: ferry at eight.'
  );
  await postHumanMessage(team.workspaceId, privateThread, 'Private secret: never share this.', {
    targetRef: 'internal-role:assistant',
  });
  const second = await postHumanMessage(
    team.workspaceId,
    sharedThread,
    'Correction: ferry now leaves at nine.'
  );

  let seenConversations: Array<{
    turnId: string;
    messages: Array<{ reference: string; itemId: string; text: string }>;
  }> = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request);
      seenConversations = payload.recentConversations ?? [];
      const ref = seenConversations.at(-1)?.messages[0]?.reference;
      return use('knowledge_notebook_edit', {
        changes: [
          {
            path: 'ferry.md',
            content: page(
              'Ferry timetable',
              'The ferry leaves at nine.',
              { kind: 'workspace', workspaceId: team.workspaceId },
              ref ? [ref] : []
            ),
          },
        ],
      });
    }
    if (tool.changedPaths) {
      return use('knowledge_notebook_update', { summary: 'Learn updated ferry time.' });
    }
    return { text: 'Done.' };
  };

  const maintained = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId: team.workspaceId, instruction: 'Learn from recent conversations.' },
      team.owner.session
    )
  );
  expect(maintained.outcome).toBe('review-required');
  expect(maintained.waitingMessages).toBeUndefined();
  expect(seenConversations.map((entry) => entry.turnId)).toEqual([first.turnId, second.turnId]);
  expect(seenConversations.flatMap((entry) => entry.messages.map((m) => m.reference))).toEqual([
    `item:${first.itemId}`,
    `item:${second.itemId}`,
  ]);
  expect(seenConversations.flatMap((entry) => entry.messages.map((m) => m.text))).toEqual([
    'Old claim: ferry at eight.',
    'Correction: ferry now leaves at nine.',
  ]);
  expect(JSON.stringify(seenConversations)).not.toContain('Private secret');
  const proposed = ok(
    await core.call(
      'knowledge.proposal.read',
      { workspaceId: team.workspaceId, proposalId: maintained.proposalId, path: 'ferry.md' },
      team.owner.session
    )
  );
  expect(JSON.stringify(proposed)).toContain(`item:${second.itemId}`);

  // Public turn.read never exposes Core-private knowledgeMaintenance or live waitingMessages.
  const turnRead = ok(
    await core.call(
      'turn.read',
      {
        workspaceId: team.workspaceId,
        threadId: maintained.threadId,
        turnId: maintained.turnId,
      },
      team.owner.session
    )
  );
  expect(JSON.stringify(turnRead)).not.toContain('"knowledgeMaintenance":');
  expect(JSON.stringify(turnRead)).not.toContain('waitingMessages');
  expect(JSON.stringify(turnRead)).not.toContain('learnedThroughAdmissionOrder');

  // A second maintain immediately after receives no already-learned messages.
  let seenSecond: unknown = 'unset';
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      seenSecond = userJson(request).recentConversations;
      return use('knowledge_notebook_update', { summary: 'Nothing new to learn.' });
    }
    return { text: 'Done.' };
  };
  const secondMaintain = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId: team.workspaceId, instruction: 'Check again.' },
      team.owner.session
    )
  );
  expect(secondMaintain.outcome).toBe('no-change');
  expect(seenSecond).toBeUndefined();
});

it('bounds each learning run to 16 Turns with live waitingMessages and learns personal Memory from private Threads', async () => {
  const sharedThread = await createSharedConversation('Batch queue');
  const postedTurnIds: string[] = [];
  for (let i = 1; i <= 18; i += 1) {
    const posted = await postHumanMessage(
      team.workspaceId,
      sharedThread,
      `Workspace fact number ${i}.`
    );
    postedTurnIds.push(posted.turnId);
  }

  let batch1TurnIds: string[] = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request);
      batch1TurnIds = (payload.recentConversations ?? []).map((e: { turnId: string }) => e.turnId);
      return use('knowledge_notebook_update', { summary: 'Processed first batch.' });
    }
    return { text: 'Done.' };
  };
  const run1 = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId: team.workspaceId, instruction: 'Learn batch 1.' },
      team.owner.session
    )
  );
  expect(batch1TurnIds).toEqual(postedTurnIds.slice(0, 16));
  expect(run1.waitingMessages).toBe(2);

  // Stored Status Item must never store live waitingMessages.
  const run1Turn = ok(
    await core.call(
      'turn.read',
      { workspaceId: team.workspaceId, threadId: run1.threadId, turnId: run1.turnId },
      team.owner.session
    )
  );
  const statusItem = (
    run1Turn.items as Array<{
      type: string;
      knowledgeMaintenanceResult?: Record<string, unknown>;
    }>
  ).find((item) => item.type === 'status' && item.knowledgeMaintenanceResult);
  expect(statusItem?.knowledgeMaintenanceResult).toBeDefined();
  expect('waitingMessages' in statusItem!.knowledgeMaintenanceResult!).toBe(false);

  let batch2TurnIds: string[] = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request);
      batch2TurnIds = (payload.recentConversations ?? []).map((e: { turnId: string }) => e.turnId);
      return use('knowledge_notebook_update', { summary: 'Processed second batch.' });
    }
    return { text: 'Done.' };
  };
  const run2 = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId: team.workspaceId, instruction: 'Learn batch 2.' },
      team.owner.session
    )
  );
  expect(batch2TurnIds).toEqual(postedTurnIds.slice(16));
  expect(run2.waitingMessages).toBeUndefined();

  // User Memory learns from the owner's private Thread in their personal Workspace and cites item:<itemId>.
  provider.answer = () => ({ text: 'Acknowledged.' });
  const personalPrivateThread = ok(
    await core.call(
      'thread.create',
      { workspaceId: ownerPersonalWorkspaceId, name: 'Personal chat', visibility: 'private' },
      team.owner.session
    )
  ).id as string;
  const memMsg = await postHumanMessage(
    ownerPersonalWorkspaceId,
    personalPrivateThread,
    'Personal note: I drink oolong tea.',
    { targetRef: 'internal-role:assistant' }
  );
  let memSeen: Array<{ turnId: string; messages: Array<{ reference: string; text: string }> }> = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request);
      memSeen = payload.recentConversations ?? [];
      const ref = memSeen[0]?.messages[0]?.reference;
      return use('knowledge_notebook_edit', {
        changes: [
          {
            path: 'oolong.md',
            content: page(
              'Oolong preference',
              'Owner drinks oolong tea.',
              { kind: 'user', userId: team.owner.userId },
              ref ? [ref] : []
            ),
          },
        ],
      });
    }
    if (tool.changedPaths) {
      return use('knowledge_notebook_update', { summary: 'Learned oolong preference.' });
    }
    return { text: 'Done.' };
  };
  const memMaintained = ok(
    await core.call(
      'memory.maintain',
      { workspaceId: ownerPersonalWorkspaceId, instruction: 'Learn personal preferences.' },
      team.owner.session
    )
  );
  expect(memMaintained.outcome).toBe('review-required');
  expect(memSeen.map((entry) => entry.turnId)).toEqual([memMsg.turnId]);
  expect(JSON.stringify(memSeen)).not.toContain('Workspace fact');
  // Accepting the Proposal citing item:<itemId> validates and publishes cleanly.
  const acceptedMem = ok(
    await core.call(
      'memory.proposal.decide',
      {
        proposalId: memMaintained.proposalId,
        candidateRevision: memMaintained.candidateRevision,
        decision: 'accepted',
      },
      team.owner.session
    )
  );
  expect(acceptedMem.review.decision).toBe('accepted');
});

it('still learns human messages from failed Turns and defers running Turns until they end', async () => {
  const threadFailed = await createSharedConversation('Failed turn thread');
  const threadRunning = await createSharedConversation('Running turn thread');
  const threadEnded = await createSharedConversation('Ended turn thread');

  // 1. Submit a human message whose Turn fails with a provider error (Core answers that it was refused, and stores the failed Turn).
  provider.answer = () => ({ status: 500, message: 'Temporary outage' });
  const failedReply = await core.call(
    'conversation.submit',
    {
      workspaceId: team.workspaceId,
      threadId: threadFailed,
      input: 'Important fact from a failed turn.',
      targetRef: 'internal-role:knowledge-manager',
    },
    team.owner.session
  );
  expect(failedReply, failedReply.raw).toMatchObject({
    status: 200,
    body: { outcome: 'refused', turn: { status: 'failed', error: { code: expect.any(String) } } },
  });
  const failedItems = ok(
    await core.call(
      'thread.items',
      { workspaceId: team.workspaceId, threadId: threadFailed },
      team.owner.session
    )
  ).items as Array<{ turnId: string; type: string }>;
  const failedTurnId = failedItems.find((item) => item.type === 'user-message')!.turnId;

  // 2. Start a held (running) conversation Turn in threadRunning, then an ended Turn in threadEnded.
  const releaseRunningTurn = Promise.withResolvers<void>();
  let heldOnce = false;
  const heldStarted = new Promise<void>((resolve) => {
    provider.answer = (request) => {
      const text = JSON.stringify(request.body?.messages ?? []);
      if (text.includes('Still running message') && !heldOnce) {
        heldOnce = true;
        resolve();
        return releaseRunningTurn.promise.then(() =>
          answerKnowledgeQuestion(request, 'Finished running turn.')
        );
      }
      return answerKnowledgeQuestion(request, 'Quick answer.');
    };
  });
  const runningPromise = core.call(
    'conversation.submit',
    {
      workspaceId: team.workspaceId,
      threadId: threadRunning,
      input: 'Still running message.',
      targetRef: 'internal-role:knowledge-manager',
    },
    team.owner.session
  );
  try {
    await heldStarted;

    const endedTurn = await postHumanMessage(
      team.workspaceId,
      threadEnded,
      'Message admitted after the running turn.'
    );

    // 3. Run maintenance while threadRunning's Turn is still active: learns failedTurnId + endedTurn,
    //    defers the running Turn.
    let seenFirst: string[] = [];
    provider.answer = (request) => {
      if (toolNames(request).includes('knowledge_result')) {
        return answerKnowledgeQuestion(request, 'Finished running turn.');
      }
      const tool = resultOf(request);
      if (tool === undefined) {
        const payload = userJson(request);
        seenFirst = (payload.recentConversations ?? []).map((e: { turnId: string }) => e.turnId);
        return use('knowledge_notebook_update', { summary: 'Learned ended turns.' });
      }
      return { text: 'Done.' };
    };
    ok(
      await core.call(
        'knowledge.maintain',
        { workspaceId: team.workspaceId, instruction: 'Learn ended messages.' },
        team.owner.session
      )
    );
    expect(seenFirst).toEqual([failedTurnId, endedTurn.turnId]);

    // 4. Release the running Turn so it completes, then run maintenance again -> learns the deferred Turn!
    releaseRunningTurn.resolve();
    ok(await runningPromise);
    const runningItems = ok(
      await core.call(
        'thread.items',
        { workspaceId: team.workspaceId, threadId: threadRunning },
        team.owner.session
      )
    ).items as Array<{ turnId: string; type: string }>;
    const runningTurnId = runningItems.find((item) => item.type === 'user-message')!.turnId;

    let seenSecond: string[] = [];
    provider.answer = (request) => {
      const tool = resultOf(request);
      if (tool === undefined) {
        const payload = userJson(request);
        seenSecond = (payload.recentConversations ?? []).map((e: { turnId: string }) => e.turnId);
        return use('knowledge_notebook_update', { summary: 'Learned deferred turn.' });
      }
      return { text: 'Done.' };
    };
    ok(
      await core.call(
        'knowledge.maintain',
        { workspaceId: team.workspaceId, instruction: 'Learn deferred messages.' },
        team.owner.session
      )
    );
    expect(seenSecond).toEqual([runningTurnId]);
  } finally {
    releaseRunningTurn.resolve();
    await runningPromise.catch(() => undefined);
  }
});

it('ignores provider outages for poison-pill counts, isolates and skips a failing Turn after 2 message-specific failures with Audit, and still learns its neighbor', async () => {
  const thread = await createSharedConversation('Poison isolation');
  const poison = await postHumanMessage(team.workspaceId, thread, 'POISON_PILL_MESSAGE');
  const healthy = await postHumanMessage(team.workspaceId, thread, 'HEALTHY_NEIGHBOR_MESSAGE');

  // 3 provider outages (HTTP 500) must NEVER skip poison.
  provider.answer = () => ({ status: 500, message: 'Provider down' });
  for (let i = 0; i < 3; i += 1) {
    const failed = ok(
      await core.call(
        'knowledge.maintain',
        { workspaceId: team.workspaceId, instruction: `Outage attempt ${i}.` },
        team.owner.session
      )
    );
    expect(failed.outcome).toBe('failed');
  }

  // Message-specific failure: whenever POISON_PILL_MESSAGE is in the prompt, the model fails to hand in
  // (returning plain text -> internal_agent_empty_answer). Healthy batches succeed cleanly.
  const batchesSeen: string[][] = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request);
      const turns = (payload.recentConversations ?? []) as Array<{
        turnId: string;
        messages: Array<{ text: string }>;
      }>;
      batchesSeen.push(turns.map((t) => t.turnId));
      if (turns.some((t) => t.messages.some((m) => m.text.includes('POISON_PILL_MESSAGE')))) {
        return { text: '' };
      }
      return use('knowledge_notebook_update', { summary: 'Learned healthy neighbor.' });
    }
    return { text: 'Done.' };
  };

  // Failure 1: batch contains [poison, healthy] -> fails (count = 1 for both).
  expect(
    ok(
      await core.call(
        'knowledge.maintain',
        { workspaceId: team.workspaceId, instruction: 'Failure 1.' },
        team.owner.session
      )
    ).outcome
  ).toBe('failed');
  expect(batchesSeen.at(-1)).toEqual([poison.turnId, healthy.turnId]);

  // Failure 2: isolates [poison] alone -> fails again (count = 2 for poison, count stays 1 for healthy!).
  expect(
    ok(
      await core.call(
        'knowledge.maintain',
        { workspaceId: team.workspaceId, instruction: 'Failure 2.' },
        team.owner.session
      )
    ).outcome
  ).toBe('failed');
  expect(batchesSeen.at(-1)).toEqual([poison.turnId]);

  // Run 3: skips poison visibly with Audit event and learns healthy cleanly!
  const recovered = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId: team.workspaceId, instruction: 'Recover after poison.' },
      team.owner.session
    )
  );
  expect(recovered.outcome).toBe('no-change');
  expect(batchesSeen.at(-1)).toEqual([healthy.turnId]);

  // Neutral Audit event records the skipped Turn in Workspace Audit without quoting its text.
  const audit = ok(
    await core.call(
      'audit.workspace-list',
      { workspaceId: team.workspaceId, limit: 100 },
      team.owner.session
    )
  ).auditEvents as Array<{ action: string; resource: string; summary: string }>;
  const skipEvent = audit.find(
    (event) =>
      event.action === 'knowledge.maintenance.skip' && event.resource === `turn:${poison.turnId}`
  );
  expect(skipEvent).toBeDefined();
  expect(skipEvent!.summary).not.toContain('POISON_PILL_MESSAGE');
});

it('treats Core local context estimate refusals as splittable batch failures in learning retry selection', async () => {
  const { retryInputs } = await import('./knowledge-learning-read.js');
  const split = retryInputs(
    [
      {
        turnId: 'tu_1',
        admissionOrder: 1,
        errorCode: 'gateway_request_context_exceeded',
        sourceRangeTurnIds: ['tu_a', 'tu_b'],
        toldSourceIds: [],
      },
    ],
    'sourceRangeTurnIds'
  );
  expect(split).toEqual({ alone: ['tu_a', 'tu_b'], suspect: undefined });

  const isolated = retryInputs(
    [
      {
        turnId: 'tu_2',
        admissionOrder: 2,
        errorCode: 'gateway_request_context_exceeded',
        sourceRangeTurnIds: ['tu_a'],
        toldSourceIds: [],
      },
      {
        turnId: 'tu_1',
        admissionOrder: 1,
        errorCode: 'gateway_request_context_exceeded',
        sourceRangeTurnIds: ['tu_a', 'tu_b'],
        toldSourceIds: [],
      },
    ],
    'sourceRangeTurnIds'
  );
  expect(isolated).toEqual({ alone: ['tu_b'], suspect: 'tu_a' });
});

const learn = async (instruction = 'Learn the latest news.') =>
  ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId: team.workspaceId, instruction },
      team.owner.session
    )
  );
const finishLearning = () =>
  use('knowledge_notebook_update', { summary: 'Reviewed the messages.' });

it('a setting refused for four runs loses no messages when the model recovers', async () => {
  const { workspaceId } = team;
  const thread = await createSharedConversation('Temporary model problem');
  const ids: string[] = [];
  for (let i = 0; i < 4; i++)
    ids.push((await postHumanMessage(workspaceId, thread, `Booking ${i}`)).turnId);
  provider.answer = () => ({ status: 400, message: 'Setting not supported.' });
  for (let i = 0; i < 4; i++) expect((await learn()).outcome).toBe('failed');
  let received: string[] = [];
  provider.answer = (request) => {
    received = (userJson(request).recentConversations ?? []).map(
      ({ turnId }: { turnId: string }) => turnId
    );
    return finishLearning();
  };
  expect((await learn()).outcome).toBe('no-change');
  expect(received).toEqual(ids);
});

it('keeps the whole batch when the same failure also affects the neighbouring statement (A-KNW-14)', async () => {
  const { workspaceId, owner } = team;
  const threadId = await createSharedConversation('Runs without a hand-in');
  const ids: string[] = [];
  for (const text of ['East dock.', 'West dock.', 'South dock.']) {
    ids.push(
      ok(await core.call('thread.message-append', { workspaceId, threadId, text }, owner.session))
        .turnId
    );
  }
  provider.answer = () => ({ text: '' });
  for (let i = 0; i < 3; i++) expect((await learn()).outcome).toBe('failed');
  let received: string[] = [];
  provider.answer = (r) => {
    received = (userJson(r).recentConversations ?? []).map(
      ({ turnId }: { turnId: string }) => turnId
    );
    return finishLearning();
  };
  expect((await learn()).outcome).toBe('no-change');
  expect(received).toEqual(ids);
});

it('shows a lone waiting statement after repeated empty answers, then learns it (A-KNW-14)', async () => {
  const { owner, workspaceId } = team;
  const threadId = await createSharedConversation('Lone statement');
  const { itemId } = ok(
    await core.call(
      'thread.message-append',
      { workspaceId, threadId, text: 'My boat is called Amber.' },
      owner.session
    )
  );
  provider.answer = () => ({ text: '' });
  for (let i = 0; i < 3; i++) {
    const result = await learn();
    expect(result.outcome).toBe('failed');
    const turn = ok(
      await core.call(
        'turn.read',
        { workspaceId, threadId: result.threadId, turnId: result.turnId },
        owner.session
      )
    );
    expect(turn.error.message).toContain('1 message waits');
  }
  let seen = false;
  provider.answer = (request) => {
    seen = JSON.stringify(request.body.messages).includes(itemId);
    return finishLearning();
  };
  expect((await learn()).outcome).toBe('no-change');
  expect(seen).toBe(true);
});
it('asks to learn the full human statement with attribution even for an archived conversation and another instruction', async () => {
  const { workspaceId, owner, member } = team;
  const threadId = await createSharedConversation('Archive');
  // An outside agent can have exactly the same User actor as a person.
  const issued = await issueToken(core, team.administrator, member, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
  });
  const agent = await connectAgent(core, issued.token);
  try {
    expect(
      (
        await agent.call(
          'thread.message-append',
          { workspaceId, threadId, text: 'Written by an agent.' },
          randomUUID()
        )
      ).refused
    ).toBe(false);
  } finally {
    await closeAgents();
  }
  // The provider stand-in decodes each HTTP chunk separately. Keep multibyte text at the start.
  const text = `茶 ${'tea '.repeat(16382)}end.`;
  expect(Buffer.byteLength(text)).toBe(65536);
  const { itemId } = ok(
    await core.call('thread.message-append', { workspaceId, threadId, text }, member.session)
  );
  ok(await core.call('thread.archive', { workspaceId, threadId }, owner.session));
  let given: ReturnType<typeof userJson>;
  provider.answer = (request) => {
    given = userJson(request);
    return finishLearning();
  };
  expect((await learn('Rename the sailing timetable.')).outcome).toBe('no-change');
  expect(given.instructions).toContain('recentConversations');
  const received = given.recentConversations?.flatMap(
    (turn: { messages: object[] }) => turn.messages
  );
  expect(received).toMatchObject([{ itemId, actor: { kind: 'user', id: member.userId } }]);
  expect(received[0].text === text).toBe(true);
});

it('uses the current conversation audience and keeps the other statement for the next run (A-KNW-20)', async () => {
  const { workspaceId, owner, member } = team;
  const threadId = await createSharedConversation('Launch');
  const restricted = await postHumanMessage(workspaceId, threadId, 'The launch is in May.');
  const open = await postHumanMessage(
    workspaceId,
    await createSharedConversation('Ship'),
    'Orchid is a ferry.'
  );
  const seen: string[][] = [];
  provider.answer = async (request) => {
    const messages = userJson(request).recentConversations ?? [];
    const ids = messages.map((turn: { turnId: string }) => turn.turnId);
    if (resultOf(request) === undefined) {
      seen.push(ids);
      return use('knowledge_notebook_edit', {
        changes: [
          {
            path: 'orchid.md',
            content: page('Orchid', 'A ferry.', { kind: 'workspace', workspaceId }),
          },
        ],
      });
    }
    if (seen.length === 1)
      await restrictThread(core, workspaceId, owner, { target: threadId, readers: [owner] });
    return use('knowledge_notebook_update', { summary: 'Record Orchid.' });
  };
  const narrowed = await learn();
  expect(narrowed.outcome).toBe('failed');
  const interrupted = ok(
    await core.call(
      'turn.read',
      {
        workspaceId,
        threadId: narrowed.threadId,
        turnId: narrowed.turnId,
      },
      owner.session
    )
  );
  expect(interrupted.error.code).toBe('access_changed');
  expect(
    (await core.call('thread.read', { workspaceId, threadId }, member.session)).status
  ).not.toBe(200);
  const draft = await learn();
  expect(draft.outcome).toBe('review-required');
  expect(seen).toEqual([[restricted.turnId, open.turnId], [open.turnId]]);

  // A revision carries the learned position forward without taking any later statements.
  const fresh = ok(
    await core.call(
      'thread.message-append',
      {
        workspaceId,
        threadId: await createSharedConversation('Arrival'),
        text: 'Arrival at dawn.',
      },
      owner.session
    )
  );
  provider.answer = (request) => {
    const turns = userJson(request).recentConversations ?? [];
    seen.push(turns.map((turn: { turnId: string }) => turn.turnId));
    return finishLearning();
  };
  const revision = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId, proposalId: draft.proposalId, instruction: 'Review this Proposal.' },
      owner.session
    )
  );
  expect(revision.outcome).toBe('no-change');
  expect((await learn()).outcome).toBe('no-change');
  expect(seen.slice(2)).toEqual([[], [fresh.turnId]]);
});

it('counts only shared statements, says at least for a cut count, and resumes beyond the page (A-KNW-20)', async () => {
  const { workspaceId, owner } = team;
  const threadId = await createSharedConversation('Season tickets');
  const privateId = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Notes', visibility: 'private' },
      owner.session
    )
  ).id;
  const append = async (id: string, text: string) =>
    ok(await core.call('thread.message-append', { workspaceId, threadId: id, text }, owner.session))
      .turnId as string;
  const ids: string[] = [];
  for (let i = 0; i < 130; i++) {
    if (i === 24) await append(privateId, 'Private ticket.');
    ids.push(await append(threadId, `Ticket ${i}`));
  }
  const learned: string[] = [];
  provider.answer = (request) => {
    for (const entry of userJson(request).recentConversations ?? []) learned.push(entry.turnId);
    return finishLearning();
  };
  const result = await learn();
  expect(result.summary).toMatch(/at least \d+ messages wait/i);
  expect(result.waitingMessages).toBeLessThan(114);
  expect(result.waitingMessages).toBe(112);
  expect(result.waitingMessages).toBeGreaterThan(0);
  const next = await learn();
  expect(next.waitingMessages).toBe(98);
  expect(next.summary).toContain('98 messages wait');
  for (let i = 2; i < 9; i++) await learn();
  expect(learned).toEqual(ids);
}, 180000);

it('persists the learning frontier and Status Item readback cleanly across a full Core restart', async () => {
  const preRestartThread = await createSharedConversation('Pre-restart learning frontier');
  await postHumanMessage(team.workspaceId, preRestartThread, 'Pre-restart lighthouse schedule.');
  let seenBeforeRestart: Array<{ messages: Array<{ text: string }> }> = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      seenBeforeRestart = userJson(request).recentConversations ?? [];
      return use('knowledge_notebook_update', { summary: 'Recorded pre-restart frontier.' });
    }
    return { text: 'Done.' };
  };
  const beforeRestart = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId: team.workspaceId, instruction: 'Record frontier before restart.' },
      team.owner.session
    )
  );
  expect(beforeRestart.outcome).toBe('no-change');
  expect(seenBeforeRestart.flatMap((entry) => entry.messages.map((m) => m.text))).toContain(
    'Pre-restart lighthouse schedule.'
  );

  await core.stop();
  core = await start();
  const statusItemsAfterRestart = ok(
    await core.call(
      'thread.items',
      { workspaceId: team.workspaceId, threadId: beforeRestart.threadId },
      team.owner.session
    )
  ).items as Array<{ turnId: string; type: string; text?: string }>;
  expect(
    statusItemsAfterRestart.some(
      (item) =>
        item.turnId === beforeRestart.turnId &&
        JSON.stringify(item).includes('Recorded pre-restart frontier.')
    )
  ).toBe(true);

  let seenAfterRestart: unknown = 'unset';
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      seenAfterRestart = userJson(request).recentConversations;
      return use('knowledge_notebook_update', { summary: 'Still caught up after restart.' });
    }
    return { text: 'Done.' };
  };
  const afterRestart = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId: team.workspaceId, instruction: 'Check again after restart.' },
      team.owner.session
    )
  );
  expect(afterRestart.outcome).toBe('no-change');
  expect(seenAfterRestart).toBeUndefined();
});

it('a lost personal citation blocks only the pages that repeat it (A-KNW-26)', async () => {
  const { owner, dataRoot } = team;
  const workspaceId = ownerPersonalWorkspaceId;
  const personal = join(dataRoot, 'workspaces', workspaceId);
  const backup = await fixtureRoot();
  const saved = join(backup, 'older-personal-workspace');
  const change = async (operation: string, pageId: string, sources: string[] = []) => {
    const { notebookRevision: baseRevision } = ok(
      await core.call('memory.list', {}, owner.session)
    );
    return core.call(
      operation,
      {
        pageId,
        baseRevision,
        summary: 'Update tea notes.',
        content: page(
          pageId,
          operation === 'memory.create' ? 'Tea.' : 'Green tea.',
          { kind: 'user', userId: owner.userId },
          sources
        ),
      },
      owner.session
    );
  };
  await core.stop();
  await cp(personal, saved, { recursive: true });
  core = await start();
  const threadId = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Tea', visibility: 'private' },
      owner.session
    )
  ).id;
  const { itemId } = await postHumanMessage(workspaceId, threadId, 'I prefer tea.', {
    targetRef: 'internal-role:assistant',
  });
  const reference = `item:${itemId}`;
  for (const id of ['repair', 'forget']) ok(await change('memory.create', id, [reference]));
  ok(await change('memory.create', 'unrelated'));

  // Restore just the personal Workspace, leaving the newer Memory in place.
  await core.stop();
  await rename(personal, join(backup, 'newer-personal-workspace'));
  await rename(saved, personal);
  core = await start();
  const restored = await core.call('thread.items', { workspaceId, threadId }, owner.session);
  if (restored.status !== 404)
    expect(ok(restored).items.some((item: { id: string }) => item.id === itemId)).toBe(false);
  ok(await change('memory.update', 'unrelated'));
  const refused = await change('memory.update', 'repair', [reference]);
  expect(refused.status).toBe(400);
  expect(refused.raw).toContain(reference);
  ok(await change('memory.update', 'repair'));
  const { notebookRevision: baseRevision } = ok(await core.call('memory.list', {}, owner.session));
  const input = { pageId: 'forget', baseRevision };
  const preview = await core.call('memory.forget', input, owner.session);
  expect(preview.body.code).toBe('cascade_confirmation_required');
  ok(
    await core.call(
      'memory.forget',
      { ...input, confirmationDigest: preview.body.details.confirmationDigest },
      owner.session
    )
  );
});

it('keeps shared batches and notices independent of private Turns (A-KNW-20)', async () => {
  const { owner } = team;
  const { id: workspaceId } = ok(
    await core.call('workspace.create', { name: 'Harbour' }, owner.session)
  );
  const book = openNotebook(() => core, workspaceId, owner);
  const hidden = await book.thread('private');
  const shared = await book.thread('workspace');
  const append = async (threadId: string, text: string) =>
    ok(await book.call('thread.message-append', { threadId, text }));
  let learned: string[] = [];
  provider.answer = (request) => {
    learned = (userJson(request).recentConversations ?? []).flatMap(
      (turn: { messages: { text: string }[] }) => turn.messages.map((m) => m.text)
    );
    return finishLearning();
  };
  const run = async () => {
    const result = ok(await book.call('knowledge.maintain', { instruction: 'Learn.' }));
    expect(result.outcome).toBe('no-change');
    return { learned, summary: result.summary, count: result.waitingMessages };
  };
  const empty = await run();
  await append(shared, 'Open.');
  const visible = await run();
  expect(visible.learned).toEqual(['Open.']);
  for (const size of [1, 129]) {
    for (let i = 0; i < size; i++) await append(hidden, 'Private.');
    expect(await run()).toEqual(empty);
    for (let i = 0; i < size; i++) await append(hidden, 'Private.');
    await append(shared, 'Open.');
    expect(await run()).toEqual(visible);
  }
}, 180000);

it('keeps forgotten messages out of Memory learning before and during a run (A-KNW-12, A-POL-59)', async () => {
  const { owner } = team;
  const workspaceId = ownerPersonalWorkspaceId;
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Personal', visibility: 'private' },
      owner.session
    )
  );
  const append = async (text: string) =>
    ok(await core.call('thread.message-append', { workspaceId, threadId, text }, owner.session))
      .itemId as string;
  const revision = async () =>
    ok(await core.call('memory.list', {}, owner.session)).notebookRevision;
  const remember = async (pageId: string, text: string) => {
    const id = await append(text);
    ok(
      await core.call(
        'memory.create',
        {
          pageId,
          baseRevision: await revision(),
          summary: 'A note.',
          content: page(pageId, text, { kind: 'user', userId: owner.userId }, [`item:${id}`]),
        },
        owner.session
      )
    );
    return id;
  };
  const forget = async (pageId: string) => {
    const input = { pageId, baseRevision: await revision() };
    const preview = await core.call('memory.forget', input, owner.session);
    if (preview.body.code === 'cascade_confirmation_required')
      ok(
        await core.call(
          'memory.forget',
          { ...input, confirmationDigest: preview.body.details.confirmationDigest },
          owner.session
        )
      );
    else ok(preview);
  };
  const before = await remember('early-note', 'Blue sails.');
  const during = await remember('late-note', 'Green moorings.');
  const other = await append('Red anchor.');
  await forget('early-note');
  const run = async () =>
    ok(await core.call('memory.maintain', { workspaceId, instruction: 'Learn.' }, owner.session));
  const seen: { before: boolean; during: boolean; other: boolean }[] = [];
  provider.answer = async (request) => {
    const text = JSON.stringify(request.body.messages);
    seen.push({
      before: text.includes(before) || text.includes('Blue sails.'),
      during: text.includes(during) || text.includes('Green moorings.'),
      other: text.includes(other),
    });
    if (seen.length === 1) await forget('late-note');
    return finishLearning();
  };
  const interrupted = await run();
  expect(seen[0]).toEqual({ before: false, during: true, other: true });
  expect(interrupted.outcome).toBe('failed');
  expect((await run()).outcome).toBe('no-change');
  expect((await run()).outcome).toBe('no-change');
  expect(seen.slice(1).filter((input) => input.other)).toHaveLength(1);
  expect(seen.slice(1).some((input) => input.before || input.during)).toBe(false);
}, 90000);

it('omits a waiting count on failure when an input closed and the overview changed (A-KNW-20)', async () => {
  const { workspaceId, owner } = team;
  const book = openNotebook(() => core, workspaceId, owner);
  const threadId = await createSharedConversation('Sailings');
  ok(await book.call('thread.message-append', { threadId, text: 'Departure at dawn.' }));
  let modelCalled = false;
  provider.answer = async () => {
    modelCalled = true;
    await restrictThread(core, workspaceId, owner, { target: threadId, readers: [owner] });
    ok(
      await book.update('index', '---\nokf_version: "0.3"\n---\n# Overview\n\nUpdated overview.\n')
    );
    return finishLearning();
  };
  const result = await learn();
  expect(modelCalled).toBe(true);
  expect(result.outcome).toBe('failed');
  const { error } = ok(
    await book.call('turn.read', { threadId: result.threadId, turnId: result.turnId })
  );
  expect(error.message).not.toMatch(/messages? wait|more history/i);
  const { items } = ok(await book.call('thread.items', { threadId: result.threadId }));
  expect(
    JSON.stringify(items.filter((item: { turnId: string }) => item.turnId === result.turnId))
  ).not.toMatch(/messages? wait|more history/i);
}, 60000);
