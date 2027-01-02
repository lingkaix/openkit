// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import { BirdApp } from '../test-support/app-actions.js';
import { arrangeActionRules } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  closeAgents,
  connectAgent,
  issueToken,
  type OutsideAgent,
} from '../test-support/outside-agent.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
/** The deployment that every case uses which leaves its people and its rules as they are. */
let shared: Core;

beforeAll(async () => {
  team = await seedTeam();
  shared = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
});

/** Connects an agent of a person to the shared Workspace, or to all Workspaces of the person. */
async function agentOf(core: Core, person: Person, scope = 'workspace') {
  const { token } = await issueToken(core, team.administrator, person, {
    scope,
    ...(scope === 'user' ? {} : { workspaceIds: [team.workspaceId] }),
  });
  return await connectAgent(core, token);
}

/** Tells whether each way of discovery shows one operation. They have to agree. */
async function shows(agent: OutsideAgent, operation: string): Promise<boolean> {
  const { answer: found } = await agent.use('openkit_search', { query: operation });
  const isFound = found.items.some(({ id }: { id: string }) => id === operation);
  const described = await agent.use('openkit_describe', { operation });
  expect(described.refused, described.texts[0]).toBe(!isFound);
  if (!isFound) {
    // It does not tell that an operation of this name exists.
    const unknown = await agent.use('openkit_describe', { operation: 'no.such-operation' });
    expect(described.texts).toEqual(unknown.texts);
  }
  return isFound;
}

const count = async (agent: OutsideAgent): Promise<number> =>
  (await agent.use('openkit_search', { query: '' })).answer.total;

/** The Actions that an agent finds in one Workspace. */
async function actions(agent: OutsideAgent, workspaceId = team.workspaceId): Promise<string[]> {
  const { answer } = await agent.read('action.search', { workspaceId, query: '', limit: 50 });
  return (answer.items ?? []).map(({ key }: { key: { appId: string } }) => key.appId).sort();
}

describe('what an outside agent finds', () => {
  it('is what its person and its Token may call, for two agents at the same time', async () => {
    const writer = await agentOf(shared, team.member);
    const reader = await agentOf(shared, team.member, 'workspace-readonly');
    const [mayWrite, mayRead] = await Promise.all([writer.tools(), reader.tools()]);

    expect(mayWrite).toEqual(expect.arrayContaining(['openkit_call', 'task_start', 'thread_list']));
    expect(mayRead).toEqual(expect.arrayContaining(['openkit_read', 'thread_list']));
    expect(mayRead).not.toContain('openkit_call');
    expect(mayRead).not.toContain('task_start');

    for (const [operation, forReader] of [
      ['thread.dashboard', true],
      ['goal.create', false],
      ['action.call', false],
    ] as const) {
      expect(await shows(writer, operation), operation).toBe(true);
      expect(await shows(reader, operation), operation).toBe(forReader);
    }
    // What is hidden does not count either.
    const { answer } = await reader.use('openkit_search', { query: '' });
    expect(answer.items.every(({ mutating }: { mutating: boolean }) => !mutating)).toBe(true);
    expect(answer.total).toBeLessThan(await count(writer));

    // To know the name is not enough.
    const goal = { workspaceId: team.workspaceId, intent: 'Compare two plans.' };
    expect((await reader.call('goal.create', goal, randomUUID())).refused).toBe(true);
  });

  it('ends with a right that ends, on a connection that is already open', async () => {
    const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { workspaceId, owner, member } = team;
    const birds = await BirdApp.create(core, workspaceId, owner);
    const agent = await agentOf(core, member);
    const input = (await birds.find(agent))({ kind: 'heron' });
    expect(await shows(agent, 'goal.create')).toBe(true);
    expect(await agent.tools()).toContain('thread_list');

    await removeMember(core, workspaceId, owner, member);
    expect(await shows(agent, 'goal.create')).toBe(false);
    // Only the Tools that explain are left.
    expect(await agent.tools()).toEqual(['openkit_search', 'openkit_describe', 'openkit_guide']);
    expect(await actions(agent)).toEqual([]);
    expect((await agent.call('action.call', input)).refused).toBe(true);
    expect(await birds.records()).toEqual([]);
    await core.stop();
  });

  it('leaves out what cannot run now, and shows it again when it can', async () => {
    let core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { workspaceId, owner, administrator, member } = team;
    const { token } = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    let agent = await connectAgent(core, token);
    ok(await core.call('workspace.archive', { workspaceId }, owner.session, randomUUID()));
    // An archived Workspace can still be read.
    expect(await shows(agent, 'goal.create')).toBe(false);
    expect(await shows(agent, 'action.call')).toBe(false);
    expect(await agent.tools()).toContain('thread_list');
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID()));
    expect(await shows(agent, 'goal.create')).toBe(true);

    await core.stop();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    await pauseAgentWork(core, administrator, true);
    agent = await connectAgent(core, token);
    // The administrator paused the work of agents. Everything else goes on.
    expect(await agent.tools()).not.toContain('task_start');
    expect(await shows(agent, 'goal.create')).toBe(false);
    expect(await shows(agent, 'action.call')).toBe(true);
    await core.stop();
  });
});

describe('the Actions that an outside agent finds', () => {
  it('are the ones that it can call as they are now', async () => {
    const { workspaceId, owner, member } = team;
    const birds = await BirdApp.create(shared, workspaceId, owner);
    const secret = { fields: [{ field: 'kind', dataClass: 'personal' }] };
    const undescribed = await BirdApp.create(shared, workspaceId, owner, secret);
    const agent = await agentOf(shared, member);
    const reader = await agentOf(shared, member, 'workspace-readonly');
    // Core cannot tell an agent what a field of an unknown class may carry, so it offers no part of it.
    expect(await actions(agent)).toEqual([birds.appId]);
    expect(await actions(reader)).toEqual([]);

    const { answer } = await agent.read('action.search', { workspaceId, query: 'kind', limit: 1 });
    const { key, version, bindingRevision } = answer.items[0];
    const named = { workspaceId, key, version, bindingRevision };
    const described = await agent.read('action.describe', named);
    expect(described.answer.input).toEqual({
      type: 'object',
      properties: {
        kind: expect.objectContaining({ type: 'string' }),
        seen: expect.objectContaining({ type: 'number' }),
        place: expect.objectContaining({ type: 'string', maxLength: 36 }),
      },
      required: ['kind'],
    });
    const undescribedApp = ok(
      await shared.call('kernel.apps.get', { workspaceId, appId: undescribed.appId }, owner.session)
    );
    const hidden = {
      ...named,
      key: { ...key, appId: undescribed.appId },
      version: undescribedApp.schemaDigest,
      bindingRevision: undescribedApp.schemaRevision,
    };
    const missing = { ...named, key: { ...key, appId: randomUUID() } };
    // What an agent cannot call and what does not exist look the same.
    const absent = await agent.read('action.describe', missing);
    expect(absent.refused).toBe(true);
    for (const [who, input] of [
      [agent, hidden],
      [reader, named],
    ] as const)
      expect((await who.read('action.describe', input)).texts).toEqual(absent.texts);

    // The App changes. What the agent found before is not there any more.
    await birds.redefine('Count all birds.');
    expect((await agent.read('action.describe', named)).refused).toBe(true);
    const stale = { ...named, requestId: randomUUID(), arguments: { kind: 'heron' } };
    expect((await agent.call('action.call', stale)).refused).toBe(true);
    expect(await actions(agent)).toEqual([birds.appId]);
  });

  it('follow the rules about the person, and about nobody else', async () => {
    const { workspaceId, owner, member, administrator } = team;
    const dataRoot = await copyRoot(team.dataRoot);
    let core = await startCore({ dataRoot, mode: 'server' });
    const birds = await BirdApp.create(core, workspaceId, owner);
    const second = ok(await core.call('workspace.create', { name: 'Second' }, owner.session)).id;
    const elsewhere = await BirdApp.create(core, second, owner);
    const tokens = await Promise.all(
      [owner, member].map((person) => issueToken(core, administrator, person, { scope: 'user' }))
    );
    const rule = { workspaceId, right: 'action.execute', effect: 'prohibit' } as const;
    for (const { right } of [rule, { right: 'action.discover' as const }]) {
      await core.stop();
      await arrangeActionRules(dataRoot, administrator.userId, [
        { ...rule, right, userId: owner.userId },
      ]);
      core = await startCore({ dataRoot, mode: 'server' });
      const [ofOwner, ofMember] = await Promise.all(
        tokens.map(({ token }) => connectAgent(core, token))
      );
      expect(await actions(ofMember!), right).toEqual([birds.appId]);
      expect(await actions(ofOwner!), right).toEqual([]);
      const call = (await birds.in(core).find(ofMember!))({ kind: 'heron' });
      const refused = await ofOwner!.call('action.call', call);
      expect(refused.refused, refused.texts[0]).toBe(right === 'action.execute');
      // The rule is about one Workspace.
      expect(await actions(ofOwner!, second), right).toEqual([elsewhere.appId]);
    }
    await core.stop();
  });
});
