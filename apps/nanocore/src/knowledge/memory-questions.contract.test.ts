// openkit-test-platform: posix
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelReply,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { contentDigest, page } from '../test-support/workspace-content.js';

/*
 * What a person gets who asks for something in their own Memory, by the promises of
 * docs/core/knowledge.md and docs/core/policy.md. "Personal Memory" is the accepted archived contract
 * legacy:docs/specs/20260909-personal_memory_and_knowledge_learning.md.
 */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let conversation: string;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
  await remember('tea', 'Tea', 'My favourite tea is jasmine. 我最喜欢茉莉花茶。', 'confidential');
});
beforeEach(() => {
  provider.requests.length = 0;
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (operation: string, input: object, person: Person = team.owner, requestId?: string) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, person.session, requestId);

async function remember(
  pageId: string,
  title: string,
  body: string,
  sensitivity = 'normal',
  sources: string[] = []
) {
  const scope = { kind: 'user', userId: team.owner.userId } as const;
  const content = page(title, body, scope, sources).replace(
    '"normal"',
    JSON.stringify(sensitivity)
  );
  const { notebookRevision: baseRevision } = ok(
    await core.call('memory.list', {}, team.owner.session)
  );
  const input = { baseRevision, pageId, content, summary: `Remember ${pageId}` };
  ok(await core.call('memory.create', input, team.owner.session));
}

// biome-ignore lint/suspicious/noExplicitAny: A result is read by its documented members.
type Any = any;
const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
/** A model that searches, reads the first page that it finds, and answers with it. */
const reader = (query: string, answer: string) => (request: ModelRequest) => {
  const result = lastToolResult(request) as Any;
  if (result === undefined) return use('knowledge_retrieval', { query });
  if (result.selected?.length > 0)
    return use('knowledge_page_read', { pageId: result.selected[0].pageId });
  const cites = result.pageId ? [result.pageId] : [];
  const uncertainty = cites.length > 0 ? null : 'Nothing was found.';
  return use('knowledge_result', { answer, citationIds: cites, uncertainty });
};
const question = 'Which tea is my favourite?';

it('Personal Memory: answers only somebody who has a private conversation in the Workspace', async () => {
  provider.answer = reader('favourite tea', 'Jasmine.');
  for (const [operation, input] of [
    ['memory.ask', { question }],
    ['memory.search', { query: 'tea' }],
  ] as const)
    expect(await call(operation, input)).toMatchObject({
      status: 403,
      body: { code: 'memory_access_denied' },
    });
  expect(provider.requests).toHaveLength(0);
});

it('A-POL-55: answers from the Memory of the person, in a Turn that no other member can read', async () => {
  conversation = ok(await call('thread.create', { name: 'Mine' })).id;
  provider.answer = reader('favourite tea', 'Jasmine.');
  const answer = ok(await call('memory.ask', { question }));
  const { notebookRevision: revision } = ok(await core.call('memory.list', {}, team.owner.session));
  // Confidential in one's own Memory is still for one's own questions.
  expect(answer).toMatchObject({
    answer: 'Jasmine.',
    uncertainty: null,
    citations: [{ revision, sourceReferences: [] }],
  });
  expect(answer.citations[0].reference).toContain(`page/user/${team.owner.userId}/`);
  const { threadId, turnId } = answer;
  expect(threadId).not.toBe(conversation);
  expect(ok(await call('turn.read', { threadId, turnId }))).toMatchObject({
    status: 'completed',
    agentId: 'knowledge-manager',
  });
  expect((await call('turn.read', { threadId, turnId }, team.member)).status).toBe(404);

  // The same question of another person finds nothing of it.
  ok(await call('thread.create', { name: 'Theirs' }, team.member));
  const theirs = ok(await call('memory.ask', { question }, team.member));
  expect(theirs).toMatchObject({ citations: [], uncertainty: 'Nothing was found.' });
});

it('Retrieval And Context: finds a page of Memory by its words in either script', async () => {
  const saved = ok(await core.call('memory.read', { pageId: 'tea' }, team.owner.session)).page;
  for (const query of ['jasmine', '茉莉花茶']) {
    const { selected, sourceScope } = ok(await call('memory.search', { query }));
    expect(selected).toHaveLength(1);
    expect(selected[0].reference.objectId).toBe('tea');
    expect(selected[0].contentDigest).toBe(contentDigest(saved.content));
    expect(sourceScope).toContain(`page/user/${team.owner.userId}/`);
  }
});

it('Personal Memory: the Assistant asks it in the private conversation of the person', async () => {
  conversation ??= ok(await call('thread.create', { name: 'Mine' })).id;
  let memoryAskResult: Any;
  provider.answer = (request) => {
    if (JSON.stringify(request).includes('knowledge_result')) {
      const result = lastToolResult(request) as Any;
      if (result === undefined) return use('knowledge_retrieval', { query: 'favourite tea' });
      if (result.selected?.length > 0)
        return use('knowledge_page_read', { pageId: result.selected[0].pageId });
      const readTea = typeof result.content === 'string' && result.content.includes('jasmine');
      return use('knowledge_result', {
        answer: readTea ? 'Jasmine.' : 'Unknown.',
        citationIds: readTea && result.pageId ? [result.pageId] : [],
        uncertainty: readTea ? null : 'Nothing was found.',
      });
    }
    const result = lastToolResult(request) as Any;
    if (result === undefined) return use('memory_ask', { question });
    memoryAskResult = result;
    return { text: `You like ${result.answer}` };
  };
  const { turn } = ok(
    await call('conversation.submit', {
      threadId: conversation,
      targetRef: 'internal-role:assistant',
      input: 'What do I drink?',
    })
  );
  expect(memoryAskResult?.citations).toHaveLength(1);
  expect(memoryAskResult.citations[0].reference).toContain(`page/user/${team.owner.userId}/`);
  expect(turn.items.at(-1).text).toBe('You like Jasmine.');
});

/** Forgets one page directly through the two-step cascade confirmation contract. */
async function forget(pageId: string) {
  const { notebookRevision: baseRevision } = ok(
    await core.call('memory.list', {}, team.owner.session)
  );
  const preview = await core.call('memory.forget', { pageId, baseRevision }, team.owner.session);
  expect(preview.status).toBe(409);
  expect(preview.body.code).toBe('cascade_confirmation_required');
  const confirmationDigest = preview.body.details.confirmationDigest as string;
  ok(
    await core.call(
      'memory.forget',
      { pageId, baseRevision, confirmationDigest },
      team.owner.session
    )
  );
}

it('A-POL-59: what the person forgot reaches no model', async () => {
  await remember('secret', 'Secret garden', 'The secret garden is behind the wall.');
  await forget('secret');
  provider.answer = reader('secret garden', 'I do not know.');
  const answer = ok(await call('memory.ask', { question: 'Where is the secret garden?' }));
  expect(answer).toMatchObject({ citations: [], uncertainty: 'Nothing was found.' });
  expect(JSON.stringify(provider.requests)).not.toContain('behind the wall');
});

it.each([
  { before: 'a page is read', pageId: 'harbour', tool: 'knowledge_page_read' },
  { before: 'a Source is read', pageId: 'lighthouse', tool: 'knowledge_source_read' },
])(
  'A-POL-59: what the person forgets before $before reaches no later model call',
  async (given) => {
    const { pageId, tool } = given;
    const original = `The original of ${pageId} has the number 7431.`;
    const input = { kind: 'document', title: pageId, content: original };
    const { source } = ok(await core.call('memory.source.register', input, team.owner.session));
    const body = `The ${pageId} stands at the pier.`;
    await remember(pageId, pageId, body, 'normal', [`source:${source.id}@${source.contentDigest}`]);
    let forgotten = 0;
    provider.answer = async (request) => {
      const result = lastToolResult(request) as Any;
      let reply: ModelReply = use('knowledge_result', {
        answer: 'It is there.',
        citationIds: [],
        uncertainty: 'Nothing was found.',
      });
      if (result === undefined) reply = use('knowledge_retrieval', { query: pageId });
      else if (result.selected?.length > 0)
        reply = use('knowledge_page_read', { pageId: result.selected[0].pageId });
      else if (result.pageId && !result.reference)
        reply = use('knowledge_source_read', { pageId: result.pageId, sourceId: source.id });
      if ('toolCalls' in reply && reply.toolCalls[0]?.name === tool) {
        await forget(pageId);
        forgotten = provider.requests.length;
      }
      return reply;
    };
    const asked = await call('memory.ask', { question: `Where is the ${pageId}?` });
    expect(asked).toMatchObject({ status: 422, body: { code: 'knowledge_query_failed' } });
    expect(forgotten).toBeGreaterThan(0);
    const later = JSON.stringify(provider.requests.slice(forgotten));
    expect(later).not.toContain(body);
    expect(later).not.toContain(original);
  }
);
