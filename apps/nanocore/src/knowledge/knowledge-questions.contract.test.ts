// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { expectPromptToolAgreement } from '../test-support/internal-agent-prompts.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/* What a person gets who asks the Knowledge Manager, by the promises of docs/core/knowledge.md. */

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
  await write('ferry', 'Ferry timetable', 'The ferry to the island leaves at nine.');
  await write('bread', 'Bread', 'Knead the dough for ten minutes.');
});
beforeEach(() => {
  provider.requests.length = 0;
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (operation: string, input: object, person: Person = team.owner) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, person.session);

async function write(id: string, title: string, text: string) {
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  const owner = { kind: 'workspace', workspaceId: team.workspaceId } as const;
  const content = page(title, text, owner);
  ok(
    await call('knowledge.notebook.create', {
      baseRevision,
      path: `${id}.md`,
      summary: `Add ${id}`,
      content,
    })
  );
}

// biome-ignore lint/suspicious/noExplicitAny: A result is read by its documented members.
const resultOf = (request: ModelRequest) => lastToolResult(request) as any;
const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
const handIn = (answer: string, citationIds: string[], uncertainty: string | null = null) =>
  use('knowledge_result', { answer, citationIds, uncertainty });

/** A model that searches, reads the first page that it finds, and answers with it. */
const reader = (answer: string, query: string) => (request: ModelRequest) => {
  const result = resultOf(request);
  if (result === undefined) return use('knowledge_retrieval', { query });
  if (result.selected)
    return use('knowledge_page_read', { pageId: result.selected[0]?.pageId ?? 'none' });
  return handIn(answer, [result.pageId]);
};

it('Knowledge Manager: answers from pages that the model read, in a Turn of its own', async () => {
  provider.answer = reader('It leaves at nine.', 'island ferry');
  const question = 'When does the island ferry leave?';
  const answer = ok(await call('knowledge.ask', { question }));
  const { pages, notebookRevision } = ok(await call('knowledge.notebook.list', {}));
  const { contentDigest } = pages.find(({ id }: { id: string }) => id === 'ferry');
  expect(answer).toMatchObject({
    answer: 'It leaves at nine.',
    uncertainty: null,
    citations: [{ revision: notebookRevision, contentDigest, sourceReferences: [] }],
  });
  expect(answer.citations[0].reference).toContain('/ferry');
  const { threadId, turnId } = answer;
  const turn = ok(await call('turn.read', { threadId, turnId }));
  expect(turn).toMatchObject({ status: 'completed', agentId: 'knowledge-manager' });
  expect(JSON.stringify(turn.items)).toContain(question);
  // Nothing is asked of the model after the answer.
  expect(provider.requests).toHaveLength(3);
  // The question of one person stays with that person.
  expect(await call('turn.read', { threadId, turnId }, team.member)).toMatchObject({ status: 404 });

  const projected = ok(await call('knowledge.answer', { query: question }));
  expect(projected).toMatchObject({
    operation: 'answer',
    caller: 'app-api',
    outcome: 'answered',
    answer: 'It leaves at nine.',
    citations: [
      {
        title: 'Ferry timetable',
        excerpt: 'The ferry to the island leaves at nine.',
        contentDigest,
      },
    ],
  });
});

it('Internal Role Tool Identity And Admission: the Knowledge question prompt names Tools as the wire offers them', async () => {
  provider.answer = reader('It leaves at nine.', 'island ferry');
  ok(await call('knowledge.ask', { question: 'When does the island ferry leave?' }));
  expectPromptToolAgreement(provider.requests[0]!, ['knowledge.result', 'knowledge.retrieval']);
});

it('Retrieval And Context: refuses a citation without evidence, and says once that an answer is missing', async () => {
  const refusals: Record<string, string> = {};
  const steps: Array<{
    readonly expectedRefusalFor?: string;
    readonly run: (result: unknown) => ReturnType<typeof use> | { readonly text: string };
  }> = [
    { run: () => ({ text: 'It leaves at noon.' }) },
    { run: () => handIn('It leaves at noon.', [], 'Nothing was found.') },
    {
      expectedRefusalFor: 'before-search',
      run: () => use('knowledge_retrieval', { query: 'dough' }),
    },
    {
      run: (found) =>
        handIn('At noon.', [(found as { selected: { pageId: string }[] }).selected[0]!.pageId]),
    },
    {
      expectedRefusalFor: 'unread-page',
      run: () => handIn('The notebook does not tell.', []),
    },
    {
      expectedRefusalFor: 'missing-uncertainty',
      run: () => handIn('The notebook does not tell.', [], 'No page speaks about it.'),
    },
  ];
  provider.answer = (request) => {
    const result = resultOf(request);
    const step = steps.shift()!;
    if (step.expectedRefusalFor) {
      expect(typeof result, `Expected refusal for ${step.expectedRefusalFor}`).toBe('string');
      refusals[step.expectedRefusalFor] = result as string;
    }
    return step.run(result);
  };
  const answer = ok(await call('knowledge.ask', { question: 'When does the moon ferry leave?' }));
  expect(answer).toMatchObject({
    answer: 'The notebook does not tell.',
    citations: [],
    uncertainty: 'No page speaks about it.',
  });
  expect(refusals['before-search']).toMatch(/knowledge_retrieval|search/i);
  expect(refusals['unread-page']).toMatch(/read/i);
  expect(refusals['missing-uncertainty']).toMatch(/uncertainty/i);

  provider.answer = () => ({ text: 'I will not use the Tool.' });
  provider.requests.length = 0;
  const failed = await call('knowledge.ask', { question: 'When does the ferry leave?' });
  expect(failed).toMatchObject({ status: 422, body: { code: 'knowledge_query_failed' } });
  expect(provider.requests).toHaveLength(2);
  const { threadId, turnId } = failed.body.details;
  expect(ok(await call('turn.read', { threadId, turnId }))).toMatchObject({ status: 'failed' });
});

it('Retrieval And Context: gives no answer from a page that changed while the model wrote it', async () => {
  await write('ferry-race', 'Harbor shuttle timetable', 'The harbor shuttle leaves at nine.');
  let pageId = '';
  provider.answer = (request) => {
    const result = resultOf(request);
    if (result?.content) {
      ({ pageId } = result);
      return { text: 'Let me think.', hold: true };
    }
    return pageId ? handIn('It leaves at nine.', [pageId]) : reader('', 'harbor shuttle')(request);
  };
  const asked = call('knowledge.ask', { question: 'When does the harbor shuttle leave?' });
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  const text = 'The harbor shuttle leaves at ten.';
  const owner = { kind: 'workspace', workspaceId: team.workspaceId } as const;
  ok(
    await call('knowledge.notebook.update', {
      baseRevision,
      summary: 'New time',
      changes: [{ path: 'ferry-race.md', content: page('Harbor shuttle timetable', text, owner) }],
    })
  );
  provider.settle('complete');
  expect(await asked).toMatchObject({ status: 422, body: { code: 'knowledge_query_failed' } });
});

it('Retrieval And Context: a read past the end of a page is no evidence, and a later real read is', async () => {
  let refusal: unknown;
  let pageId = '';
  const steps = [
    () => use('knowledge_retrieval', { query: 'dough' }),
    (found: { selected: { pageId: string }[] }) => {
      pageId = found.selected[0]!.pageId;
      return use('knowledge_page_read', { pageId, offset: 100_000 });
    },
    () => handIn('Twenty minutes.', [pageId]),
    (told: unknown) => {
      refusal = told;
      return use('knowledge_page_read', { pageId });
    },
    () => handIn('Ten minutes.', [pageId]),
  ];
  provider.answer = (request) => steps.shift()!(resultOf(request));
  const answer = ok(await call('knowledge.ask', { question: 'How long to knead the dough?' }));
  const { pages } = ok(await call('knowledge.notebook.list', {}));
  const { contentDigest } = pages.find(({ id }: { id: string }) => id === 'bread');
  expect(typeof refusal).toBe('string');
  expect(String(refusal)).toMatch(/read/i);
  expect(answer).toMatchObject({
    answer: 'Ten minutes.',
    citations: [{ contentDigest, sourceReferences: [] }],
  });
  expect(answer.citations[0].reference).toContain('/bread');
});

it('Retrieval And Context: gives no answer when a page changed whose title the model has seen', async () => {
  await write('sourdough', 'Sourdough', 'Rest the sourdough starter overnight.');
  let seenTitle: string | undefined;
  provider.answer = (request) => {
    if (seenTitle !== undefined)
      return handIn(`There is a page ${seenTitle}.`, [], 'It was not read.');
    const result = resultOf(request);
    if (result === undefined) return use('knowledge_retrieval', { query: 'sourdough' });
    const match = result.selected?.find((entry: { title?: string }) => entry.title === 'Sourdough');
    if (!match)
      throw new Error(`Expected Sourdough in retrieval result: ${JSON.stringify(result)}`);
    seenTitle = match.title;
    return { text: 'Let me think.', hold: true };
  };
  const asked = call('knowledge.ask', { question: 'Which page speaks about sourdough?' });
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  expect(seenTitle).toBe('Sourdough');
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  const owner = { kind: 'workspace', workspaceId: team.workspaceId } as const;
  const content = page('Levain', 'Rest the sourdough starter overnight.', owner);
  const changes = [{ path: 'sourdough.md', content }];
  ok(await call('knowledge.notebook.update', { baseRevision, summary: 'New title', changes }));
  provider.settle('complete');
  expect(await asked).toMatchObject({ status: 422, body: { code: 'knowledge_query_failed' } });
});

it('Knowledge Manager: accepts an answer that is handed in with the last call of the model', async () => {
  provider.answer = () =>
    provider.requests.length < 8
      ? use('knowledge_retrieval', { query: 'moon' })
      : handIn('The notebook does not tell.', [], 'No page speaks about it.');
  const answer = ok(await call('knowledge.ask', { question: 'Who owns the moon?' }));
  expect(answer).toMatchObject({ uncertainty: 'No page speaks about it.' });
  expect(provider.requests).toHaveLength(8);

  provider.requests.length = 0;
  provider.answer = () => use('knowledge_retrieval', { query: 'moon' });
  expect(await call('knowledge.ask', { question: 'Who owns the moon?' })).toMatchObject({
    status: 422,
  });
  expect(provider.requests).toHaveLength(8);
});

it('Knowledge Manager: tells a model that cannot be reached from a question without an answer', async () => {
  provider.answer = () => ({ status: 503, message: 'Overloaded.' });
  const failed = await call('knowledge.ask', { question: 'When does the ferry leave?' });
  expect(failed).toMatchObject({ status: 503, body: { code: 'knowledge_unavailable' } });
  const { threadId, turnId } = failed.body.details;
  expect(ok(await call('turn.read', { threadId, turnId }))).toMatchObject({ status: 'failed' });
});

/** The Turn of the question that was asked last. */
async function lastTurn() {
  const { items } = ok(await call('thread.list', {}));
  const [thread] = items
    .filter(({ entryPath }: { entryPath: string }) => entryPath === 'knowledge-manager')
    .sort((a: { createdAt: string }, b: { createdAt: string }) =>
      a.createdAt < b.createdAt ? 1 : -1
    );
  const { items: shown } = ok(await call('thread.items', { threadId: thread.id }));
  return ok(await call('turn.read', { threadId: thread.id, turnId: shown[0].turnId }));
}

it('Knowledge Manager: a question whose caller has gone is cancelled', async () => {
  provider.answer = () => ({ text: 'Thinking', hold: true });
  const caller = new AbortController();
  const headers = {
    'content-type': 'application/json',
    'x-openkit-request-id': randomUUID(),
  };
  const body = JSON.stringify({ workspaceId: team.workspaceId, question: 'When does it leave?' });
  const asked = core
    .send(
      '/api/app/operations/knowledge.ask',
      { headers, body, signal: caller.signal },
      team.owner.session
    )
    .catch(() => null);
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  caller.abort();
  await asked;
  await expect.poll(async () => (await lastTurn()).status, { timeout: 20_000 }).toBe('cancelled');
});

it('Knowledge Manager: a question that a crash cut off ends, and its model is not asked again', async () => {
  provider.answer = () => ({ text: 'Thinking', hold: true });
  const asked = call('knowledge.ask', { question: 'When does the ferry leave?' }).catch(() => null);
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  const inFlight = await lastTurn();
  expect(inFlight.status).toBe('running');
  await core.kill();
  await asked;
  core = await start();
  const afterCrash = ok(
    await call('turn.read', { threadId: inFlight.threadId, turnId: inFlight.id })
  );
  expect(afterCrash.status).toBe('interrupted');
  expect(provider.requests).toHaveLength(1);
});

it('Knowledge Manager: a question that takes too long fails with its own reason', async () => {
  await core.stop();
  core = await startCore({
    dataRoot: team.dataRoot,
    mode: 'server',
    identified: true,
    shorterWaits: { overMs: 240_000, by: 30 },
  });
  provider.answer = () => ({ text: 'Thinking', hold: true });
  const failed = await call('knowledge.ask', { question: 'When does the ferry leave?' });
  expect(failed).toMatchObject({ status: 422, body: { code: 'knowledge_query_failed' } });
  const { threadId, turnId } = failed.body.details;
  expect(ok(await call('turn.read', { threadId, turnId }))).toMatchObject({
    status: 'failed',
    error: { code: 'knowledge_manager_timeout' },
  });
  await core.stop();
  core = await start();
});

let sharedOnlyChecked = false;

it.each([30_720, 40_960, undefined])(
  'Knowledge Manager: answers when one model shares its window and the other states an output limit of %s, alone and in either order',
  async (output) => {
    const limits = {
      shared: { context: 32_768, output: 32_768 },
      separate: { context: 65_536, ...(output === undefined ? {} : { output }) },
    };
    const models = Object.keys(limits);
    await configureModelProvider(core, team.administrator.session, provider, {
      models: ['stand-in-model', ...models],
      defaultModel: models[0],
      modelMetadata: {
        'stand-in-model': { limit: { context: 200_000 }, tool_call: true },
        ...Object.fromEntries(
          Object.entries(limits).map(([model, limit]) => [model, { limit, tool_call: true }])
        ),
      },
    });
    const gatewayKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const orders = [
      ...(sharedOnlyChecked ? [] : [['shared']]),
      ['separate'],
      models,
      models.toReversed(),
    ];
    sharedOnlyChecked = true;
    provider.answer = reader('It leaves at nine.', 'island ferry');
    for (const order of orders) {
      const gateway = await readStandingConfig(core, team.administrator.session, gatewayKey);
      const targetId = gateway.document.defaultLogicalModelId ?? 'core';
      const logicalModels = gateway.document.logicalModels.map(
        (model: { id: string; contextManagement?: unknown; routes?: unknown }) =>
          model.id === targetId
            ? {
                ...model,
                contextManagement: [{ type: 'compaction', compactThreshold: 16_384 }],
                routes: order.map((providerModel) => ({
                  id: `${targetId}-${providerModel}`,
                  providerProfileId: 'provider_stand_in',
                  providerModel,
                })),
              }
            : model
      );
      await applyStandingConfig(
        core,
        team.administrator.session,
        gatewayKey,
        { ...gateway.document, logicalModels },
        gateway,
        'Route the Knowledge Manager model window for this case.'
      );
      const answer = ok(await call('knowledge.ask', { question: 'When does the ferry leave?' }));
      expect(answer.answer).toBe('It leaves at nine.');
    }
  }
);
