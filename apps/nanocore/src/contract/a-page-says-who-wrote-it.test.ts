// openkit-test-platform: posix
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Caller,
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
import { issueToken } from '../test-support/outside-agent.js';
import { openThreeNotebooks, THREE_NOTEBOOKS } from '../test-support/three-notebooks.js';
import { page } from '../test-support/workspace-content.js';

/*
 * A page names in `generated` who wrote its text and when, and a reader trusts a page more when a
 * person wrote or confirmed it. So Core sets this from the actor of the edit, and what the sent text
 * says there does not count. An agent confirms nothing in the name of a person. (A-KNW-6)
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
  const mine = { workspaceId: team.workspaceId, name: 'Mine' };
  ok(await core.call('thread.create', mine, team.owner.session));
});
beforeEach(async () => {
  core = await runningCore(core);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** What a page says about its text. */
const factsOf = (content: string) => parse(content.split('---\n')[1] as string);

it.each(THREE_NOTEBOOKS)(
  '%s names the Knowledge Manager for a text that it wrote, also when the text names a person',
  async (name) => {
    const notebook = notebooks[name];
    const started = Date.now();
    const { proposalId } = await notebook.propose({ lock: 'The lock opens at six.' });
    const { generated } = factsOf(await notebook.textIn(proposalId, 'lock'));
    expect(generated.by).toBe('agent:knowledge-manager');
    expect(Date.parse(generated.at)).toBeGreaterThanOrEqual(started);
  }
);

describe.each(['Workspace Knowledge', 'Memory'] as const)('an edit of %s', (name) => {
  const isMemory = name === 'Memory';
  const operations = isMemory ? 'memory' : 'knowledge.notebook';
  const target = () => (isMemory ? {} : { workspaceId: team.workspaceId });

  async function write(
    kind: 'create' | 'update',
    pageId: string,
    content: string,
    caller: Caller = team.owner.session
  ) {
    const baseRevision = await notebooks[name].revision();
    const text = { content, ...(isMemory ? { pageId } : { path: `${pageId}.md` }) };
    const input = kind === 'update' && !isMemory ? { changes: [text] } : text;
    const command = { ...target(), baseRevision, summary: 'Write.', ...input };
    return await core.call(`${operations}.${kind}`, command, caller);
  }
  async function stored(pageId = 'weir'): Promise<string> {
    if (isMemory)
      return ok(await core.call('memory.read', { pageId }, team.owner.session)).page.content;
    const { pages } = ok(await core.call(`${operations}.list`, target(), team.owner.session));
    return pages.find(({ id }: { id: string }) => id === pageId).content;
  }

  it('names its actor, and an agent confirms nothing for a person', async () => {
    const { administrator, owner, workspaceId } = team;
    const of = isMemory
      ? ({ kind: 'user', userId: owner.userId } as const)
      : ({ kind: 'workspace', workspaceId } as const);
    const person = `human:${owner.userId}`;
    const started = Date.now();
    ok(await write('create', 'weir', page('Weir', 'The weir is open.', of)));
    const first = factsOf(await stored());
    expect(first.generated.by).toBe(person);
    expect(Date.parse(first.generated.at)).toBeGreaterThanOrEqual(started);
    const written = await notebooks[name].revision();

    // The person confirms the text. That is an event beside the text, and it is theirs to add.
    const verified = `verified: [{ by: "${person}", at: "${new Date().toISOString()}" }]\n`;
    const confirming = (content: string) => content.replace('\nstatus:', `\n${verified}status:`);
    ok(await write('update', 'weir', confirming(await stored())));
    const confirmed = factsOf(await stored()).verified;
    expect(confirmed).toMatchObject([{ by: person }]);

    // An agent that holds a Token of the person writes under the name of that Token.
    const { token, tokenId } = await issueToken(core, administrator, owner, { scope: 'user' });
    const agent = { authorization: `Bearer ${token}` };
    const mill = page('Mill', 'The mill stands still.', of);
    const refused = await write('create', 'mill', confirming(mill), agent);
    expect(refused.status, refused.raw).toBe(400);
    expect(refused.raw).toContain('verified');
    ok(await write('create', 'mill', mill, agent));
    expect(factsOf(await stored('mill')).generated.by).toBe(`process:${tokenId}`);

    // It changes no page of a Memory. In shared Knowledge it does, and what the person confirmed
    // stays as history.
    const changed = (await stored()).replace('is open', 'is closed');
    const change = await write('update', 'weir', changed, agent);
    if (isMemory) expect(change.status, change.raw).toBe(403);
    else {
      ok(change);
      const second = factsOf(await stored());
      expect(second.generated.by).toBe(`process:${tokenId}`);
      expect(second.verified).toEqual(confirmed);
      expect(Date.parse(second.generated.at)).toBeGreaterThan(Date.parse(confirmed[0].at));
    }

    // An earlier text comes back as its writer wrote it.
    const { restoreOf, revision, call } = notebooks[name];
    ok(await call(...restoreOf(await revision(), written, 'weir')));
    expect(factsOf(await stored()).generated).toEqual(first.generated);
  });
});
