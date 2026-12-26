// openkit-test-platform: posix
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  joinWorkspace,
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
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let ownerPersonalWorkspaceId: string;
let adminPersonalWorkspaceId: string;
let memberPersonalWorkspaceId: string;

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

function draftOnePageWithModel(
  pagePath: string,
  title: string,
  body: string,
  ownerScope:
    | { readonly kind: 'workspace'; readonly workspaceId: string }
    | { readonly kind: 'user'; readonly userId: string }
    | { readonly kind: 'server' },
  summary: string
): void {
  provider.answer = (request) => {
    const tool = resultOf(request);
    if (tool === undefined) {
      const payload = userJson(request) as { information?: { reference?: string } };
      const ref = payload.information?.reference;
      return use('knowledge_notebook_edit', {
        changes: [
          {
            path: pagePath,
            content: page(title, body, ownerScope, ref ? [ref] : []),
          },
        ],
      });
    }
    if (tool.changedPaths) {
      return use('knowledge_notebook_update', { summary });
    }
    return { text: 'Done.' };
  };
}

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  core = await start();
  await joinWorkspace(core, team.workspaceId, team.owner, team.administrator);

  // Trigger personal Workspace creation for each person via workspace.list.
  ownerPersonalWorkspaceId = await findPersonalWorkspaceId(team.owner);
  adminPersonalWorkspaceId = await findPersonalWorkspaceId(team.administrator);
  memberPersonalWorkspaceId = await findPersonalWorkspaceId(team.member);

  // Create one private Assistant Timeline for owner and administrator so memory.tell is admitted.
  ok(
    await core.call(
      'thread.create',
      { workspaceId: ownerPersonalWorkspaceId, name: 'Owner timeline' },
      team.owner.session
    )
  );
  ok(
    await core.call(
      'thread.create',
      { workspaceId: adminPersonalWorkspaceId, name: 'Admin timeline' },
      team.administrator.session
    )
  );
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('surfaces Workspace, User Memory, and Server Knowledge Proposals in the right Needs You list with ownerScope and POST actions (A-KNW-18)', async () => {
  // Member has never used User Memory: attention.list must stay empty and never create user.sqlite.
  const memberUserDb = join(team.dataRoot, 'users', team.member.userId, 'user.sqlite');
  expect(existsSync(memberUserDb)).toBe(false);
  const initialMemberAttention = ok(
    await core.call(
      'attention.list',
      { workspaceId: memberPersonalWorkspaceId },
      team.member.session
    )
  );
  expect(initialMemberAttention.items).toEqual([]);
  expect(existsSync(memberUserDb)).toBe(false);

  // 1. Draft one Workspace Knowledge Proposal in the shared Workspace via knowledge.tell.
  draftOnePageWithModel(
    'shared-guide.md',
    'Shared guide',
    'Shared guide body.',
    { kind: 'workspace', workspaceId: team.workspaceId },
    'Propose shared workspace guide.'
  );
  const wsTold = ok(
    await core.call(
      'knowledge.tell',
      { workspaceId: team.workspaceId, content: 'Shared guide body.', sources: [] },
      team.owner.session
    )
  );
  expect(wsTold.outcome).toBe('review-required');
  const wsProposalId = wsTold.proposalId as string;

  // 2. Draft one User Memory Proposal for the owner via memory.tell.
  draftOnePageWithModel(
    'owner-pref.md',
    'Owner preference',
    'Owner prefers morning updates.',
    { kind: 'user', userId: team.owner.userId },
    'Propose owner memory preference.'
  );
  const ownerMemTold = ok(
    await core.call(
      'memory.tell',
      {
        workspaceId: ownerPersonalWorkspaceId,
        content: 'Owner prefers morning updates.',
        sources: [],
      },
      team.owner.session
    )
  );
  expect(ownerMemTold.outcome).toBe('review-required');
  const ownerMemProposalId = ownerMemTold.proposalId as string;

  // 3. Draft one User Memory Proposal for the administrator via memory.tell.
  draftOnePageWithModel(
    'admin-pref.md',
    'Admin preference',
    'Admin prefers concise summaries.',
    { kind: 'user', userId: team.administrator.userId },
    'Propose admin memory preference.'
  );
  const adminMemTold = ok(
    await core.call(
      'memory.tell',
      {
        workspaceId: adminPersonalWorkspaceId,
        content: 'Admin prefers concise summaries.',
        sources: [],
      },
      team.administrator.session
    )
  );
  expect(adminMemTold.outcome).toBe('review-required');
  const adminMemProposalId = adminMemTold.proposalId as string;

  // 4. Draft one Server Knowledge Proposal via knowledge.server.tell.
  draftOnePageWithModel(
    'deployment-rule.md',
    'Deployment rule',
    'Backups run nightly at two.',
    { kind: 'server' },
    'Propose nightly backup rule.'
  );
  const serverTold = ok(
    await core.call(
      'knowledge.server.tell',
      { content: 'Backups run nightly at two.', sources: [] },
      team.administrator.session
    )
  );
  expect(serverTold.outcome).toBe('review-required');
  const serverProposalId = serverTold.proposalId as string;

  // Shared Workspace attention.list shows ONLY the shared Workspace Proposal — even for the administrator!
  const sharedForAdmin = ok(
    await core.call('attention.list', { workspaceId: team.workspaceId }, team.administrator.session)
  ).items as Array<{
    id: string;
    source: { type: string; ownerScope?: unknown; knowledgeProposalId?: string };
    actions: Array<{ kind: string; method?: string }>;
  }>;
  const sharedKnowledgeRows = sharedForAdmin.filter((row) => row.source.type === 'knowledge');
  expect(sharedKnowledgeRows.map((row) => row.source.knowledgeProposalId)).toEqual([wsProposalId]);
  expect(sharedKnowledgeRows[0]!.source.ownerScope).toEqual({
    kind: 'workspace',
    workspaceId: team.workspaceId,
  });
  expect(sharedKnowledgeRows[0]!.actions.map((a) => [a.kind, a.method])).toEqual([
    ['accept_knowledge', 'POST'],
    ['reject_knowledge', 'POST'],
    ['defer', 'POST'],
  ]);

  // Owner (non-admin) personal Workspace shows owner's Memory Proposal ONLY — zero Server Knowledge, zero admin Memory!
  const ownerPersonalRows = (
    ok(
      await core.call(
        'attention.list',
        { workspaceId: ownerPersonalWorkspaceId },
        team.owner.session
      )
    ).items as Array<{
      id: string;
      source: { type: string; ownerScope?: unknown; knowledgeProposalId?: string };
      actions: Array<{ kind: string; method?: string }>;
    }>
  ).filter((row) => row.source.type === 'knowledge');
  expect(ownerPersonalRows.map((row) => row.source.knowledgeProposalId)).toEqual([
    ownerMemProposalId,
  ]);
  expect(ownerPersonalRows[0]!.source.ownerScope).toEqual({
    kind: 'user',
    userId: team.owner.userId,
  });
  expect(ownerPersonalRows[0]!.actions.map((a) => [a.kind, a.method])).toEqual([
    ['accept_knowledge', 'POST'],
    ['reject_knowledge', 'POST'],
    ['defer', 'POST'],
  ]);

  // Administrator personal Workspace shows administrator's own Memory Proposal AND Server Knowledge Proposal,
  // and NEVER owner's Memory Proposal!
  const adminPersonalRows = (
    ok(
      await core.call(
        'attention.list',
        { workspaceId: adminPersonalWorkspaceId },
        team.administrator.session
      )
    ).items as Array<{
      id: string;
      source: { type: string; ownerScope?: unknown; knowledgeProposalId?: string };
      actions: Array<{ kind: string; method?: string }>;
    }>
  ).filter((row) => row.source.type === 'knowledge');
  expect(adminPersonalRows.map((row) => row.source.knowledgeProposalId).sort()).toEqual(
    [adminMemProposalId, serverProposalId].sort()
  );
  const adminMemRow = adminPersonalRows.find(
    (row) => row.source.knowledgeProposalId === adminMemProposalId
  )!;
  const serverRow = adminPersonalRows.find(
    (row) => row.source.knowledgeProposalId === serverProposalId
  )!;
  expect(adminMemRow.source.ownerScope).toEqual({
    kind: 'user',
    userId: team.administrator.userId,
  });
  expect(serverRow.source.ownerScope).toEqual({ kind: 'server' });
  expect(serverRow.actions.map((a) => [a.kind, a.method])).toEqual([
    ['accept_knowledge', 'POST'],
    ['reject_knowledge', 'POST'],
    ['defer', 'POST'],
  ]);

  // Deciding the Memory Proposal and Server Proposal at their own operations clears them from Needs you.
  ok(
    await core.call(
      'memory.proposal.decide',
      {
        proposalId: adminMemProposalId,
        candidateRevision: adminMemTold.candidateRevision,
        decision: 'accepted',
      },
      team.administrator.session
    )
  );
  ok(
    await core.call(
      'knowledge.server.proposal.decide',
      {
        proposalId: serverProposalId,
        candidateRevision: serverTold.candidateRevision,
        decision: 'rejected',
      },
      team.administrator.session
    )
  );
  const adminPersonalAfter = (
    ok(
      await core.call(
        'attention.list',
        { workspaceId: adminPersonalWorkspaceId },
        team.administrator.session
      )
    ).items as Array<{ source: { type: string } }>
  ).filter((row) => row.source.type === 'knowledge');
  expect(adminPersonalAfter).toEqual([]);
});

it('keeps an administrator personal Workspace attention.list working when Server Knowledge storage is damaged', async () => {
  // Draft one fresh admin Memory Proposal so we can verify it still surfaces when Server Knowledge is damaged.
  draftOnePageWithModel(
    'still-visible.md',
    'Still visible',
    'Visible even when server store is damaged.',
    { kind: 'user', userId: team.administrator.userId },
    'Propose visible memory note.'
  );
  const memTold = ok(
    await core.call(
      'memory.tell',
      {
        workspaceId: adminPersonalWorkspaceId,
        content: 'Visible even when server store is damaged.',
        sources: [],
      },
      team.administrator.session
    )
  );
  expect(memTold.outcome).toBe('review-required');

  await core.stop();
  await writeFile(
    join(team.dataRoot, 'server', 'knowledge', 'knowledge.sqlite'),
    'not-a-valid-sqlite-database',
    'utf8'
  );
  core = await start();

  const adminPersonalRows = (
    ok(
      await core.call(
        'attention.list',
        { workspaceId: adminPersonalWorkspaceId },
        team.administrator.session
      )
    ).items as Array<{
      source: { type: string; knowledgeProposalId?: string; ownerScope?: unknown };
    }>
  ).filter((row) => row.source.type === 'knowledge');
  expect(adminPersonalRows.map((row) => row.source.knowledgeProposalId)).toEqual([
    memTold.proposalId,
  ]);
  expect(adminPersonalRows[0]!.source.ownerScope).toEqual({
    kind: 'user',
    userId: team.administrator.userId,
  });
});
