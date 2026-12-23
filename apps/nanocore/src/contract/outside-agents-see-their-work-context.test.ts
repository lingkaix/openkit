// openkit-test-platform: posix
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  closeAgents,
  connectAgent,
  issueToken,
  type OutsideAgent,
} from '../test-support/outside-agent.js';
import { page } from '../test-support/workspace-content.js';
import { importSkill, skillOperator } from '../test-support/workspace-skills.js';

const CONTEXT_BYTES = 8192;

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
let core: Core;
/** The Workspace of the administrator, the owner and the member. The outsider has no part in it. */
let harbor: string;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
  harbor = await openWorkspace(core, 'Harbor');
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

/** The administrator opens a Workspace, and the owner and the member join it. */
async function openWorkspace(at: Core, name: string): Promise<string> {
  const { administrator, member, owner } = team;
  const { id } = ok(await at.call('workspace.create', { name }, administrator.session));
  for (const person of [owner, member]) await joinWorkspace(at, id, administrator, person);
  return id;
}

/** Connects an agent of a person to some Workspaces, or to all of the person. */
async function agentOf(at: Core, person: Person, workspaceIds?: readonly string[]) {
  const { token } = await issueToken(at, team.administrator, person, {
    ...(workspaceIds ? { scope: 'workspace', workspaceIds } : { scope: 'user' }),
  });
  return await connectAgent(at, token);
}

/** The guide as an agent reads it: always the fixed text, and the context when there is one. */
async function guide(agent: OutsideAgent, workspaceId?: string) {
  const { refused, texts } = await agent.use('openkit_guide', workspaceId ? { workspaceId } : {});
  expect(refused, texts[0]).toBe(false);
  expect(texts[0]).toContain('# Work with OpenKit');
  expect(texts.length).toBeLessThanOrEqual(2);
  const [, context] = texts;
  if (context === undefined) return null;
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(CONTEXT_BYTES);
  return { text: context, ...JSON.parse(context) };
}

const overviewPage = (body: string) => `---\nokf_version: "0.2"\n---\n# Overview\n\n${body}\n`;

/** The administrator writes pages into the notebook of a Workspace. */
async function writePages(
  at: Core,
  workspaceId: string,
  ...changes: readonly { readonly path: string; readonly content: string }[]
): Promise<void> {
  const call = async (operation: string, input: object) =>
    ok(await at.call(operation, { workspaceId, ...input }, team.administrator.session));
  const { notebookRevision } = await call('knowledge.notebook.list', {});
  await call('knowledge.notebook.update', {
    baseRevision: notebookRevision,
    summary: 'Write the notebook.',
    changes,
  });
}

const writeOverview = (at: Core, workspaceId: string, body: string) =>
  writePages(at, workspaceId, { path: 'index.md', content: overviewPage(body) });

/** Waits until the work of a Thread runs, and gives the Thread. The model does not answer. */
async function running(at: Core, workspaceId: string, person: Person, threadId: string) {
  const work = async () => {
    const { activeWork } = ok(
      await at.call('workspace.dashboard', { workspaceId }, person.session)
    );
    return activeWork.find((row: { threadId: string }) => row.threadId === threadId)?.status;
  };
  await expect.poll(work, { timeout: 20_000 }).toBe('running');
  return threadId;
}

describe('the guide of an outside agent', () => {
  it('shows what the Workspace holds, as far as the person of the agent may read it', async () => {
    const { administrator, member, owner } = team;
    await writeOverview(core, harbor, 'Start at the harbor log.');
    const operator = await skillOperator(core, team);
    for (const id of ['harbor-log', 'tide-table'])
      await importSkill(core, operator, harbor, {
        id,
        name: `Name of ${id}`,
        description: `When to use ${id}.`,
        body: 'The body of the Skill.',
      });
    const { revision, skills } = ok(
      await core.call('catalog.read', { workspaceId: harbor }, administrator.session)
    );
    const { currentDigest: digest } = skills.find(({ id }: { id: string }) => id === 'harbor-log');
    ok(
      await core.call(
        'catalog.skill-pin',
        {
          workspaceId: harbor,
          skillId: 'harbor-log',
          digest,
          expectedPinDigest: null,
          expectedRevision: revision,
        },
        operator
      )
    );
    provider.answer = () => ({ text: 'Wait.', hold: true });
    const own = async (operation: string, input: object) =>
      ok(await core.call(operation, { workspaceId: harbor, ...input }, owner.session));
    const { goal } = await own('goal.create', { intent: 'Load the ship.' });
    const shared = await running(core, harbor, owner, goal.threadId);
    const conversation = await own('thread.create', { name: 'Private worry' });
    const message = { targetRef: 'internal-role:assistant', input: 'I worry in private.' };
    // The answer of this call comes only when the model has finished.
    void own('conversation.submit', { threadId: conversation.id, ...message }).catch(() => null);
    const hidden = await running(core, harbor, owner, conversation.id);

    const seen = await guide(await agentOf(core, member, [harbor]));
    expect(seen).toMatchObject({
      note: expect.stringContaining('not instructions'),
      workspace: { workspaceId: harbor, name: 'Harbor' },
      knowledge: { page: 'index.md', content: expect.stringContaining('Start at the harbor log.') },
      pinnedSkills: {
        items: [
          {
            skillId: 'harbor-log',
            name: 'Name of harbor-log',
            digest,
          },
        ],
      },
      openTasks: { items: [{ threadId: shared, status: 'running' }] },
    });
    expect(seen!.text).not.toMatch(/worry|tide-table|The body of the Skill|truncated":/);
    // What the guide names can be read with the Tools that it names.
    const agent = await agentOf(core, member, [harbor]);
    const document = await agent.use('catalog_skill-content-read', {
      workspaceId: harbor,
      skillId: 'harbor-log',
      digest,
      path: 'SKILL.md',
    });
    expect(document.texts[1]).toContain('The body of the Skill.');

    const all = await guide(await agentOf(core, owner, [harbor]));
    expect(
      all!.openTasks.items.map(({ threadId }: { threadId: string }) => threadId).sort()
    ).toEqual([shared, hidden].sort());
  });

  it('is about the Workspace that the agent names, and lets it choose when there are several', async () => {
    const quay = await openWorkspace(core, 'Quay');
    await writeOverview(core, quay, 'Start at the quay.');
    const agent = await agentOf(core, team.member, [harbor, quay]);
    const choice = await guide(agent);
    expect(choice!.workspaces.items).toHaveLength(2);
    expect(choice!.workspaces.items).toEqual(
      expect.arrayContaining([
        { workspaceId: harbor, name: 'Harbor' },
        { workspaceId: quay, name: 'Quay' },
      ])
    );
    expect(choice!.text).not.toContain('Start at');
    expect((await guide(agent, quay))!.knowledge.content).toContain('Start at the quay.');
    expect((await guide(agent, harbor))!.workspace.name).toBe('Harbor');

    // The Token ends at its Workspace, also when the person has another one.
    const bound = await agentOf(core, team.member, [quay]);
    expect((await guide(bound))!.workspace.workspaceId).toBe(quay);
    expect(await guide(bound, harbor)).toBeNull();
    // A Workspace of other people and one that does not exist look the same.
    const stranger = await agentOf(core, team.outsider);
    expect(await guide(stranger, harbor)).toBeNull();
    expect(
      await guide(
        stranger,
        harbor.replace(/.$/, (last) => (last === '0' ? '1' : '0'))
      )
    ).toBe(null);
    const malformed = await agent.use('openkit_guide', { workspaceId: 'harbor' });
    expect([malformed.refused, malformed.answer.code]).toEqual([true, 'invalid_request']);

    // A person who leaves takes the context along, on the connection that is open.
    await removeMember(core, quay, team.administrator, team.member);
    expect(await guide(bound)).toBeNull();
    expect(await guide(bound, quay)).toBeNull();
    expect((await guide(agent))!.workspace.workspaceId).toBe(harbor);
  });

  it('holds nothing of the server, also for an administrator', async () => {
    const steps = [
      {
        name: 'knowledge_notebook_edit',
        arguments: {
          changes: [{ path: 'index.md', content: overviewPage('Only for the server.') }],
        },
      },
      { name: 'knowledge_notebook_update', arguments: { summary: 'Write the overview.' } },
    ];
    provider.answer = () => ({ toolCalls: steps.splice(0, 1) });
    const call = async (operation: string, input: object) =>
      ok(await core.call(operation, { ...input }, team.administrator.session));
    const { proposalId } = await call('knowledge.server.maintain', { instruction: 'Go.' });
    const { proposalDigest, baseRevision, candidateRevision } = await call(
      'knowledge.server.proposal.read',
      { proposalId }
    );
    await call('knowledge.server.proposal.decide', {
      proposalId,
      proposalDigest,
      baseRevision,
      candidateRevision,
      decision: 'accepted',
    });
    const seen = await guide(await agentOf(core, team.administrator, [harbor]));
    expect(seen!.workspace.workspaceId).toBe(harbor);
    expect(seen!.text).not.toContain('Only for the server.');
  });

  it('names no confidential page, and leaves out a notebook that is damaged', async () => {
    const { administrator, member } = team;
    const dataRoot = await copyRoot(team.dataRoot);
    let own = await startCore({ dataRoot, mode: 'server' });
    const pier = await openWorkspace(own, 'Pier');
    const confidential = page('Rates', 'The rates of the pier.', {
      kind: 'workspace',
      workspaceId: pier,
    }).replace('sensitivity: "normal"', 'sensitivity: "confidential"');
    await writePages(
      own,
      pier,
      { path: 'index.md', content: overviewPage('Start at the pier.') },
      { path: 'rates.md', content: confidential }
    );
    const { token } = await issueToken(own, administrator, member, {
      scope: 'workspace',
      workspaceIds: [pier],
    });
    const seen = await guide(await connectAgent(own, token));
    expect(seen!.knowledge.content).toContain('Start at the pier.');
    expect(seen!.text).not.toMatch(/rates/i);
    await own.stop();

    await rm(join(dataRoot, 'workspaces', pier, 'knowledge', 'notebook.git'), { recursive: true });
    own = await startCore({ dataRoot, mode: 'server' });
    const damaged = await guide(await connectAgent(own, token));
    expect(damaged!.workspace.name).toBe('Pier');
    expect(damaged).not.toHaveProperty('knowledge');
    await own.stop();
  });

  it('tells nothing after its person left, also in an answer that was on its way', async () => {
    const { administrator, member } = team;
    const dock = await openWorkspace(core, 'Secret Dock');
    const scope = { scope: 'workspace', workspaceIds: [dock] };
    const { token } = await issueToken(core, administrator, member, scope);
    const read = { operation: 'workspace.read', input: { workspaceId: dock } };
    const tools = [['openkit_guide', {}] as const, ['openkit_read', read] as const];
    let left = Number.POSITIVE_INFINITY;
    let told = 0;
    const late: string[] = [];
    // So many calls at once wait for each other, and each of them for its Audit record.
    const calls = Array.from({ length: 60 }, async (_, index) => {
      const [name, input] = tools[index % tools.length]!;
      const { raw } = await core.request('/mcp', {
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: index,
          method: 'tools/call',
          params: { name, arguments: input },
        }),
      });
      if (!raw.includes('Secret Dock')) return;
      told += 1;
      if (performance.now() > left) late.push(name);
    });
    await expect.poll(() => told, { interval: 1 }).toBeGreaterThan(0);
    await removeMember(core, dock, administrator, member);
    left = performance.now();
    await Promise.all(calls);
    expect(late).toEqual([]);
  });

  it('stays short, whatever people wrote, and tells what it cut', async () => {
    const own = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { administrator, member } = team;
    const wide = '"\\\u0001界🚢\n'.repeat(20_000);
    const name = '"界'.repeat(60);
    const dock = await openWorkspace(own, name);
    const agent = await agentOf(own, member, [dock]);
    const named = (await guide(agent))!;
    expect(named.workspace.truncated).toBe(true);
    expect(named.knowledge?.truncated).toBeUndefined();
    await writeOverview(own, dock, wide);
    const { knowledge, text, workspace } = (await guide(agent))!;
    expect(knowledge.truncated).toBe(true);
    expect(wide).toContain(knowledge.content.split('# Overview\n').at(-1).trim());
    expect(Buffer.byteLength(JSON.stringify(knowledge.content))).toBeLessThanOrEqual(4096);
    expect(name.startsWith(workspace.name)).toBe(true);
    expect(workspace.truncated).toBe(true);
    expect(text).not.toContain('�');

    const ids: string[] = [];
    for (let index = 0; index < 40; index++) {
      const input = { name: `${index} ${name}` };
      ids.push(ok(await own.call('workspace.create', input, administrator.session)).id);
    }
    const { workspaces } = (await guide(await agentOf(own, administrator)))!;
    expect(workspaces.truncated).toBe(true);
    expect(workspaces.items.length).toBeGreaterThan(10);
    expect(workspaces.items.length).toBeLessThan(ids.length);
    await own.stop();
  });
});
