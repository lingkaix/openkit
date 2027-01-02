// openkit-test-platform: posix
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import { page } from '../test-support/workspace-content.js';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let personalWorkspaceId: string;
let serverRevision: string;
let workspaceRevision: string;

const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

const call = (operation: string, input: object, person: Person = team.owner) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, person.session);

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
const handIn = (answer: string, citationIds: string[], uncertainty: string | null = null) =>
  use('knowledge_result', { answer, citationIds, uncertainty });

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
  await joinWorkspace(core, team.workspaceId, team.owner, team.administrator);

  const workspaces = ok(await core.call('workspace.list', {}, team.owner.session)).items as Array<{
    workspace: { id: string; kind: string };
  }>;
  personalWorkspaceId = workspaces.find((entry) => entry.workspace.kind === 'personal')!.workspace
    .id;

  // Seed one Workspace Knowledge page.
  const wsHead = ok(await call('knowledge.notebook.list', {}));
  const wsCreated = ok(
    await call('knowledge.notebook.create', {
      baseRevision: wsHead.notebookRevision,
      path: 'harbor.md',
      summary: 'Add harbor rules',
      content: page('Harbor timetable', 'The workspace harbor shuttle departs at seven.', {
        kind: 'workspace',
        workspaceId: team.workspaceId,
      }),
    })
  );
  workspaceRevision = wsCreated.notebookRevision;

  // Seed one User Memory page.
  const memHead = ok(await core.call('memory.list', {}, team.owner.session));
  ok(
    await core.call(
      'memory.create',
      {
        baseRevision: memHead.notebookRevision,
        pageId: 'coffee',
        summary: 'Add coffee preference',
        content: page('Coffee', 'My favourite coffee is dark roast.', {
          kind: 'user',
          userId: team.owner.userId,
        }),
      },
      team.owner.session
    )
  );

  // Seed one Server Knowledge page via knowledge.server.tell + accept.
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request) as { information?: { reference?: string } };
      const ref = payload.information?.reference;
      return use('knowledge_notebook_edit', {
        changes: [
          {
            path: 'policy-harbor.md',
            content: page(
              'Server harbor guideline',
              'Server harbor security requires a badge at the gate.',
              { kind: 'server' },
              ref ? [ref] : []
            ),
          },
        ],
      });
    }
    if (tool.changedPaths) {
      return use('knowledge_notebook_update', { summary: 'Add server harbor guideline.' });
    }
    return { text: 'Done.' };
  };
  const told = ok(
    await core.call(
      'knowledge.server.tell',
      {
        content: 'Server harbor security requires a badge at the gate.',
        sources: [],
      },
      team.administrator.session
    )
  );
  expect(told.outcome).toBe('review-required');
  const accepted = ok(
    await core.call(
      'knowledge.server.proposal.decide',
      {
        proposalId: told.proposalId,
        candidateRevision: told.candidateRevision,
        decision: 'accepted',
      },
      team.administrator.session
    )
  );
  serverRevision = accepted.notebookRevision;
});

beforeEach(async () => {
  core = await runningCore(core);
  provider.requests.length = 0;
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('knowledge.ask and knowledge.answer use Server Knowledge for authorized administrators and keep it out for non-administrators and shared Threads', async () => {
  // 1. Authorized deployment administrator sees BOTH Workspace and Server Knowledge with distinct citations.
  const readPageIds: string[] = [];
  let searchHits: Array<{ pageId: string; scope: string }> = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) return use('knowledge_retrieval', { query: 'harbor' });
    if (tool.selected) {
      searchHits = tool.selected;
      return use('knowledge_page_read', { pageId: searchHits[0]!.pageId });
    }
    if (tool.pageId) {
      readPageIds.push(tool.pageId);
      const next = searchHits.find((entry) => !readPageIds.includes(entry.pageId));
      if (next) return use('knowledge_page_read', { pageId: next.pageId });
      return handIn(
        'The workspace harbor shuttle departs at seven and server harbor security requires a badge.',
        readPageIds
      );
    }
    return handIn('Done.', readPageIds);
  };

  const adminAsk = ok(
    await call(
      'knowledge.ask',
      { question: 'What are the harbor shuttle and security rules?' },
      team.administrator
    )
  );
  expect(searchHits.map((entry) => entry.scope).sort()).toEqual(['server', 'workspace']);
  expect(adminAsk.citations).toHaveLength(2);
  const wsCitation = adminAsk.citations.find((c: { reference: string }) =>
    c.reference.includes('/workspace/')
  );
  const srvCitation = adminAsk.citations.find((c: { reference: string }) =>
    c.reference.includes('/server/')
  );
  expect(wsCitation).toMatchObject({ revision: workspaceRevision });
  expect(srvCitation).toMatchObject({ revision: serverRevision });
  expect(srvCitation.reference).toContain('/policy-harbor');

  // knowledge.answer also cites both scopes cleanly.
  readPageIds.length = 0;
  searchHits = [];
  const adminAnswer = ok(
    await call(
      'knowledge.answer',
      { query: 'What are the harbor shuttle and security rules?' },
      team.administrator
    )
  );
  expect(adminAnswer.citations).toHaveLength(2);
  expect(
    adminAnswer.citations.some((c: { reference: { scopeId: string } }) =>
      c.reference.scopeId.includes('/server/')
    )
  ).toBe(true);

  // 2. Non-administrator Workspace member never receives Server Knowledge or unavailableSources=['server'].
  let memberPayload: { overviews?: unknown[]; unavailableSources?: string[] } | undefined;
  let memberHits: Array<{ pageId: string; scope: string }> = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      memberPayload = userJson(request);
      return use('knowledge_retrieval', { query: 'harbor' });
    }
    if (tool.selected) {
      memberHits = tool.selected;
      return use('knowledge_page_read', { pageId: memberHits[0]!.pageId });
    }
    return handIn('The workspace harbor shuttle departs at seven.', [tool.pageId]);
  };

  const memberAsk = ok(
    await call('knowledge.ask', { question: 'When does the harbor shuttle depart?' }, team.member)
  );
  expect(memberPayload?.unavailableSources).toEqual([]);
  expect(memberHits.map((entry) => entry.scope)).toEqual(['workspace']);
  expect(memberAsk.citations).toHaveLength(1);
  expect(memberAsk.citations[0].reference).toContain('/workspace/');

  // 3. Shared Workspace Thread: even when an administrator asks the Knowledge Manager in a shared Thread, Server Knowledge stays out.
  const sharedThread = ok(
    await call(
      'thread.create',
      { name: 'Shared Harbor Chat', visibility: 'workspace' },
      team.administrator
    )
  ).id as string;
  let sharedKnowledgeHits: Array<{ pageId: string; scope: string }> = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) return use('knowledge_retrieval', { query: 'harbor' });
    if (tool.selected) {
      sharedKnowledgeHits = tool.selected;
      return use('knowledge_page_read', { pageId: sharedKnowledgeHits[0]!.pageId });
    }
    return handIn('The workspace harbor shuttle departs at seven.', [tool.pageId]);
  };
  ok(
    await call(
      'conversation.submit',
      {
        threadId: sharedThread,
        targetRef: 'internal-role:knowledge-manager',
        input: 'What are the harbor rules?',
      },
      team.administrator
    )
  );
  expect(sharedKnowledgeHits.map((entry) => entry.scope)).toEqual(['workspace']);
});

it('usage.read records Knowledge Manager calls for Workspace Knowledge and User Memory ask and maintain', async () => {
  // knowledge.ask in Workspace
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) return use('knowledge_retrieval', { query: 'harbor' });
    if (tool.selected) return use('knowledge_page_read', { pageId: tool.selected[0]!.pageId });
    return handIn('The workspace harbor shuttle departs at seven.', [tool.pageId]);
  };
  const askRes = ok(
    await call('knowledge.ask', { question: 'When does the harbor shuttle depart?' })
  );

  // knowledge.maintain in Workspace
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined)
      return use('knowledge_notebook_update', { summary: 'No changes required.' });
    return { text: 'Done.' };
  };
  const maintainRes = ok(
    await call('knowledge.maintain', {
      instruction: 'Check harbor page.',
    })
  );

  const wsUsage = ok(await call('usage.read', { limit: 100 }));
  const wsKmCalls = wsUsage.capabilityCalls.filter(
    (entry: { agentId?: string; operation?: string }) =>
      entry.agentId === 'knowledge-manager' && entry.operation === 'knowledge_manager'
  );
  const wsAskCallIds = new Set(
    wsKmCalls
      .filter((c: { turnId?: string }) => c.turnId === askRes.turnId)
      .map((c: { id: string }) => c.id)
  );
  const wsMaintainCallIds = new Set(
    wsKmCalls
      .filter((c: { turnId?: string }) => c.turnId === maintainRes.turnId)
      .map((c: { id: string }) => c.id)
  );
  expect(wsAskCallIds.size).toBeGreaterThan(0);
  expect(wsMaintainCallIds.size).toBeGreaterThan(0);
  expect(
    wsUsage.usageRecords.some((r: { capabilityCallId?: string }) =>
      r.capabilityCallId ? wsAskCallIds.has(r.capabilityCallId) : false
    )
  ).toBe(true);
  expect(
    wsUsage.usageRecords.some((r: { capabilityCallId?: string }) =>
      r.capabilityCallId ? wsMaintainCallIds.has(r.capabilityCallId) : false
    )
  ).toBe(true);

  // memory_ask (from a private Assistant conversation in personal Workspace) and memory.maintain
  const privateThread = ok(
    await core.call(
      'thread.create',
      {
        workspaceId: personalWorkspaceId,
        name: 'Private Coffee Chat',
        visibility: 'private',
      },
      team.owner.session
    )
  ).id as string;
  let memAskTurnId = '';
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (toolNames(request).includes('knowledge_retrieval')) {
      if (tool === undefined) return use('knowledge_retrieval', { query: 'coffee' });
      if (tool.selected) return use('knowledge_page_read', { pageId: tool.selected[0]!.pageId });
      return handIn('Your favourite coffee is dark roast.', [tool.pageId]);
    }
    if (tool === undefined) return use('memory_ask', { question: 'What is my favourite coffee?' });
    memAskTurnId = tool.turnId ?? '';
    return { text: 'Your favourite coffee is dark roast.' };
  };
  ok(
    await core.call(
      'conversation.submit',
      {
        workspaceId: personalWorkspaceId,
        threadId: privateThread,
        targetRef: 'internal-role:assistant',
        input: 'Remind me what my favourite coffee is.',
      },
      team.owner.session
    )
  );
  expect(memAskTurnId).toMatch(/^tu_/);
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined)
      return use('knowledge_notebook_update', { summary: 'No memory changes needed.' });
    return { text: 'Done.' };
  };
  const memMaintain = ok(
    await core.call(
      'memory.maintain',
      {
        workspaceId: personalWorkspaceId,
        instruction: 'Review coffee preference.',
      },
      team.owner.session
    )
  );

  const personalUsage = ok(
    await core.call(
      'usage.read',
      { workspaceId: personalWorkspaceId, limit: 100 },
      team.owner.session
    )
  );
  const memKmCalls = personalUsage.capabilityCalls.filter(
    (entry: { agentId?: string; operation?: string }) =>
      entry.agentId === 'knowledge-manager' && entry.operation === 'knowledge_manager'
  );
  const memAskCallIds = new Set(
    memKmCalls
      .filter((c: { turnId?: string }) => c.turnId === memAskTurnId)
      .map((c: { id: string }) => c.id)
  );
  const memMaintainCallIds = new Set(
    memKmCalls
      .filter((c: { turnId?: string }) => c.turnId === memMaintain.turnId)
      .map((c: { id: string }) => c.id)
  );
  expect(memAskCallIds.size).toBeGreaterThan(0);
  expect(memMaintainCallIds.size).toBeGreaterThan(0);
  expect(
    personalUsage.usageRecords.some((r: { capabilityCallId?: string }) =>
      r.capabilityCallId ? memAskCallIds.has(r.capabilityCallId) : false
    )
  ).toBe(true);
  expect(
    personalUsage.usageRecords.some((r: { capabilityCallId?: string }) =>
      r.capabilityCallId ? memMaintainCallIds.has(r.capabilityCallId) : false
    )
  ).toBe(true);
});

it('concurrent Proposal decisions yield one winner and clean 409 conflict across Workspace, Memory, and Server Knowledge', async () => {
  // 1. Workspace Knowledge concurrent accept vs reject
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request) as { information?: { reference?: string } };
      const ref = payload.information?.reference;
      return use('knowledge_notebook_edit', {
        changes: [
          {
            path: 'harbor-race.md',
            content: page(
              'Harbor race note',
              'The workspace harbor shuttle departs at eight.',
              { kind: 'workspace', workspaceId: team.workspaceId },
              ref ? [ref] : []
            ),
          },
        ],
      });
    }
    if (tool.changedPaths)
      return use('knowledge_notebook_update', { summary: 'Add harbor race note.' });
    return { text: 'Done.' };
  };
  const wsProposal = ok(
    await call('knowledge.tell', {
      content: 'The workspace harbor shuttle departs at eight.',
      sources: [],
    })
  );
  expect(wsProposal.outcome).toBe('review-required');
  const wsRace = await Promise.all([
    call('knowledge.proposal.decide', {
      proposalId: wsProposal.proposalId,
      candidateRevision: wsProposal.candidateRevision,
      decision: 'accepted',
    }),
    call('knowledge.proposal.decide', {
      proposalId: wsProposal.proposalId,
      candidateRevision: wsProposal.candidateRevision,
      decision: 'rejected',
    }),
  ]);
  expect(wsRace.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(wsRace.find((r) => r.status === 409)?.body).toMatchObject({ code: 'conflict' });

  // 2. User Memory concurrent accept vs reject
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request) as { information?: { reference?: string } };
      const ref = payload.information?.reference;
      return use('knowledge_notebook_edit', {
        changes: [
          {
            path: 'lunch.md',
            content: page(
              'Lunch',
              'I prefer noodles for lunch.',
              { kind: 'user', userId: team.owner.userId },
              ref ? [ref] : []
            ),
          },
        ],
      });
    }
    if (tool.changedPaths)
      return use('knowledge_notebook_update', { summary: 'Add lunch preference.' });
    return { text: 'Done.' };
  };
  const memProposal = ok(
    await core.call(
      'memory.tell',
      {
        workspaceId: personalWorkspaceId,
        content: 'I prefer noodles for lunch.',
        sources: [],
      },
      team.owner.session
    )
  );
  expect(memProposal.outcome).toBe('review-required');
  const memRace = await Promise.all([
    core.call(
      'memory.proposal.decide',
      {
        proposalId: memProposal.proposalId,
        candidateRevision: memProposal.candidateRevision,
        decision: 'accepted',
      },
      team.owner.session
    ),
    core.call(
      'memory.proposal.decide',
      {
        proposalId: memProposal.proposalId,
        candidateRevision: memProposal.candidateRevision,
        decision: 'rejected',
      },
      team.owner.session
    ),
  ]);
  expect(memRace.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(memRace.find((r) => r.status === 409)?.body).toMatchObject({ code: 'conflict' });

  // 3. Server Knowledge concurrent accept vs reject
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request) as { information?: { reference?: string } };
      const ref = payload.information?.reference;
      return use('knowledge_notebook_edit', {
        changes: [
          {
            path: 'server-race.md',
            content: page(
              'Server race note',
              'Server race verification page.',
              { kind: 'server' },
              ref ? [ref] : []
            ),
          },
        ],
      });
    }
    if (tool.changedPaths)
      return use('knowledge_notebook_update', { summary: 'Add server race note.' });
    return { text: 'Done.' };
  };
  const srvProposal = ok(
    await core.call(
      'knowledge.server.tell',
      {
        content: 'Server race verification note.',
        sources: [],
      },
      team.administrator.session
    )
  );
  expect(srvProposal.outcome).toBe('review-required');
  const srvRace = await Promise.all([
    core.call(
      'knowledge.server.proposal.decide',
      {
        proposalId: srvProposal.proposalId,
        candidateRevision: srvProposal.candidateRevision,
        decision: 'accepted',
      },
      team.administrator.session
    ),
    core.call(
      'knowledge.server.proposal.decide',
      {
        proposalId: srvProposal.proposalId,
        candidateRevision: srvProposal.candidateRevision,
        decision: 'rejected',
      },
      team.administrator.session
    ),
  ]);
  expect(srvRace.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(srvRace.find((r) => r.status === 409)?.body).toMatchObject({ code: 'conflict' });
});

it('fails knowledge.ask before the next model call and before storing an answer when administrator right is revoked mid-question', async () => {
  // 1. Revoked before the second model call: model call 2 never runs and no answer is stored.
  const firstAdminToken = await issueToken(core, team.administrator, team.member, {
    scope: 'server-admin',
  });
  const memberAdmin = await openSession(core, 'member', 'sign-in');
  let callCountBeforeTool = 0;
  provider.answer = async (request) => {
    callCountBeforeTool += 1;
    const tool = resultOf(request);
    if (tool === undefined) {
      ok(
        await core.call(
          'credential.revoke',
          { kind: 'access-token', id: firstAdminToken.tokenId },
          team.administrator.session
        )
      );
      return use('knowledge_retrieval', { query: 'harbor' });
    }
    throw new Error('Model must not be called again after administrator right is revoked.');
  };
  const revokedMidTool = await call(
    'knowledge.ask',
    { question: 'What are the harbor security rules?' },
    memberAdmin
  );
  expect(revokedMidTool.status, revokedMidTool.raw).toBe(422);
  expect(revokedMidTool.body).toMatchObject({ code: 'knowledge_query_failed' });
  expect(callCountBeforeTool).toBe(1);
  const failedTurn1 = ok(
    await call(
      'turn.read',
      {
        threadId: revokedMidTool.body.details.threadId,
        turnId: revokedMidTool.body.details.turnId,
      },
      team.administrator
    )
  );
  expect(failedTurn1.status).toBe('failed');
  expect(JSON.stringify(failedTurn1)).not.toContain('badges');

  // 2. Revoked while the model produces its final answer: refused before storing the answer.
  const secondAdminToken = await issueToken(core, team.administrator, team.member, {
    scope: 'server-admin',
  });
  const memberAdmin2 = await openSession(core, 'member', 'sign-in');
  let serverPageId = '';
  provider.answer = async (request) => {
    const tool = resultOf(request);
    if (tool === undefined) return use('knowledge_retrieval', { query: 'harbor' });
    if (tool.selected) {
      const serverHit = tool.selected.find((entry: { scope: string }) => entry.scope === 'server');
      expect(serverHit).toBeDefined();
      serverPageId = serverHit.pageId;
      return use('knowledge_page_read', { pageId: serverPageId });
    }
    // Revoke right before handing in the final answer.
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: secondAdminToken.tokenId },
        team.administrator.session
      )
    );
    return handIn('Server security requires badges at the harbor gate.', [serverPageId]);
  };
  const revokedBeforeStore = await call(
    'knowledge.ask',
    { question: 'What are the harbor security rules?' },
    memberAdmin2
  );
  expect(revokedBeforeStore.status, revokedBeforeStore.raw).toBe(422);
  expect(revokedBeforeStore.body).toMatchObject({ code: 'knowledge_query_failed' });
  const failedTurn2 = ok(
    await call(
      'turn.read',
      {
        threadId: revokedBeforeStore.body.details.threadId,
        turnId: revokedBeforeStore.body.details.turnId,
      },
      team.administrator
    )
  );
  expect(failedTurn2.status).toBe('failed');
  expect(JSON.stringify(failedTurn2)).not.toContain('Server security requires badges');

  // 3. The same person remains an active Workspace member and can still ask Workspace Knowledge only.
  let seenScopes: string[] = [];
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) return use('knowledge_retrieval', { query: 'harbor' });
    if (tool.selected) {
      seenScopes = tool.selected.map((entry: { scope: string }) => entry.scope);
      return use('knowledge_page_read', { pageId: tool.selected[0]!.pageId });
    }
    return handIn('The workspace harbor shuttle departs at seven.', [tool.pageId]);
  };
  const afterDemotion = ok(
    await call('knowledge.ask', { question: 'When does the harbor shuttle depart?' }, memberAdmin2)
  );
  expect(seenScopes.length).toBeGreaterThan(0);
  expect(seenScopes.every((scope) => scope === 'workspace')).toBe(true);
  expect(afterDemotion.citations).toHaveLength(1);
});

it('records only pages delivered by merged retrieval so editing or withdrawing a same-ID dropped page leaves the calling Assistant Turn usable', async () => {
  // Create same-ID page "dock.md" in BOTH Workspace (higher score) and Server (lower score),
  // plus 22 matching Workspace filler pages so BM25 corpus IDF stays balanced against the 22
  // Server overview-cap fillers below.
  const wsHead = ok(await call('knowledge.notebook.list', {}));
  const wsCreated = ok(
    await call('knowledge.notebook.update', {
      baseRevision: wsHead.notebookRevision,
      summary: 'Add workspace dock lantern schedule and corpus fillers',
      changes: [
        {
          path: 'dock.md',
          content: page(
            'Dock lantern schedule',
            'Dock lantern dock lantern dock lantern shines at Pier 1.',
            { kind: 'workspace', workspaceId: team.workspaceId }
          ),
        },
        ...Array.from({ length: 22 }, (_, index) => {
          const slug = `z-filler-${String(index + 1).padStart(2, '0')}`;
          return {
            path: `${slug}.md`,
            content: page(
              `Workspace routine entry ${slug}`,
              `Routine workspace catalog description ${slug}.`,
              { kind: 'workspace', workspaceId: team.workspaceId }
            ),
          };
        }),
      ],
    })
  );
  let wsDockRevision: string = wsCreated.notebookRevision;

  // Create Server page "dock.md" plus 22 alphabetically earlier filler pages via one
  // knowledge.server.tell + accept so Server "dock" stays outside the 4 KiB Server navigation
  // overview (Part F) and this test isolates merged knowledge_retrieval(limit: 1).
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request) as { information?: { reference?: string } };
      const ref = payload.information?.reference;
      const fillers = Array.from({ length: 22 }, (_, index) => {
        const slug = `a-filler-${String(index + 1).padStart(2, '0')}`;
        return {
          path: `${slug}.md`,
          content: page(
            `Server operational catalog entry ${slug} covering general routine procedures and baseline checklists`,
            `Routine operational catalog description ${slug}: ${'general catalog guidance '.repeat(10).trim()}.`,
            { kind: 'server' },
            ref ? [ref] : []
          ),
        };
      });
      return use('knowledge_notebook_edit', {
        changes: [
          ...fillers,
          {
            path: 'dock.md',
            content: page('Dock note', 'Lantern note.', { kind: 'server' }, ref ? [ref] : []),
          },
        ],
      });
    }
    if (tool.changedPaths) {
      return use('knowledge_notebook_update', { summary: 'Add server dock note.' });
    }
    return { text: 'Done.' };
  };
  const srvTell1 = ok(
    await core.call(
      'knowledge.server.tell',
      { content: 'Server dock lantern note.', sources: [] },
      team.administrator.session
    )
  );
  const srvAccepted1 = ok(
    await core.call(
      'knowledge.server.proposal.decide',
      {
        proposalId: srvTell1.proposalId,
        candidateRevision: srvTell1.candidateRevision,
        decision: 'accepted',
      },
      team.administrator.session
    )
  );
  let srvDockRevision: string = srvAccepted1.notebookRevision;

  // Prepare an open Server Proposal that edits Server "dock.md" so we can accept it atomically
  // mid-Assistant-Turn without starting a nested model run.
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request) as {
        information?: { reference?: string };
        pages?: Array<{ pageId: string; path: string }>;
      };
      const dockPage = payload.pages?.find((p) => p.path === 'dock.md');
      return use('knowledge_page_read', { pageId: dockPage!.pageId });
    }
    if (tool.content !== undefined) {
      const firstUser = userJson(request) as { information?: { reference?: string } };
      const ref = firstUser.information?.reference;
      return use('knowledge_notebook_edit', {
        changes: [
          {
            path: 'dock.md',
            content: page(
              'Dock note updated',
              'Updated server lantern note.',
              { kind: 'server' },
              ref ? [ref] : []
            ),
          },
        ],
      });
    }
    if (tool.changedPaths) {
      return use('knowledge_notebook_update', { summary: 'Update server dock note.' });
    }
    return { text: 'Done.' };
  };
  const srvEditProposal = ok(
    await core.call(
      'knowledge.server.tell',
      { content: 'Updated server lantern note.', sources: [] },
      team.administrator.session
    )
  );
  expect(srvEditProposal.outcome).toBe('review-required');

  const adminThread = ok(
    await call(
      'thread.create',
      { name: 'Admin merged limit check', visibility: 'private' },
      team.administrator
    )
  );

  // Helper that runs an Assistant Turn calling knowledge_ask -> knowledge_retrieval(limit: 1),
  // executes `mutateAfterAsk` right after knowledge_ask returns to the Assistant, and captures
  // any stale-knowledge reminders emitted to the Assistant.
  const runAssistantTurnWithMutation = async (
    prompt: string,
    mutateAfterAsk: () => Promise<void>
  ) => {
    let assistantAsked = false;
    let mutated = false;
    let selectedFromSearch: Array<{ pageId: string; scope: string }> = [];
    const assistantUserMessages: string[] = [];

    provider.answer = async (request) => {
      const tools = toolNames(request);
      const isKnowledgeManager = tools.includes('knowledge_retrieval');
      const tool = resultOf(request);

      if (isKnowledgeManager) {
        if (tool === undefined) {
          return use('knowledge_retrieval', { query: 'dock lantern', limit: 1 });
        }
        if (tool.selected) {
          selectedFromSearch = tool.selected;
          return use('knowledge_page_read', { pageId: tool.selected[0]!.pageId });
        }
        return handIn('The dock lantern shines at Pier 1.', [tool.pageId]);
      }

      // Personal Assistant messages:
      const messages = (request.body?.messages ?? []) as Array<{
        role?: string;
        content?: unknown;
      }>;
      for (const msg of messages) {
        if (msg.role === 'user') assistantUserMessages.push(messageText(msg.content));
      }
      if (!assistantAsked && tool === undefined) {
        assistantAsked = true;
        return use('knowledge_ask', { question: 'Where is the dock lantern?' });
      }
      if (!mutated) {
        mutated = true;
        await mutateAfterAsk();
      }
      return { text: 'The dock lantern shines at Pier 1.' };
    };

    const reply = await core.call(
      'conversation.submit',
      {
        workspaceId: team.workspaceId,
        threadId: adminThread.id,
        targetRef: 'internal-role:assistant',
        input: prompt,
      },
      team.administrator.session
    );
    return { reply, selectedFromSearch, assistantUserMessages };
  };

  // 1. Edit ONLY the dropped Server "dock" page: Assistant Turn stays usable with zero stale reminder.
  const afterEditDropped = await runAssistantTurnWithMutation(
    'Check dock lantern before server edit.',
    async () => {
      const accepted = ok(
        await core.call(
          'knowledge.server.proposal.decide',
          {
            proposalId: srvEditProposal.proposalId,
            candidateRevision: srvEditProposal.candidateRevision,
            decision: 'accepted',
          },
          team.administrator.session
        )
      );
      srvDockRevision = accepted.notebookRevision;
    }
  );
  expect(afterEditDropped.selectedFromSearch).toHaveLength(1);
  expect(afterEditDropped.selectedFromSearch[0]!.scope).toBe('workspace');
  expect(afterEditDropped.selectedFromSearch[0]!.pageId).toMatch(/\/dock$/);
  const turn1 = ok(afterEditDropped.reply);
  expect(turn1.outcome).toBe('answered');
  expect(turn1.turn.status).toBe('completed');
  expect(
    afterEditDropped.assistantUserMessages.some((text) =>
      text.includes('These Knowledge pages were changed after you got them')
    )
  ).toBe(false);

  // 2. Withdraw (mask) ONLY the dropped Server "dock" page: Assistant Turn still succeeds cleanly.
  const afterWithdrawDropped = await runAssistantTurnWithMutation(
    'Check dock lantern before server mask.',
    async () => {
      const firstMask = await core.call(
        'knowledge.server.mask',
        {
          pageId: 'dock',
          baseRevision: srvDockRevision,
          reason: 'Withdraw dropped server page to verify scope isolation.',
        },
        team.administrator.session
      );
      expect(firstMask.status).toBe(409);
      const confirmationDigest = firstMask.body.details.confirmationDigest as string;
      const masked = ok(
        await core.call(
          'knowledge.server.mask',
          {
            pageId: 'dock',
            baseRevision: srvDockRevision,
            reason: 'Withdraw dropped server page to verify scope isolation.',
            confirmationDigest,
          },
          team.administrator.session
        )
      );
      srvDockRevision = masked.notebookRevision;
    }
  );
  expect(afterWithdrawDropped.selectedFromSearch).toHaveLength(1);
  expect(afterWithdrawDropped.selectedFromSearch[0]!.scope).toBe('workspace');
  const serverOverview = (afterWithdrawDropped.assistantUserMessages[0] ?? '').split(
    '## Server Knowledge'
  )[1];
  expect(serverOverview).toBeDefined();
  expect(serverOverview).not.toContain('`dock`');
  const turn2 = ok(afterWithdrawDropped.reply);
  expect(turn2.outcome).toBe('answered');
  expect(turn2.turn.status).toBe('completed');
  expect(
    afterWithdrawDropped.assistantUserMessages.some((text) =>
      text.includes('These Knowledge pages were changed after you got them')
    )
  ).toBe(false);

  // 3. Edit the DELIVERED Workspace "dock" page: existing stale-knowledge check MUST still trigger.
  const afterEditDelivered = await runAssistantTurnWithMutation(
    'Check dock lantern before workspace edit.',
    async () => {
      const updated = ok(
        await call('knowledge.notebook.update', {
          baseRevision: wsDockRevision,
          summary: 'Update delivered workspace dock page',
          changes: [
            {
              path: 'dock.md',
              content: page(
                'Dock lantern schedule',
                'Dock lantern dock lantern dock lantern moved to Pier 2.',
                { kind: 'workspace', workspaceId: team.workspaceId }
              ),
            },
          ],
        })
      );
      wsDockRevision = updated.notebookRevision;
    }
  );
  expect(afterEditDelivered.selectedFromSearch).toHaveLength(1);
  expect(afterEditDelivered.selectedFromSearch[0]!.scope).toBe('workspace');
  expect(
    afterEditDelivered.assistantUserMessages.some((text) =>
      text.includes('These Knowledge pages were changed after you got them: "dock"')
    )
  ).toBe(true);
});

it('damaged Server Knowledge reports unavailableSources=["server"] to authorized administrators without breaking Workspace knowledge.ask', async () => {
  await core.stop();
  await writeFile(join(team.dataRoot, 'server', 'knowledge', 'knowledge.sqlite'), 'corrupt-bytes');
  core = await start();

  let seenPayload: { unavailableSources?: string[] } | undefined;
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      seenPayload = userJson(request);
      return use('knowledge_retrieval', { query: 'harbor' });
    }
    if (tool.selected) return use('knowledge_page_read', { pageId: tool.selected[0]!.pageId });
    return handIn(
      'The workspace harbor shuttle departs at seven.',
      [tool.pageId],
      'Server Knowledge was unavailable.'
    );
  };

  const answer = ok(
    await call(
      'knowledge.ask',
      { question: 'When does the harbor shuttle depart?' },
      team.administrator
    )
  );
  expect(seenPayload?.unavailableSources).toEqual(['server']);
  expect(answer.citations).toHaveLength(1);
  expect(answer.citations[0].reference).toContain('/workspace/');
});
