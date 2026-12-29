// openkit-test-platform: posix
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import { openThreeNotebooks, THREE_NOTEBOOKS } from '../test-support/three-notebooks.js';

/*
 * An agent that works for a person holds a Token of that person. What a notebook says about facts and
 * people is decided by the person, so the Token is not enough for it. (A-KNW-6)
 */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let notebooks: ReturnType<typeof openThreeNotebooks>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
  notebooks = openThreeNotebooks({ core: () => core, provider, team });
  // Memory is used from a private conversation of its person.
  ok(
    await core.call(
      'thread.create',
      { workspaceId: team.workspaceId, name: 'Mine' },
      team.owner.session
    )
  );
});
beforeEach(async () => {
  core = await runningCore(core);
});
afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

describe.each(THREE_NOTEBOOKS)('%s', (name) => {
  /** The Token that an agent of the person has, and the strongest one that this person can have. */
  async function agentOfPerson() {
    const tokenOf = (input: object) =>
      issueToken(core, team.administrator, notebooks[name].person, { ...input });
    const own = await tokenOf({ scope: 'user' });
    const { token } =
      name === 'Server Knowledge'
        ? await tokenOf({ scope: 'server-admin', workspaceIds: [] })
        : own;
    return { token: own.token, caller: { authorization: `Bearer ${token}` } };
  }

  it('takes the decision about a Proposal from its person only', async () => {
    const notebook = notebooks[name];
    const shown = await notebook.propose({ ferry: 'The ferry leaves at noon.' });
    const { token, caller } = await agentOfPerson();
    for (const decision of ['accepted', 'rejected', 'deferred'] as const) {
      const reply = await notebook.decide(shown, decision, caller);
      expect(reply.status, reply.raw).toBe(403);
    }
    // An agent of the person comes in through /mcp and finds the same end.
    const agent = await connectAgent(core, token);
    const { refused, texts } = await agent.call(...notebook.decisionOn(shown, 'accepted'));
    expect(refused, texts[0]).toBe(true);

    expect(await notebook.holding('noon')).toEqual([]);
    // Nothing was decided: the person still decides about exactly this.
    expect(await notebook.read(shown.proposalId)).toEqual(shown);
    ok(await notebook.decide(shown, 'accepted'));
    expect(await notebook.holding('noon')).toEqual(['ferry']);
  });

  it('brings back an earlier text of a page for its person only', async () => {
    const notebook = notebooks[name];
    const publish = async (body: string) =>
      ok(await notebook.decide(await notebook.propose({ mill: body }), 'accepted'));
    await publish('The mill grinds barley.');
    const earlier = await notebook.revision();
    await publish('The mill grinds oats.');
    const [operation, input] = notebook.restoreOf(await notebook.revision(), earlier, 'mill');
    const { token, caller } = await agentOfPerson();

    const reply = await notebook.call(operation, input, caller);
    expect(reply.status, reply.raw).toBe(403);
    const agent = await connectAgent(core, token);
    const { refused, texts } = await agent.call(operation, input);
    expect(refused, texts[0]).toBe(true);
    if (name === 'Server Knowledge')
      for (const { session } of [team.owner, team.member])
        expect((await notebook.call(operation, input, session)).status).toBe(403);
    expect(await notebook.holding('barley')).toEqual([]);

    // Nothing was published for the agent, so the revision that the person saw is still the last one.
    ok(await notebook.call(operation, input));
    expect(await notebook.holding('barley')).toEqual(['mill']);
    expect(await notebook.holding('oats')).toEqual([]);
  });
});

it('forgets a page of a Memory for its person only', async () => {
  const memory = notebooks.Memory;
  const base = await memory.publish({ attic: 'The attic holds letters.' });
  const [operation, input] = memory.hidingOf(base, 'attic');
  const { confirmationDigest } = (await memory.call(operation, input)).body.details;
  const { token } = await issueToken(core, team.administrator, memory.person, { scope: 'user' });

  const confirmed = { ...input, confirmationDigest };
  const reply = await memory.call(operation, confirmed, { authorization: `Bearer ${token}` });
  expect(reply.status, reply.raw).toBe(403);
  const agent = await connectAgent(core, token);
  const { refused, texts } = await agent.call(operation, confirmed);
  expect(refused, texts[0]).toBe(true);
  expect(await memory.holding('letters')).toEqual(['attic']);

  ok(await memory.call(operation, confirmed));
  expect(await memory.holding('letters')).toEqual([]);
});
