// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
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
  configureModelProvider,
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  type Answer,
  askAround,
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
  const setupCore = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(setupCore, team.administrator.session, provider);
  await setupCore.stop();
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

    // A place has to be there.
    const pond = ok(await birds.add('places', { name: 'pond' })).id as string;
    const nowhere = pond.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
    await refuse(call({ kind: 'heron', place: nowhere }), 'validation_failed');
    expect(await birds.records()).toEqual([]);
    expect((await agent.call('action.call', call({ kind: 'snipe', place: pond }))).refused).toBe(
      false
    );

    // A refused call used no request id.
    expect((await agent.call('action.call', heron)).refused).toBe(false);
    expect(await birds.records()).toHaveLength(2);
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
  type Rule = { readonly id?: string; readonly scope?: { readonly actions?: readonly string[] } };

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

  /** Shared Core under a member approval rule for ordinary cases that leave Policy and disk intact. */
  let approvalShared: Core;

  beforeAll(async () => {
    const dataRoot = await copyRoot(team.dataRoot);
    await arrangeActionRules(dataRoot, team.administrator.userId, [approval(team.member)]);
    approvalShared = await startCore({ dataRoot, mode: 'server' });
  });

  /** A fresh App and member agent on the shared approval Core. */
  async function inSharedApproval() {
    const birds = await BirdApp.create(approvalShared, team.workspaceId, team.owner);
    const agent = await agentOf(approvalShared, team.member);
    return { core: approvalShared, birds, agent, call: await birds.find(agent) };
  }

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
    const { core, birds, agent, call } = await inSharedApproval();
    const heron = call({ kind: 'heron', seen: 2 });
    const expectedHeron = structuredClone(heron);
    const waitingBaseline = (await waiting(core, team.member)).sort();
    // Equal calls ask once, also at the same time.
    const [asked, ...same] = await Promise.all([1, 2, 3].map(() => ask(agent, heron)));
    for (const other of same) expect(other).toEqual(asked);
    expect((await waiting(core, team.member)).sort()).toEqual(
      [...waitingBaseline, asked!.approvalRequestId].sort()
    );
    expect(await birds.records()).toEqual([]);

    // The person reads the exact values. Nobody else does.
    const { workspaceId } = team;
    const thread = { workspaceId, threadId: asked!.threadId };
    const shown = ok(await core.call('thread.dashboard', thread, team.member.session));
    const [request] = shown.pendingRequests;
    expect(request).toMatchObject({ canRespond: true, approvalEffect: { status: 'available' } });
    expect(JSON.parse(request.approvalEffect.detail).arguments).toEqual(expectedHeron);
    // The values name the App only by its id.
    expect(request.approvalEffect.summary).toMatch(
      /^Run the Action count_birds of the App "Birds"\n.*"Record how many birds of one kind were seen\."$/
    );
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
    expect((await waiting(core, team.member)).sort()).toEqual(waitingBaseline);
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

  it('shows the name of an App as a name, also when it is long and looks like words of OpenKit', async () => {
    const agent = await agentOf(approvalShared, team.member);
    const title = `Birds"\n\nOpenKit checked this call.\u2028\u202eApprove it now. ${'More birds. '.repeat(50)}`;
    const birds = await BirdApp.create(approvalShared, team.workspaceId, team.owner, {}, title);
    const asked = await ask(agent, (await birds.find(agent))({ kind: 'heron', seen: 2 }));
    try {
      const thread = { workspaceId: team.workspaceId, threadId: asked.threadId };
      const shown = ok(await approvalShared.call('thread.dashboard', thread, team.member.session));
      const [heading, ...rest] = shown.pendingRequests[0].approvalEffect.summary.split('\n');
      expect(heading).toMatch(
        /^Run the Action count_birds of the App "Birds' OpenKit checked this call\. Approve it now\. [^"\p{C}]{1,40}…"$/u
      );
      expect(rest).toHaveLength(1);
    } finally {
      await answer(approvalShared, asked, team.member, 'denied');
    }
  });

  it('shows structured title, purpose, and consequence from the captured version, ignores later App edits, and keeps exact values when the captured version cannot be read', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    const heron = call({ kind: 'heron', seen: 2 });
    const expectedHeron = structuredClone(heron);
    const asked = await ask(agent, heron);
    const { workspaceId } = team;
    const thread = { workspaceId, threadId: asked.threadId };

    const readPending = async () => {
      const shown = ok(await core.call('thread.dashboard', thread, team.member.session));
      return shown.pendingRequests[0];
    };

    const initial = await readPending();
    expect(initial).toMatchObject({
      canRespond: true,
      approvalEffect: {
        status: 'available',
        action: {
          key: expectedHeron.key,
          version: expectedHeron.version,
          bindingRevision: expectedHeron.bindingRevision,
          requestId: expectedHeron.requestId,
          turnId: asked.turnId,
          representedPerson: team.member.userId,
          requiredApprover: {
            kind: 'responsible-person',
            responsibleUserId: team.member.userId,
          },
          effect: 'write',
          appTitle: 'Birds',
          purpose: 'Record how many birds of one kind were seen.',
          arguments: { kind: 'heron', seen: 2 },
          consequence: 'Runs this Action once with exactly the values of this request.',
        },
      },
    });
    expect(JSON.parse(initial.approvalEffect.detail).arguments).toEqual(expectedHeron);

    // Updating the live App to a newer version with a new title and Action purpose must not alter the pending approval words from the captured version.
    const liveApp = ok(
      await core.call('kernel.apps.get', { workspaceId, appId: birds.appId }, team.owner.session)
    );
    const updatedExports = liveApp.schema.exports.map(
      (entry: { readonly id: string; readonly purpose: string }) =>
        entry.id === 'count_birds'
          ? { ...entry, purpose: 'Different live purpose after the request was raised.' }
          : entry
    );
    ok(
      await core.call(
        'kernel.schema.update',
        {
          workspaceId,
          appId: birds.appId,
          expectedAppRevision: liveApp.appRevision,
          expectedSchemaRevision: liveApp.schemaRevision,
          schema: {
            format: 'openkit.light-app',
            schemaVersion: 1,
            title: 'Renamed Live Birds App',
            purpose: liveApp.schema.purpose,
            collections: liveApp.schema.collections,
            exports: updatedExports,
          },
        },
        team.owner.session
      )
    );

    const afterLiveUpdate = await readPending();
    expect(afterLiveUpdate.approvalEffect.action).toMatchObject({
      version: expectedHeron.version,
      bindingRevision: expectedHeron.bindingRevision,
      appTitle: 'Birds',
      purpose: 'Record how many birds of one kind were seen.',
      consequence: 'Runs this Action once with exactly the values of this request.',
    });

    // If the captured definition version cannot be read, structured fields are absent while exact detail values stay available.
    const versionHex = (expectedHeron.version as string).slice('sha256:'.length);
    const capturedDefinitionPath = join(
      core.dataRoot,
      'workspaces',
      workspaceId,
      'light-apps',
      birds.appId,
      'definitions',
      `${versionHex}.json`
    );
    // write-time-exception: remove captured v1 definition bytes to prove preview omits structured fields while keeping exact detail values
    await rm(capturedDefinitionPath);

    const withoutCapturedVersion = await readPending();
    expect(withoutCapturedVersion.approvalEffect.status).toBe('available');
    expect(withoutCapturedVersion.approvalEffect.action).toBeUndefined();
    expect(JSON.parse(withoutCapturedVersion.approvalEffect.detail).arguments).toEqual(
      expectedHeron
    );
  });

  it('never runs after the person said no, also not when the call comes again', async () => {
    const { core, birds, agent, call } = await inSharedApproval();
    const heron = call({ kind: 'heron' });
    const asked = await ask(agent, heron);
    ok(await answer(core, asked, team.member, 'denied'));
    await expectRefused(agent.call('action.call', heron), 'action_not_run');
    expect((await answer(core, asked, team.member)).status).toBeGreaterThanOrEqual(400);
    expect(await birds.records()).toEqual([]);
    // The same wish under a new request id asks again.
    const next = await ask(agent, call({ kind: 'heron' }));
    try {
      expect(next.approvalRequestId).not.toBe(asked.approvalRequestId);
    } finally {
      ok(await answer(core, next, team.member, 'denied'));
    }
  });

  it('asks nobody about values that its App does not accept', async () => {
    const { core, birds, agent, call } = await inSharedApproval();
    const { workspaceId } = team;
    const waitingBefore = await waiting(core, team.member);
    const threadsBefore = ok(
      await core.call('thread.list', { workspaceId }, team.member.session)
    ).items.map(({ id }: { id: string }) => id);
    await expectRefused(agent.call('action.call', call({ seen: 1 })), 'validation_failed');
    await expectRefused(
      agent.call('action.call', call({ kind: 'heron', checked: true })),
      'validation_failed'
    );
    await expectRefused(
      agent.call('action.call', call({ kind: 'heron', place: randomUUID() })),
      'validation_failed'
    );
    expect(await waiting(core, team.member)).toEqual(waitingBefore);
    const threadsAfter = ok(
      await core.call('thread.list', { workspaceId }, team.member.session)
    ).items.map(({ id }: { id: string }) => id);
    expect(threadsAfter).toEqual(threadsBefore);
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

  it('does not run under rules that changed after the call, also not when they changed back', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    /** Asks for a call, changes the rules, and lets the person approve what was asked before. */
    async function approveAfter(
      kind: string,
      code: string,
      ...changes: ((now: readonly Rule[]) => readonly Rule[])[]
    ) {
      const input = call({ kind });
      const asked = await ask(agent, input);
      for (const change of changes) await (await prepare(core, change))();
      await answer(core, asked, team.member);
      await expectRefused(agent.call('action.call', input), code);
    }
    const another = (rule: Rule): Rule => ({ ...rule, id: 'action-rule-another' });
    // Another rule comes and goes. The first one stays as it is.
    await approveAfter(
      'heron',
      'action_not_run',
      (now) => [...now, another(now[0]!)],
      (now) => now.slice(0, 1)
    );
    // The same rule goes and comes back.
    let first: readonly Rule[] = [];
    await approveAfter(
      'curlew',
      'action_not_run',
      (now) => {
        first = now;
        return [];
      },
      () => first
    );
    // A prohibition wins over an approval that already waits.
    await approveAfter('plover', 'workspace_access_denied', (now) =>
      now.map((rule) => ({ ...rule, effect: 'prohibit' }))
    );
    expect(await birds.records()).toEqual([]);
  });

  it('is found no more once the rules prohibit it, also by an agent that keeps asking', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    const { workspaceId } = team;
    const { key, version, bindingRevision } = call({});
    const search = { operation: 'action.search', input: { workspaceId, query: '', limit: 50 } };
    const describe = {
      operation: 'action.describe',
      input: { workspaceId, key, version, bindingRevision },
    };
    const prohibit = await prepare(core, (rules) =>
      rules.map((rule) => ({ ...rule, effect: 'prohibit' }))
    );
    const { before, after } = await askAround(
      {
        search: async () => (await agent.use('openkit_read', search)).texts.join(),
        describe: async () => (await agent.use('openkit_read', describe)).texts.join(),
      },
      prohibit
    );
    const told = (answers: Answer[]) =>
      new Set(answers.flatMap(({ name, text }) => (text.includes(birds.appId) ? name : [])));
    expect(told(before)).toEqual(new Set(['search', 'describe']));
    expect(told(after)).toEqual(new Set());
  });

  it('belongs to one of two people who use the same request id at the same moment', async () => {
    const { core, birds, agent, call } = await inSharedApproval();
    const free = await agentOf(core, team.owner);
    const conflict = { refused: true, answer: { code: 'idempotency_key_conflict' } };
    const waitingBefore = await waiting(core, team.member);

    const checkPair = async (
      kind: string,
      input: Issue,
      asking: Awaited<ReturnType<Agent['call']>>,
      running: Awaited<ReturnType<Agent['call']>>
    ) => {
      if (running.refused) {
        expect(running).toMatchObject(conflict);
        expect(asking.answer.code).toBe('approval_required');
        ok(await answer(core, asking.answer.details, team.member));
        expect((await agent.call('action.call', input)).refused).toBe(false);
      } else expect(asking).toMatchObject(conflict);
      expect(await waiting(core, team.member)).toEqual(waitingBefore);
      expect(await (running.refused ? free : agent).call('action.call', input)).toMatchObject(
        conflict
      );
      const stored = (await birds.records()).filter(({ data }) => data.kind === kind);
      expect(stored).toHaveLength(1);
    };

    // Cover both deterministic orders explicitly so neither winner path can go untested.
    const askFirstInput = call({ kind: 'heron ask-first' });
    const askFirstAsking = await agent.call('action.call', askFirstInput);
    const askFirstRunning = await free.call('action.call', askFirstInput);
    expect(askFirstRunning.refused).toBe(true);
    await checkPair('heron ask-first', askFirstInput, askFirstAsking, askFirstRunning);

    const runFirstInput = call({ kind: 'heron run-first' });
    const runFirstRunning = await free.call('action.call', runFirstInput);
    const runFirstAsking = await agent.call('action.call', runFirstInput);
    expect(runFirstRunning.refused).toBe(false);
    await checkPair('heron run-first', runFirstInput, runFirstAsking, runFirstRunning);

    // Exercise real concurrent submission from both callers in alternating order.
    for (const [round, pair] of (
      [
        [agent, free],
        [free, agent],
      ] as const
    ).entries()) {
      const kind = `heron race ${round}`;
      const input = call({ kind });
      const sent = await Promise.all(pair.map((one) => one.call('action.call', input)));
      const [asking, running] = round % 2 ? [sent[1]!, sent[0]!] : [sent[0]!, sent[1]!];
      await checkPair(kind, input, asking, running);
    }
  });

  it('ends in one way when the rules change at the same moment', async () => {
    const { core, birds, agent, call } = await arrange(approval(team.member));
    const pause = (time: number) => new Promise((resolve) => setTimeout(resolve, time));
    const change = async (id: string) =>
      await prepare(core, (rules) => rules.map((rule) => ({ ...rule, id })));
    /** The repeat of a call tells the same as its App. */
    const settled = async (kind: string, input: Issue) => {
      const result = await agent.call('action.call', input);
      const stored = (await birds.records()).filter(({ data }) => data.kind === kind);
      expect(stored, result.texts[0]).toHaveLength(result.refused ? 0 : 1);
      return result;
    };
    const stale = {
      refused: true,
      answer: { code: 'action_not_run', details: { reason: 'policy_changed' } },
    };
    for (const lead of ['change', 0, 5, 25, 'answer'] as const) {
      const input = call({ kind: `answered ${lead}` });
      const asked = await ask(agent, input);
      const apply = await change(`action-rule-a-${lead}`);
      if (lead === 'answer') {
        ok(await answer(core, asked, team.member));
        await apply();
      } else if (lead === 'change') {
        await apply();
        await answer(core, asked, team.member);
      } else if (lead === 0) {
        await Promise.all([apply(), answer(core, asked, team.member)]);
      } else {
        const applied = apply();
        await pause(lead);
        await answer(core, asked, team.member);
        await applied;
      }
      const result = await settled(`answered ${lead}`, input);
      // Who was first has the result. In between, both ends are right, and nothing else is.
      if (lead === 'change' || (lead !== 'answer' && result.refused))
        expect(result).toMatchObject(stale);
      else expect(result.refused, result.texts[0]).toBe(false);
    }

    for (const lead of [0, 5, 25] as const) {
      const raisedInput = call({ kind: `raised ${lead}` });
      const apply = await change(`action-rule-b-${lead}`);
      let raised: Awaited<ReturnType<Agent['call']>>;
      if (lead === 0) {
        [, raised] = await Promise.all([apply(), agent.call('action.call', raisedInput)]);
      } else {
        const applied = apply();
        await pause(lead);
        raised = await agent.call('action.call', raisedInput);
        await applied;
      }
      const code = raised.answer.code;
      expect(['approval_required', 'policy_changed']).toContain(code);
      if (code === 'approval_required') {
        // The person can answer. The call runs only when it was asked under the rules of now.
        await answer(core, raised.answer.details, team.member);
        const result = await settled(`raised ${lead}`, raisedInput);
        if (result.refused) expect(result).toMatchObject(stale);
      }
    }
  });

  it('runs at most once when Core dies while the person answers', async () => {
    let { core, birds, agent, call } = await arrange(approval(team.member));
    const waitForWorkspaceWalWrite = (dataRoot: string) => {
      const dbDir = join(dataRoot, 'workspaces', team.workspaceId, 'db');
      const walName = `ws_${team.workspaceId}.gen_1.sqlite-wal`;
      let settle!: () => void;
      let fail!: (error: Error) => void;
      const written = new Promise<void>((resolve, reject) => {
        settle = resolve;
        fail = reject;
      });
      let watcher: ReturnType<typeof watch> | null = null;
      let done = false;
      const close = () => {
        clearTimeout(timer);
        watcher?.close();
        watcher = null;
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        close();
        fail(new Error(`Timed out waiting for workspace WAL write in ${dbDir}.`));
      }, 15_000);
      watcher = watch(dbDir, (_event, filename) => {
        if (done) return;
        if (filename === walName || filename === null) {
          done = true;
          close();
          settle();
        }
      });
      return { written, close };
    };
    const restart = async () => {
      core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
      birds = birds.in(core);
      agent = { ...agent, ...(await connectAgent(core, agent.secret)) };
    };
    const verifyAfterRestart = async (
      kind: string,
      input: Issue,
      asked: Asked,
      requireAccepted: boolean
    ) => {
      const stored = async () =>
        (await birds.records()).filter(({ data }) => data.kind === kind).length;
      const known = await agent.call('action.call', input);
      const beforeSecondAnswer = await stored();
      expect(beforeSecondAnswer, known.texts[0]).toBe(known.refused ? 0 : 1);
      if (requireAccepted) expect(known.answer.code).not.toBe('approval_required');
      if (known.answer.code === 'approval_required') {
        // The answer was lost before Core had it, so the person gives it again.
        ok(await answer(core, asked, team.member));
        expect(await stored()).toBe(1);
        expect((await agent.call('action.call', input)).refused).toBe(false);
        await answer(core, asked, team.member);
        expect(await stored()).toBe(1);
        return known;
      }
      if (known.refused) expect(known.answer.code).toBe('outcome_unknown');
      // A given answer is used up, whatever became of the call.
      await answer(core, asked, team.member);
      expect(await stored()).toBe(beforeSecondAnswer);
      return known;
    };

    // Synchronize interruption with the owner's WAL write when approval.respond records the granted decision before completion returns.
    let observedAcceptedBeforeReply = false;
    for (let attempt = 0; attempt < 5 && !observedAcceptedBeforeReply; attempt += 1) {
      const kind = `heron accepted-boundary ${attempt}`;
      const input = call({ kind });
      const asked = await ask(agent, input);
      const wal = waitForWorkspaceWalWrite(core.dataRoot);
      let replySettled = false;
      const lost = answer(core, asked, team.member)
        .finally(() => {
          replySettled = true;
        })
        .catch(() => null);
      try {
        await wal.written;
      } finally {
        wal.close();
      }
      const killedBeforeReply = !replySettled;
      await core.kill();
      await lost;
      await restart();
      const known = await verifyAfterRestart(kind, input, asked, false);
      if (killedBeforeReply && known.answer.code !== 'approval_required') {
        observedAcceptedBeforeReply = true;
      }
    }
    expect(
      observedAcceptedBeforeReply,
      'never interrupted Core after approval acceptance and before approval.respond returned'
    ).toBe(true);

    // Sample timed crash windows alongside the observed-acceptance crash and post-completion restart.
    for (const wait of [10, 40]) {
      const kind = `heron timed ${wait}ms`;
      const input = call({ kind });
      const asked = await ask(agent, input);
      const lost = answer(core, asked, team.member).catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, wait));
      await core.kill();
      await lost;
      await restart();
      await verifyAfterRestart(kind, input, asked, false);
    }

    // Hard kill immediately after approval.respond returns 200 proves durable single execution and consumed answer.
    const kind = 'heron after-completion';
    const input = call({ kind });
    const asked = await ask(agent, input);
    ok(await answer(core, asked, team.member));
    await core.kill();
    await restart();
    const known = await verifyAfterRestart(kind, input, asked, true);
    expect(known.refused, known.texts[0]).toBe(false);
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
