// openkit-test-platform: posix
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
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  toolNames,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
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
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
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

beforeEach(() => {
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
  expect(seenConversations.flatMap((entry) => entry.messages.map((m) => m.text))).toEqual([
    'Old claim: ferry at eight.',
    'Correction: ferry now leaves at nine.',
  ]);
  expect(JSON.stringify(seenConversations)).not.toContain('Private secret');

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

  // 1. Submit a human message whose Turn fails with a provider error (HTTP 502 while storing the Failed Turn).
  provider.answer = () => ({ status: 500, body: { error: { message: 'Temporary outage' } } });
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
  expect(failedReply.status).toBe(502);
  const failedItems = ok(
    await core.call(
      'thread.items',
      { workspaceId: team.workspaceId, threadId: threadFailed },
      team.owner.session
    )
  ).items as Array<{ turnId: string; type: string }>;
  const failedTurnId = failedItems.find((item) => item.type === 'user-message')!.turnId;

  // 2. Start a held (running) conversation Turn in threadRunning, then an ended Turn in threadEnded.
  let releaseRunningTurn: (() => void) | null = null;
  let heldOnce = false;
  const heldStarted = new Promise<void>((resolve) => {
    provider.answer = (request) => {
      const text = JSON.stringify(request.body?.messages ?? []);
      if (text.includes('Still running message') && !heldOnce) {
        heldOnce = true;
        resolve();
        return new Promise((done) => {
          releaseRunningTurn = () =>
            done(answerKnowledgeQuestion(request, 'Finished running turn.'));
        });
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
    releaseRunningTurn!();
    releaseRunningTurn = null;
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
    releaseRunningTurn?.();
    await runningPromise.catch(() => undefined);
  }
});

it('ignores provider outages for poison-pill counts, isolates and skips a failing Turn after 2 message-specific failures with Audit, and still learns its neighbor', async () => {
  const thread = await createSharedConversation('Poison isolation');
  const poison = await postHumanMessage(team.workspaceId, thread, 'POISON_PILL_MESSAGE');
  const healthy = await postHumanMessage(team.workspaceId, thread, 'HEALTHY_NEIGHBOR_MESSAGE');

  // 3 provider outages (HTTP 500) must NEVER skip poison.
  provider.answer = () => ({ status: 500, body: { error: { message: 'Provider down' } } });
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

it('persists the learning frontier and Status Item readback cleanly across a full Core restart', async () => {
  await core.stop();
  core = await start();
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
  const reference = 'item:' + itemId;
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
