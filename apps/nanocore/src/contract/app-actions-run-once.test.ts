// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BirdApp } from '../test-support/app-actions.js';
import { type ActionRule, arrangeActionRules } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  type Reply,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  closeAgents,
  connectAgent,
  type Issue,
  issueToken,
} from '../test-support/outside-agent.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
/** The model with which the administrator prepares a change of the Policy. */
let provider: ModelProvider;
/** The deployment of every case that needs no rule about Actions. */
let shared: Core;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  shared = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

/** An agent that a person connected with a Token of their own. */
async function agentOf(core: Core, person: Person, scope = 'workspace') {
  const { token: secret, tokenId } = await issueToken(core, team.administrator, person, {
    scope,
    ...(scope === 'user' ? {} : { workspaceIds: [team.workspaceId] }),
  });
  return { ...(await connectAgent(core, secret)), secret, tokenId };
}

type Agent = Awaited<ReturnType<typeof agentOf>>;

/** Core answers that the call did nothing, and why. */
async function expectRefused(
  reply: Promise<{ refused: boolean; texts: string[]; answer: { code: string } }>,
  code: string
) {
  const { refused, texts, answer } = await reply;
  expect(refused, texts[0]).toBe(true);
  expect(answer.code, texts[0]).toBe(code);
}

describe('an Action of an App', () => {
  it('runs once for one request id of its App, however often and wherever it is sent', async () => {
    const birds = await BirdApp.create(shared, team.workspaceId, team.owner);
    const other = await BirdApp.create(shared, team.workspaceId, team.owner);
    const agent = await agentOf(shared, team.member);
    const heron = (await birds.find(agent))({ kind: 'heron', seen: 2 });

    const sent = await Promise.all([1, 2, 3, 4].map(() => agent.call('action.call', heron)));
    for (const { refused, texts } of sent) expect(refused, texts[0]).toBe(false);
    expect(new Set(sent.map(({ texts }) => texts[0])).size).toBe(1);
    const [record, ...more] = await birds.records();
    expect(more).toEqual([]);
    expect(record).toMatchObject({
      id: sent[0]!.answer.result.id,
      data: { kind: 'heron', seen: 2 },
    });

    // The request id belongs to its first content and its first caller.
    await expectRefused(
      agent.call('action.call', { ...heron, arguments: { kind: 'heron', seen: 3 } }),
      'idempotency_key_conflict'
    );
    await expectRefused(
      (await agentOf(shared, team.owner)).call('action.call', heron),
      'idempotency_key_conflict'
    );
    expect(await birds.values()).toEqual(['heron 2']);

    // In another App, or for another operation, the same request id is another request.
    const { requestId } = heron as { requestId: string };
    const curlew = (await other.find(agent))({ kind: 'curlew', seen: 1 }, requestId);
    expect((await agent.call('action.call', curlew)).refused).toBe(false);
    expect(await other.values()).toEqual(['curlew 1']);
    ok(await birds.add('birds', { kind: 'snipe', seen: 4 }, team.owner, requestId));
    expect(await birds.values()).toEqual(['heron 2', 'snipe 4']);
  });

  it('gives the same result after Core died, and creates nothing again', async () => {
    let core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const birds = await BirdApp.create(core, team.workspaceId, team.owner);
    const agent = await agentOf(core, team.member);
    const heron = (await birds.find(agent))({ kind: 'heron', seen: 2 });
    const first = await agent.call('action.call', heron);
    expect(first.refused, first.texts[0]).toBe(false);

    await core.kill();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    const again = await (await connectAgent(core, agent.secret)).call('action.call', heron);
    expect(again.texts).toEqual(first.texts);
    expect(await birds.in(core).values()).toEqual(['heron 2']);
  });

  it('takes only the version that it names and only values that its App accepts', async () => {
    const birds = await BirdApp.create(shared, team.workspaceId, team.owner);
    const agent = await agentOf(shared, team.member);
    const call = await birds.find(agent);
    const refuse = async (input: Issue, code: string) =>
      await expectRefused(agent.call('action.call', input), code);

    await refuse(call({ seen: 1 }), 'validation_failed');
    await refuse(call({ kind: 'heron', seen: 'many' }), 'validation_failed');
    // `checked` is a field of the same records, but the App does not export it.
    await refuse(call({ kind: 'heron', checked: true }), 'validation_failed');
    const heron = call({ kind: 'heron' });
    const { key } = heron as { key: { appId: string } };
    await refuse({ ...heron, version: `sha256:${'0'.repeat(64)}` }, 'not_found');
    await refuse({ ...heron, bindingRevision: 2 }, 'not_found');
    await refuse({ ...heron, key: { ...key, actionId: 'count_fish' } }, 'not_found');
    await refuse({ ...heron, key: { ...key, appId: randomUUID() } }, 'not_found');
    expect(await birds.records()).toEqual([]);

    // A refused call used no request id.
    expect((await agent.call('action.call', heron)).refused).toBe(false);
    expect(await birds.records()).toHaveLength(1);
  });

  it('is there only for a caller who may change the Workspace', async () => {
    const birds = await BirdApp.create(shared, team.workspaceId, team.owner);
    const call = (await birds.find(await agentOf(shared, team.member)))({ kind: 'heron' });
    const { workspaceId } = team;
    const reader = await agentOf(shared, team.member, 'workspace-readonly');
    const search = await reader.read('action.search', { workspaceId, query: '', limit: 50 });
    expect(search.answer.items ?? []).toEqual([]);
    expect((await reader.call('action.call', call)).refused).toBe(true);
    const stranger = await agentOf(shared, team.outsider, 'user');
    expect((await stranger.call('action.call', call)).refused).toBe(true);
    expect(await birds.records()).toEqual([]);
  });
});

describe('an Action that a person has to approve', () => {
  type Rule = { readonly scope?: { readonly actions?: readonly string[] } };

  const approval = (person: Person): ActionRule => ({
    workspaceId: team.workspaceId,
    userId: person.userId,
    right: 'action.execute',
    effect: 'require_approval',
  });
  const prohibition = (person: Person): ActionRule => ({
    ...approval(person),
    effect: 'prohibit',
  });

  /** A deployment with rules about Actions, one App, and an agent of the member. */
  async function arrange(...rules: readonly ActionRule[]) {
    const dataRoot = await copyRoot(team.dataRoot);
    await arrangeActionRules(dataRoot, team.administrator.userId, rules);
    const core = await startCore({ dataRoot, mode: 'server' });
    const birds = await BirdApp.create(core, team.workspaceId, team.owner);
    const agent = await agentOf(core, team.member);
    return { core, birds, agent, call: await birds.find(agent) };
  }

  interface Asked {
    readonly approvalRequestId: string;
    readonly threadId: string;
    readonly turnId: string;
  }

  /** Sends a call that has to wait, and gives the approval that Core names. */
  async function ask(agent: Pick<Agent, 'call'>, input: Issue): Promise<Asked> {
    const { refused, texts, answer } = await agent.call('action.call', input);
    expect(refused, texts[0]).toBe(true);
    expect(answer.code, texts[0]).toBe('approval_required');
    const { approvalRequestId, threadId, turnId } = answer.details;
    return { approvalRequestId, threadId, turnId };
  }

  const answer = (
    core: Core,
    asked: Asked,
    person: Person,
    decision: 'granted' | 'denied' = 'granted'
  ): Promise<Reply> =>
    core.call(
      'approval.respond',
      { workspaceId: team.workspaceId, ...asked, decision },
      person.session
    );

  /** The approvals that wait for one person. */
  async function waiting(core: Core, person: Person): Promise<string[]> {
    const { items } = ok(
      await core.call('attention.list', { workspaceId: team.workspaceId }, person.session)
    );
    return items.flatMap(({ source }: { source: { approvalRequestId?: string } }) =>
      source.approvalRequestId ? [source.approvalRequestId] : []
    );
  }

  const isActionRule = ({ scope }: Rule) => scope?.actions?.includes('action.execute');

  /** Prepares a change of the rules about Actions, which the administrator then applies to a running Core. */
  async function prepare(core: Core, revise: (rules: readonly Rule[]) => readonly Rule[]) {
    const { administrator } = team;
    const proposal = await proposePolicy(core, provider, administrator, (document) => {
      const { statements }: { statements: Rule[] } = document;
      const others = statements.filter((statement) => !isActionRule(statement));
      return { ...document, statements: [...others, ...revise(statements.filter(isActionRule))] };
    });
    return async () =>
      ok(await core.call('administration.configuration-apply', proposal, administrator.session));
  }

  it('waits for the person of the agent, and then runs once with the values that were asked', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    const heron = call({ kind: 'heron', seen: 2 });
    // Equal calls ask once, also at the same time.
    const [asked, ...same] = await Promise.all([1, 2, 3].map(() => ask(agent, heron)));
    for (const other of same) expect(other).toEqual(asked);
    expect(await waiting(core, team.member)).toEqual([asked!.approvalRequestId]);
    expect(await birds.records()).toEqual([]);

    // The person reads the exact values. Nobody else does.
    const { workspaceId } = team;
    const thread = { workspaceId, threadId: asked!.threadId };
    const shown = ok(await core.call('thread.dashboard', thread, team.member.session));
    const [request] = shown.pendingRequests;
    expect(request).toMatchObject({ canRespond: true, approvalEffect: { status: 'available' } });
    expect(JSON.parse(request.approvalEffect.detail).arguments).toEqual(heron);
    expect((await core.call('thread.dashboard', thread, team.owner.session)).status).toBe(404);

    // Neither the agent nor another member can answer for the person.
    const response = { workspaceId, ...asked!, decision: 'granted' };
    expect((await agent.call('approval.respond', response)).refused).toBe(true);
    for (const person of [team.owner, team.administrator])
      expect((await answer(core, asked!, person)).status).toBeGreaterThanOrEqual(400);
    await expectRefused(
      agent.call('action.call', { ...heron, arguments: { kind: 'heron', seen: 3 } }),
      'idempotency_key_conflict'
    );
    await ask(agent, heron);
    // Another person learns nothing about it, also when the same request id is sent.
    const free = await agentOf(core, team.owner);
    await expectRefused(free.call('action.call', heron), 'idempotency_key_conflict');
    expect(await birds.records()).toEqual([]);

    // Two answers at the same time still give one record.
    const answers = await Promise.all([1, 2].map(() => answer(core, asked!, team.member)));
    expect(answers.some(({ status }) => status === 200)).toBe(true);
    expect(await birds.values()).toEqual(['heron 2']);
    expect(await waiting(core, team.member)).toEqual([]);
    const result = await agent.call('action.call', heron);
    expect(result.refused, result.texts[0]).toBe(false);
    expect(result.answer.result.id).toBe((await birds.records())[0]!.id);
    await expectRefused(free.call('action.call', heron), 'idempotency_key_conflict');
    expect(await birds.values()).toEqual(['heron 2']);

    // Another person, for whom there is no rule, still calls without an approval.
    const curlew = (await birds.find(free))({ kind: 'curlew', seen: 1 });
    expect((await free.call('action.call', curlew)).refused).toBe(false);
    expect(await birds.values()).toEqual(['curlew 1', 'heron 2']);
  });

  it('never runs after the person said no, also not when the call comes again', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    const heron = call({ kind: 'heron' });
    const asked = await ask(agent, heron);
    ok(await answer(core, asked, team.member, 'denied'));
    await expectRefused(agent.call('action.call', heron), 'action_not_run');
    expect((await answer(core, asked, team.member)).status).toBeGreaterThanOrEqual(400);
    expect(await birds.records()).toEqual([]);
    // The same wish under a new request id asks again.
    const next = await ask(agent, call({ kind: 'heron' }));
    expect(next.approvalRequestId).not.toBe(asked.approvalRequestId);
  });

  it('asks nobody about values that its App does not accept', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    await expectRefused(agent.call('action.call', call({ seen: 1 })), 'validation_failed');
    await expectRefused(
      agent.call('action.call', call({ kind: 'heron', checked: true })),
      'validation_failed'
    );
    expect(await waiting(core, team.member)).toEqual([]);
    const { workspaceId } = team;
    const threads = ok(await core.call('thread.list', { workspaceId }, team.member.session));
    expect(threads.items).toEqual([]);
    expect(await birds.records()).toEqual([]);
  });

  it('stays asked while Core is down, and runs when the person answers afterwards', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    const heron = call({ kind: 'heron', seen: 2 });
    const asked = await ask(agent, heron);
    await core.kill();
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    const later = await connectAgent(next, agent.secret);
    expect(await ask(later, heron)).toEqual(asked);
    expect(await birds.in(next).records()).toEqual([]);
    ok(await answer(next, asked, team.member));
    expect(await birds.in(next).values()).toEqual(['heron 2']);
    const result = await later.call('action.call', heron);
    expect(result.refused, result.texts[0]).toBe(false);
  });

  it('does not run under a rule that changed after the call, also not when it changed back', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    const inputs = ['heron', 'curlew', 'snipe'].map((kind) => call({ kind }));
    const asked: Asked[] = [];
    for (const input of inputs) asked.push(await ask(agent, input));
    let first: readonly Rule[] = [];

    // The rule is gone. The approval was for a call under the rule.
    const remove = await prepare(core, (rules) => {
      first = rules;
      return [];
    });
    await remove();
    await answer(core, asked[0]!, team.member);
    await expectRefused(agent.call('action.call', inputs[0]!), 'action_not_run');
    // The same rule is back, as a new decision of the administrator.
    await (await prepare(core, () => first))();
    await answer(core, asked[1]!, team.member);
    await expectRefused(agent.call('action.call', inputs[1]!), 'action_not_run');
    // A prohibition also wins over an approval that already waits.
    const again = await ask(agent, call({ kind: 'plover' }));
    await (
      await prepare(core, (rules) => rules.map((rule) => ({ ...rule, effect: 'prohibit' })))
    )();
    for (const request of [asked[2]!, again]) await answer(core, request, team.member);
    expect((await agent.call('action.call', inputs[2]!)).refused).toBe(true);
    expect(await birds.records()).toEqual([]);
  });

  it('ends in one way when the rule changes at the same moment', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    /** The repeat of a call tells the same as its App. */
    const settled = async (kind: string, input: Issue) => {
      const { refused, texts } = await agent.call('action.call', input);
      const stored = (await birds.records()).filter(({ data }) => data.kind === kind);
      expect(stored, texts[0]).toHaveLength(refused ? 0 : 1);
    };
    for (const wait of [0, 5, 25]) {
      const answered = call({ kind: `answered ${wait}` });
      const asked = await ask(agent, answered);
      const raised = call({ kind: `raised ${wait}` });
      // The rule stays a rule, but it is another one.
      const apply = await prepare(core, (rules) =>
        rules.map((rule) => ({ ...rule, id: `action-rule-${wait}-changed` }))
      );
      const change = apply();
      await new Promise((resolve) => setTimeout(resolve, wait));
      await Promise.all([
        change,
        answer(core, asked, team.member),
        agent.call('action.call', raised),
      ]);
      await settled(`answered ${wait}`, answered);
      await settled(`raised ${wait}`, raised);
      await answer(core, asked, team.member);
      await settled(`answered ${wait}`, answered);
    }
  });

  it('runs at most once when Core dies while the person answers', async () => {
    let { core, birds, agent, call } = await arrange(approval(team.member));
    for (const wait of [0, 10, 40]) {
      const kind = `heron ${wait}`;
      const input = call({ kind });
      const asked = await ask(agent, input);
      const lost = answer(core, asked, team.member).catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, wait));
      await core.kill();
      await lost;
      core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
      birds = birds.in(core);
      agent = { ...agent, ...(await connectAgent(core, agent.secret)) };

      const stored = async () =>
        (await birds.records()).filter(({ data }) => data.kind === kind).length;
      const known = await agent.call('action.call', input);
      expect(await stored(), known.texts[0]).toBe(known.refused ? 0 : 1);
      if (known.answer.code === 'approval_required') {
        // The answer was lost before Core had it, so the person gives it again.
        ok(await answer(core, asked, team.member));
        expect(await stored()).toBe(1);
        continue;
      }
      if (known.refused) expect(known.answer.code).toBe('outcome_unknown');
      // A given answer is used up, whatever became of the call.
      await answer(core, asked, team.member);
      expect(await stored()).toBe(known.refused ? 0 : 1);
    }
  });

  it('does not run for an agent or a person who lost the right to ask', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    const [heron, curlew] = [call({ kind: 'heron' }), call({ kind: 'curlew' })];
    const revoked = await ask(agent, heron);
    const second = await agentOf(core, team.member);
    const removed = await ask(second, curlew);

    const token = { kind: 'access-token', id: agent.tokenId };
    ok(await core.call('credential.revoke', token, team.member.session));
    await answer(core, revoked, team.member);
    await expectRefused(second.call('action.call', heron), 'action_not_run');
    expect(await birds.records()).toEqual([]);

    await removeMember(core, team.workspaceId, team.owner, team.member);
    expect((await answer(core, removed, team.member)).status).toBeGreaterThanOrEqual(400);
    expect(await birds.records()).toEqual([]);
  });

  it('has no way around it through a plain write of the same records', async () => {
    const { birds, core } = await arrange(approval(team.member), prohibition(team.owner));
    const create = (collection: string, data: object) => ({
      method: 'POST',
      url: `/api/collections/${collection}/records`,
      body: { data },
    });
    for (const person of [team.member, team.owner]) {
      const plain = await birds.add('birds', { kind: 'heron' }, person);
      expect(plain.status, plain.raw).toBe(403);
      expect(plain.raw).toContain('count_birds');
      const batch = await birds.batch(
        [create('places', { name: 'pond' }), create('birds', { kind: 'heron' })],
        person
      );
      expect(batch.status, batch.raw).toBe(403);
      // What the App does not export stays an ordinary write.
      ok(await birds.add('places', { name: 'pond' }, person));
      ok(await birds.batch([create('places', { name: 'lake' })], person));
    }
    expect(await birds.records()).toEqual([]);
    expect(await birds.records('places')).toHaveLength(4);
    const { workspaceId } = team;
    const search = await (await agentOf(core, team.owner)).read('action.search', {
      workspaceId,
      query: '',
      limit: 50,
    });
    expect(search.answer.items ?? []).toEqual([]);
  });
});
