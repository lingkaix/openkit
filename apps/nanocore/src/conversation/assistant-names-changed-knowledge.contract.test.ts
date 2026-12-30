// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { conversationAnswerId, conversationMessageId } from '../history/core-run-turns.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import { recordGivenPages } from '../knowledge/knowledge-given.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/*
 * A-POL-59, A-POL-123: an answer of the Assistant rests on every page that the Knowledge Manager was
 * given for it, whether the answer names the page or not. What was published stays in the
 * conversation. When one of these pages is changed or withdrawn, every later run is told which page.
 *
 * A-POL-121, A-POL-122: a run that is still going on does not publish an answer on a page that
 * somebody else changed or withdrew meanwhile.
 */

const MARKER = 'violet-lantern-51';
const QUESTION = 'Where is the violet lantern?';

// biome-ignore lint/suspicious/noExplicitAny: Records are read by their documented members.
type Any = any;

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
/** A person has one private conversation in each Workspace, so each case has a Workspace. */
let workspaceId: string;
let threadId: string;

const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
  await remember('tea', 'It is green.', 'Tea');
  expect(existsSync(join(team.dataRoot, 'users', team.owner.userId, 'config', 'user.jsonc'))).toBe(
    false
  );
  const preferencesKey = {
    scopeKind: 'user' as const,
    ownerId: team.owner.userId,
    kind: 'user.preferences' as const,
    instanceId: 'default',
  };
  const currentPreferences = await readStandingConfig(
    core,
    team.administrator.session,
    preferencesKey
  );
  await applyStandingConfig(
    core,
    team.owner.session,
    preferencesKey,
    {
      ...(currentPreferences.document ?? { schemaVersion: 1, workspaces: [] }),
      knowledgeMaintenance: { enabled: true, reviewRequiredPageIds: [] },
    },
    currentPreferences,
    'Enable personal Memory maintenance authority.'
  );
  await core.stop();
  core = await start();
});

beforeEach(async () => {
  const { session } = team.owner;
  workspaceId = ok(await core.call('workspace.create', { name: randomUUID() }, session)).id;
  threadId = ok(await call('thread.create', { name: 'Talk', visibility: 'private' })).id;
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (operation: string, input: object, requestId?: string) =>
  core.call(operation, { workspaceId, ...input }, team.owner.session, requestId);

async function change(operation: string, input: object) {
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  const command = { baseRevision, summary: 'Change the notebook.', ...input };
  return ok(await call(`knowledge.notebook.${operation}`, command));
}
const digestOf = async (id: string): Promise<string> => {
  const { pages } = ok(await call('knowledge.notebook.list', {}));
  return pages.find((entry: Any) => entry.id === id).contentDigest;
};
const written = (title: string, body: string, sources: readonly string[] = []) =>
  page(title, body, { kind: 'workspace', workspaceId }, sources);
const addPage = (id: string, body: string, sources?: readonly string[]) =>
  change('create', { path: `${id}.md`, content: written('Violet lantern', body, sources) });
const deletePage = async (id: string) =>
  change('delete', {
    path: `${id}.md`,
    expectedContentDigest: await digestOf(id),
    confirmRemoval: true,
  });
const maskPage = async (pageId: string) => {
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  const ask = await core.call(
    'knowledge.notebook.mask',
    { workspaceId, pageId, baseRevision, reason: 'Sensitive partner detail.' },
    team.administrator.session
  );
  expect(ask.status, ask.raw).toBe(409);
  const confirmationDigest = ask.body.details.confirmationDigest as string;
  ok(
    await core.call(
      'knowledge.notebook.mask',
      {
        workspaceId,
        pageId,
        baseRevision,
        reason: 'Sensitive partner detail.',
        confirmationDigest,
      },
      team.administrator.session
    )
  );
};
const editPage = (id: string, body: string) =>
  change('update', { changes: [{ path: `${id}.md`, content: written('Violet lantern', body) }] });
const writeOverview = (...lines: string[]) =>
  change('update', {
    changes: [
      {
        path: 'index.md',
        content: `---\nokf_version: "0.3"\n---\n# Overview\n\n${lines.join('\n')}\n`,
      },
    ],
  });

const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
const isManager = (request: ModelRequest) => toolNames(request).includes('knowledge_result');

/** What the Knowledge Manager has to do, as Core gave it to its model. */
const taskOf = (request: ModelRequest): Any =>
  JSON.parse(
    request.body.messages
      .flatMap(({ content }: Any) => (typeof content === 'string' ? [content] : (content ?? [])))
      .map((part: Any) => (typeof part === 'string' ? part : (part.text ?? '')))
      .find((text: string) => /^\{"(question|task)"/.test(text))
  );

/** A Knowledge Manager that searches first when it has words for that, and cites what it is told. */
function manager(request: ModelRequest, { answer = MARKER, cites, limit, query }: Managed) {
  const result = lastToolResult(request) as Any;
  const overview = taskOf(request).overviews[0]?.pageId;
  if (query && result === undefined) return use('knowledge_retrieval', { query, limit });
  if (result?.selected)
    return use('knowledge_page_read', { pageId: result.selected[0]?.pageId ?? overview });
  return use('knowledge_result', {
    answer,
    citationIds: cites === 'overview' ? [overview] : [result.pageId],
    uncertainty: null,
  });
}
interface Managed {
  readonly answer?: string;
  readonly cites: 'overview' | 'found';
  readonly query?: string;
  readonly limit?: number;
}

/**
 * Says something to the Assistant, whose model makes these calls in turn and then answers.
 *
 * @returns What its model got: every request of this message, and the results of its calls.
 */
async function say(
  input: string,
  reply: string,
  {
    calls = [],
    managed,
  }: { calls?: readonly (readonly [string, object])[]; managed?: Managed } = {}
) {
  const seen: string[] = [];
  const results: Any[] = [];
  provider.answer = (request) => {
    if (isManager(request)) return manager(request, managed as Managed);
    seen.push(request.raw);
    const result = lastToolResult(request);
    if (result !== undefined) results.push(result);
    const next = calls[results.length];
    return next ? use(...next) : { text: reply };
  };
  const response = await call('conversation.submit', {
    threadId,
    targetRef: 'internal-role:assistant',
    input,
  });
  return { response, results, seen: seen.join('\n') };
}
/** What the model was told about the Knowledge behind its earlier answers, or null. */
const toldOf = (seen: string): Any => {
  const [, told] = /<earlier_knowledge>(.*?)<\/earlier_knowledge>/.exec(seen) ?? [];
  return told ? JSON.parse(JSON.parse(`"${told}"`)) : null;
};
const items = async (): Promise<Any[]> => ok(await call('thread.items', { threadId })).items;
const publishedWith = async (words: string) =>
  (await items()).filter(({ text }) => text?.includes(words));

/** Where the record of what a Turn was given lies. */
const recordsOf = ({ threadId, turnId }: { threadId: string; turnId: string }) =>
  join(
    ...[team.dataRoot, 'workspaces', workspaceId, 'threads', threadId],
    ...['turns', turnId, 'retrieval-traces']
  );

/** Writes a page of the Memory of the person. */
async function remember(pageId: string, body: string, title = 'Violet lantern') {
  const { session, userId } = team.owner;
  const { notebookRevision: baseRevision } = ok(await core.call('memory.list', {}, session));
  const content = page(title, body, { kind: 'user', userId });
  const input = { baseRevision, pageId, content, summary: 'Remember.' };
  ok(await core.call('memory.create', input, session));
}

/** Corrects a page of the Memory of the person. */
async function correctMemory(pageId: string, body: string) {
  const { session, userId } = team.owner;
  const { notebookRevision: baseRevision } = ok(await core.call('memory.list', {}, session));
  const content = page('Violet lantern', body, { kind: 'user', userId });
  const input = { baseRevision, pageId, content, summary: 'Correct it.' };
  ok(await core.call('memory.update', input, session));
}

const ANSWER = `The place is ${MARKER}.`;
const LANTERN = `The violet lantern is ${MARKER}.`;
const FOUND = { cites: 'found', query: 'violet lantern' } as const;

/** Has the Assistant answer a question from Knowledge. */
async function answerFrom(managed: Managed, tool = 'knowledge_ask') {
  const calls = [[tool, { question: QUESTION }]] as const;
  const { response, results } = await say(QUESTION, ANSWER, { calls, managed });
  ok(response);
  expect(results[0]).toMatchObject({ citations: [expect.anything()] });
}

describe('A-POL-59, A-POL-123: an answer stays, and the model is told what changed behind it', () => {
  type Change = () => Promise<{ change: () => Promise<unknown>; pages: readonly object[] }>;
  const lantern = { notebook: 'workspace', pageId: 'lantern' };
  const cases: Record<string, Change> = {
    'the page that it found was deleted': async () => {
      await addPage('lantern', LANTERN);
      await answerFrom(FOUND);
      return {
        change: () => deletePage('lantern'),
        pages: [{ ...lantern, state: 'withdrawn' }],
      };
    },
    'an administrator masked the Workspace page': async () => {
      await addPage('lantern', LANTERN);
      await answerFrom(FOUND);
      return {
        change: () => maskPage('lantern'),
        pages: [{ ...lantern, state: 'withdrawn' }],
        overviewWithdrawn: true,
      };
    },
    'the conversation that the page rests on was closed': async () => {
      const { owner } = team;
      const { id: source } = ok(
        await call('thread.create', { name: 'Search', visibility: 'workspace' })
      );
      const { turnId } = ok(
        await call('thread.message-append', { threadId: source, text: LANTERN })
      );
      await addPage('lantern', LANTERN, [`turn:${turnId}`]);
      await answerFrom(FOUND);
      return {
        change: () => restrictThread(core, workspaceId, owner, { target: source, readers: [] }),
        pages: [{ ...lantern, state: 'withdrawn' }],
        overviewWithdrawn: true,
      };
    },
    'the person forgot the page of their Memory': async () => {
      const { session } = team.owner;
      const memory = async () => ok(await core.call('memory.list', {}, session));
      const pageId = `lantern-${randomUUID()}`;
      await remember(pageId, LANTERN);
      await answerFrom(FOUND, 'memory_ask');
      const change = async () => {
        const { notebookRevision: baseRevision } = await memory();
        const preview = await core.call('memory.forget', { pageId, baseRevision }, session);
        expect(preview.status).toBe(409);
        expect(preview.body.code).toBe('cascade_confirmation_required');
        const confirmationDigest = preview.body.details.confirmationDigest as string;
        ok(await core.call('memory.forget', { pageId, baseRevision, confirmationDigest }, session));
      };
      // The overview stays readable and drops only links to the forgotten page; the forgotten page itself is withdrawn.
      const gone = { notebook: 'user', state: 'withdrawn' };
      return {
        change,
        pages: [{ ...gone, pageId }],
        overviewWithdrawn: true,
      };
    },
    'the page has another text': async () => {
      await addPage('lantern', LANTERN);
      await answerFrom(FOUND);
      return {
        change: () => editPage('lantern', 'Nobody knows the place.'),
        pages: [{ ...lantern, state: 'changed' }],
      };
    },
    'a line of the overview was replaced': async () => {
      await writeOverview(LANTERN);
      await answerFrom({ cites: 'overview' });
      return {
        change: () => writeOverview('The violet lantern is lost.'),
        pages: [{ notebook: 'workspace', pageId: 'index', state: 'changed' }],
      };
    },
    'the person corrected their Memory': async () => {
      const pageId = `lantern-${randomUUID()}`;
      await remember(pageId, LANTERN);
      await answerFrom(FOUND, 'memory_ask');
      return {
        change: () => correctMemory(pageId, 'Nobody knows.'),
        pages: [{ notebook: 'user', pageId, state: 'changed' }],
      };
    },
  };

  it.each(Object.entries(cases))('%s', async (_name, arrange) => {
    const { change, pages, overviewWithdrawn } = (await arrange()) as {
      change: () => Promise<unknown>;
      pages: { notebook: string; pageId: string; state: string }[];
      overviewWithdrawn?: boolean;
    };
    const before = await say('Say it again.', 'As I said.');
    expect(toldOf(before.seen)).toBeNull();
    await change();
    const [first] = await items();
    const range = { threadId, firstItemId: first.id, lastItemId: (await items()).at(-1).id };
    const next = await say('What did you find?', 'I look again.', {
      calls: [
        ['thread_history_read', { query: 'place', limit: 20 }],
        ['thread_history_read', { range, limit: 20 }],
      ],
    });
    expect(ok(next.response).turn.status).toBe('completed');
    expect(next.seen).toContain(ANSWER);
    // An intervening Turn also saw the page in its per-Turn navigation overview, so masking,
    // forgetting, or closing marks both answers withdrawn, while edits and ordinary deletion mark
    // only the answer that read the page directly.
    const expectedNextAnswers = overviewWithdrawn
      ? [
          { answerBeginsWith: 'As I said.', pages },
          { answerBeginsWith: ANSWER, pages },
        ]
      : [{ answerBeginsWith: ANSWER, pages }];
    expect(toldOf(next.seen)).toMatchObject({
      answers: expectedNextAnswers,
      isComplete: true,
    });
    const answer = { text: ANSWER, knowledge: { pages } };
    expect(next.results).toMatchObject([
      { items: expect.arrayContaining([expect.objectContaining(answer)]) },
      { items: expect.arrayContaining([expect.objectContaining(answer)]) },
    ]);
    // Each later run is told, also about the answer of the run that read the first one again. What was
    // published stays where it is.
    const later = await say('Go on.', 'Done.');
    expect(toldOf(later.seen).answers).toMatchObject([
      { answerBeginsWith: 'I look again.', pages },
      ...expectedNextAnswers,
    ]);
    expect(await publishedWith(MARKER)).toHaveLength(1);
  });
});

it('tells the model that there are more changed pages than it names', async () => {
  const ids = Array.from({ length: 10 }, (_, index) => `lantern-${index}`);
  for (const id of ids) await addPage(id, LANTERN);
  await writeOverview(LANTERN);
  await answerFrom({ ...FOUND, limit: 10 });
  const content = written('Violet lantern', 'Nobody knows the place.');
  await change('update', { changes: ids.map((id) => ({ path: `${id}.md`, content })) });
  await writeOverview('The shelves are empty.');
  const { seen } = await say('What did you find?', 'I look again.');
  const { answers, isComplete } = toldOf(seen);
  expect(answers).toMatchObject([{ hasMorePages: true }]);
  expect(answers[0].pages).toHaveLength(10);
  expect(isComplete).toBe(false);
});

describe('A-POL-121, A-POL-122: a page that changes while a run uses it', () => {
  /**
   * Has the Assistant ask for the page, changes something, and lets the model answer.
   *
   * @param replies What the model says after the change, in turn.
   */
  async function answerWhile(
    change: () => Promise<unknown>,
    replies: readonly (ReturnType<typeof use> | { text: string })[],
    managed: Managed = FOUND
  ) {
    const seen: string[] = [];
    let step = 0;
    provider.answer = async (request) => {
      if (isManager(request)) return manager(request, managed);
      step += 1;
      if (step === 1) return use('knowledge_ask', { question: QUESTION });
      if (step === 2) await change();
      seen.push(request.raw);
      return replies[step - 2] as Any;
    };
    const target = { threadId, targetRef: 'internal-role:assistant' };
    const response = await call('conversation.submit', { ...target, input: QUESTION });
    return { response, seen };
  }
  const REFUSED = {
    status: 200,
    body: {
      outcome: 'refused',
      turn: { status: 'failed', error: { code: 'knowledge_changed' } },
      item: { type: 'status', level: 'warning' },
    },
  };

  it('has the model read again and answer in the same Turn', async () => {
    await addPage('lantern', LANTERN);
    const { response, seen } = await answerWhile(
      () => editPage('lantern', 'The violet lantern was moved.'),
      [{ text: ANSWER }, use('knowledge_ask', { question: QUESTION }), { text: 'It was moved.' }]
    );
    ok(response);
    expect(seen).toHaveLength(3);
    expect(seen[1]).toMatch(/changed after you got them: .{0,4}lantern/);
    expect(await publishedWith(MARKER)).toEqual([]);
    expect(await publishedWith('It was moved.')).toHaveLength(1);
    // The Turn was given both texts, so a later run is told about neither more nor less.
    expect(toldOf((await say('And now?', 'As I said.')).seen).answers).toHaveLength(1);
  });

  it('takes the answer of a model that had the new text already, once it is told', async () => {
    await addPage('lantern', LANTERN);
    const { response, seen } = await answerWhile(
      () => editPage('lantern', 'The violet lantern was moved.'),
      [use('knowledge_ask', { question: QUESTION }), { text: 'Moved.' }, { text: 'It was moved.' }]
    );
    ok(response);
    expect(seen).toHaveLength(3);
    expect(await publishedWith('It was moved.')).toHaveLength(1);
  });

  it('refuses the answer of a model that had the new text, and no room to be told', async () => {
    await addPage('lantern', LANTERN);
    const reads = Array.from({ length: 13 }, () => use('thread_history_read', { query: 'rope' }));
    const { response, seen } = await answerWhile(
      () => editPage('lantern', 'The violet lantern was moved.'),
      [use('knowledge_ask', { question: QUESTION }), ...reads, { text: ANSWER }]
    );
    expect(response).toMatchObject(REFUSED);
    expect(seen).toHaveLength(15);
    expect(await publishedWith(MARKER)).toEqual([]);
  });

  it('refuses the answer when the model does not read again, and names the page', async () => {
    await addPage('lantern', LANTERN);
    const { response, seen } = await answerWhile(
      () => editPage('lantern', 'It was moved.'),
      [{ text: ANSWER }, { text: ANSWER }]
    );
    expect(response).toMatchObject(REFUSED);
    expect(response.body.explanation).toContain('"lantern"');
    expect(response.body.turn.error.message).toContain('"lantern"');
    expect(seen).toHaveLength(2);
    expect(await publishedWith(MARKER)).toEqual([]);
  });

  it('refuses the answer when the second question got no answer', async () => {
    await addPage('lantern', LANTERN);
    let asked = 0;
    const { response, seen } = await answerWhile(async () => {
      await editPage('lantern', 'The violet lantern was moved.');
      const answerOf = provider.answer;
      provider.answer = (request) => {
        if (!isManager(request)) return answerOf(request);
        // The Knowledge Manager reads the new page, and hands in nothing.
        asked += 1;
        return lastToolResult(request) === undefined
          ? use('knowledge_retrieval', { query: 'violet lantern' })
          : { text: 'I do not know.' };
      };
    }, [{ text: ANSWER }, use('knowledge_ask', { question: QUESTION }), { text: ANSWER }]);
    expect(asked).toBeGreaterThan(1);
    expect(seen).toHaveLength(3);
    expect(response).toMatchObject(REFUSED);
    expect(await publishedWith(MARKER)).toEqual([]);
  });

  it('counts two instructions of the overview that changed places', async () => {
    await writeOverview('To the violet lantern go north.', 'Turn right.');
    const { response, seen } = await answerWhile(
      () => writeOverview('Turn right.', 'To the violet lantern go north.'),
      [{ text: ANSWER }, { text: ANSWER }],
      { cites: 'overview' }
    );
    expect(response).toMatchObject(REFUSED);
    expect(seen).toHaveLength(2);
  });

  it('refuses the answer at once when the page is gone, and answers the next message', async () => {
    await addPage('lantern', LANTERN);
    const { response, seen } = await answerWhile(() => deletePage('lantern'), [{ text: ANSWER }]);
    expect(response).toMatchObject(REFUSED);
    expect(seen).toHaveLength(1);
    expect(await publishedWith(MARKER)).toEqual([]);
    ok((await say('And now?', 'I have to look again.')).response);
  });

  it('refuses the answer at once when an administrator masks the page while the Turn still writes', async () => {
    await addPage('lantern', LANTERN);
    const { response, seen } = await answerWhile(() => maskPage('lantern'), [{ text: ANSWER }]);
    expect(response).toMatchObject(REFUSED);
    expect(seen).toHaveLength(1);
    expect(await publishedWith(MARKER)).toEqual([]);
    ok((await say('And now?', 'I have to look again.')).response);
  });

  it('is no reason when the page stands only behind an earlier answer', async () => {
    await addPage('lantern', LANTERN);
    await answerFrom(FOUND);
    let step = 0;
    provider.answer = async () => {
      step += 1;
      if (step === 1) return use('thread_history_read', { query: 'place' });
      await deletePage('lantern');
      return { text: 'I read that.' };
    };
    const target = { threadId, targetRef: 'internal-role:assistant' };
    ok(await call('conversation.submit', { ...target, input: 'What did you say?' }));
  });

  describe('by the run itself', () => {
    /** Asks for the page of the Memory, has it corrected, and then answers. */
    async function correct(pageId: string, meanwhile: () => Promise<unknown>) {
      const steps = [
        use('memory_ask', { question: QUESTION }),
        use('memory_tell', { content: 'The violet lantern hangs in the hall.' }),
      ];
      const isMaintainer = (request: ModelRequest) =>
        toolNames(request).includes('knowledge_notebook_edit');
      let done = 0;
      let edits = 0;
      provider.answer = async (request) => {
        if (isManager(request)) return manager(request, FOUND);
        if (isMaintainer(request)) {
          edits += 1;
          const path = `${pageId}.md`;
          const listed = taskOf(request).pages.find((entry: Any) => entry.path === path);
          const replace = [{ find: MARKER, with: 'in the hall' }];
          return [
            use('knowledge_page_read', { pageId: listed.pageId }),
            use('knowledge_notebook_edit', { changes: [{ path, replace }] }),
            use('knowledge_notebook_update', { summary: 'The lantern moved.' }),
          ][edits - 1] as Any;
        }
        const step = steps[done];
        done += 1;
        if (step) return step;
        if (done === 3) {
          expect(lastToolResult(request)).toMatchObject({ outcome: 'published' });
          await meanwhile();
        }
        return { text: `It is not ${MARKER} any more.` };
      };
      return call('conversation.submit', {
        ...{ threadId, targetRef: 'internal-role:assistant', input: 'It hangs in the hall now.' },
      });
    }

    it('is no reason to refuse its answer, and one when somebody changes it once more', async () => {
      const pageId = `lantern-${randomUUID()}`;
      await remember(pageId, LANTERN);
      ok(await correct(pageId, async () => {}));
      expect(await publishedWith('any more')).toHaveLength(1);
      await correctMemory(pageId, LANTERN);
      const refused = await correct(pageId, () => correctMemory(pageId, 'Nobody knows.'));
      expect(refused).toMatchObject(REFUSED);
      expect(await publishedWith('any more')).toHaveLength(1);
    });
  });
});

describe('A-POL-59: the record of what a Turn was given', () => {
  const lose: Record<string, (records: string) => void> = {
    'is lost': (records) => renameSync(records, `${records}-lost`),
    'says something else': (records) => {
      const [name] = readdirSync(records);
      const path = join(records, name as string);
      const text = readFileSync(path, 'utf8');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(text), selected: [] }));
    },
  };
  const unchecked = {
    answers: [{ answerBeginsWith: ANSWER, sourcesCannotBeChecked: true }],
    isComplete: true,
  };

  it.each(Object.entries(lose))('goes on and says so when it %s', async (_name, damage) => {
    await writeOverview(LANTERN);
    await answerFrom({ cites: 'overview' });
    damage(recordsOf((await items()).at(-1)));
    const next = await say('Repeat it.', 'As I said.', {
      calls: [['thread_history_read', { query: 'place' }]],
    });
    ok(next.response);
    expect(toldOf(next.seen)).toMatchObject(unchecked);
    expect(next.results).toMatchObject([
      { items: [{ text: ANSWER, knowledge: { sourcesCannotBeChecked: true } }] },
    ]);
  });

  it('holds in a restored Workspace, and is no part of an export', async () => {
    await writeOverview(LANTERN);
    await answerFrom({ cites: 'overview' });
    const administer = (operation: string, input: object = {}) =>
      core.call(operation, { workspaceId, ...input }, team.administrator.session);
    const { exportId } = ok(await administer('workspace.export'));
    const place = join(team.dataRoot, 'server', 'exports', 'workspaces', workspaceId, exportId);
    const exported = readdirSync(place, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
      .join('\n');
    expect(exported).toContain((await items())[0].turnId);
    expect(exported).toContain(ANSWER);
    expect(exported).not.toMatch(/knowledgeTraces|turn-knowledge/);

    const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
    ok(await administer('workspace.backup-capture', { backupId, purpose: 'backup' }));
    const archived = async () => (await call('workspace.archive', {})).body?.state;
    await expect.poll(archived, { timeout: 30_000 }).toBe('archived');
    ok(
      await administer(
        'workspace.backup-restore',
        await reviewedRestore(core, workspaceId, backupId, team.administrator.session)
      )
    );
    const next = await say('Repeat it.', 'As I said.');
    ok(next.response);
    expect(toldOf(next.seen)).toBeNull();
    const records = recordsOf((await items())[0]);
    renameSync(records, `${records}-lost`);
    expect(toldOf((await say('Repeat it.', 'As I said.')).seen)).toMatchObject(unchecked);
  });
});

describe('A-POL-123: a run is told nothing while the Knowledge behind the answers holds', () => {
  const holds = async () => {
    const next = await say('Repeat it.', 'As I said.');
    ok(next.response);
    expect(next.seen).toContain(ANSWER);
    expect(toldOf(next.seen)).toBeNull();
  };

  it('when the overview got another line', async () => {
    await writeOverview(LANTERN);
    await answerFrom({ cites: 'overview' });
    await writeOverview('The amber bell is new.', LANTERN);
    await holds();
  });

  it('whatever the answer of the Knowledge Manager looks like', async () => {
    await writeOverview(LANTERN);
    await answerFrom({ cites: 'overview', answer: `${MARKER}\n\nSources: see the handbook` });
    await holds();
  });

  it('when the record of other work cannot be read', async () => {
    await writeOverview(LANTERN);
    await answerFrom({ cites: 'overview' });
    provider.answer = (request) => manager(request, { cites: 'overview' });
    const other = ok(await call('knowledge.ask', { question: QUESTION }));
    const records = recordsOf(other);
    for (const name of readdirSync(records)) writeFileSync(join(records, name), 'damaged');
    await holds();
  });

  it('when it used no Knowledge at all', async () => {
    ok((await say('Hello.', ANSWER)).response);
    await writeOverview('The violet lantern is lost.');
    await holds();
  });
});

it('tells the model when a Server Knowledge page behind an earlier Turn changed or was masked', async () => {
  const admin = team.administrator;
  const adminWorkspaceId = ok(
    await core.call('workspace.create', { name: `srv-${randomUUID()}` }, admin.session)
  ).id;
  const adminThreadId = ok(
    await core.call(
      'thread.create',
      { workspaceId: adminWorkspaceId, name: 'Admin talk', visibility: 'private' },
      admin.session
    )
  ).id;
  const publishServerPage = async (body: string) => {
    let unread: string[] | undefined;
    const steps = [
      () => ({
        toolCalls: [
          {
            name: 'knowledge_notebook_edit',
            arguments: {
              changes: [
                {
                  path: 'server-lantern.md',
                  content: page('Server lantern', body, { kind: 'server' }),
                },
              ],
            },
          },
        ],
      }),
      () => ({
        toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'Server update' } }],
      }),
    ];
    provider.answer = (request) => {
      unread ??= taskOf(request)
        .pages.filter((entry: Any) => entry.path === 'server-lantern.md')
        .map((entry: Any) => entry.pageId);
      const nextRead = unread!.shift();
      if (nextRead !== undefined) return use('knowledge_page_read', { pageId: nextRead });
      return steps.shift()!() as Any;
    };
    const drafted = ok(
      await core.call(
        'knowledge.server.maintain',
        { instruction: 'Update server-lantern' },
        admin.session
      )
    );
    const shown = ok(
      await core.call(
        'knowledge.server.proposal.read',
        { proposalId: drafted.proposalId },
        admin.session
      )
    );
    return ok(
      await core.call(
        'knowledge.server.proposal.decide',
        {
          proposalId: drafted.proposalId,
          candidateRevision: shown.candidateRevision,
          decision: 'accepted',
        },
        admin.session
      )
    ).notebookRevision as string;
  };

  const rev1 = await publishServerPage(LANTERN);
  const { selected } = ok(
    await core.call(
      'knowledge.retrieval',
      { workspaceId: adminWorkspaceId, sourceScope: 'server', query: 'violet lantern' },
      admin.session
    )
  );
  expect(selected).toHaveLength(1);
  const hit = selected[0]!;

  const askAdmin = async (input: string, reply: string) => {
    const seen: string[] = [];
    provider.answer = (request) => {
      seen.push(request.raw);
      return { text: reply };
    };
    const response = ok(
      await core.call(
        'conversation.submit',
        {
          workspaceId: adminWorkspaceId,
          threadId: adminThreadId,
          targetRef: 'internal-role:assistant',
          input,
        },
        admin.session
      )
    );
    return { response, seen: seen.join('\n') };
  };

  // Stop Core briefly to record a completed Turn with the real Server Knowledge page trace through
  // the storage owner (`createTurn` -> `recordGivenPages` -> `endTurn`), then restart Core.
  await core.stop();
  try {
    const scope = workspaceHistory(team.dataRoot, adminWorkspaceId, CORE_CALLER);
    const turnId = allocateEntityId('tu');
    const now = new Date().toISOString();
    await createTurn(scope, {
      turn: {
        id: turnId,
        owner: scope.owner,
        threadId: adminThreadId,
        triggerActor: { kind: 'user', id: admin.userId },
        error: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Note the server lantern.',
      start: true,
    });
    await recordGivenPages(
      {
        scope,
        actor: { kind: 'user', id: admin.userId },
        caller: 'assistant',
        serverId: 'dep_test',
        work: { threadId: adminThreadId, turnId },
      },
      'violet lantern',
      [
        {
          ownerKind: 'server',
          pageScopeId: hit.reference.scopeId,
          id: hit.reference.objectId,
          revision: rev1,
          contentDigest: hit.contentDigest,
          sourceReferences: hit.sourceReferences,
        },
      ]
    );
    const userItem: Item = {
      id: conversationMessageId(turnId),
      owner: scope.owner,
      threadId: adminThreadId,
      turnId,
      type: 'user-message',
      status: 'completed',
      ingress: 'api',
      actor: { kind: 'user', id: admin.userId },
      text: 'Note the server lantern.',
      createdAt: now,
      completedAt: now,
    };
    const answerItem: Item = {
      id: conversationAnswerId(turnId),
      owner: scope.owner,
      threadId: adminThreadId,
      turnId,
      type: 'assistant-message',
      status: 'completed',
      ingress: 'provider',
      text: ANSWER,
      createdAt: now,
      completedAt: now,
    };
    await endTurn(scope, turnId, {
      outcome: 'completed',
      completedAt: now,
      items: [userItem, answerItem],
    });
  } finally {
    await shutdownAllCoreStorageClients();
  }
  core = await start();

  // Changing the Server Knowledge page reports `changed` on the next administrator Turn.
  const rev2 = await publishServerPage('The server lantern was moved.');
  const afterEdit = await askAdmin('Where is the server lantern now?', 'Checking again.');
  expect(toldOf(afterEdit.seen)).toMatchObject({
    answers: [
      {
        answerBeginsWith: ANSWER,
        pages: [{ notebook: 'server', pageId: 'server-lantern', state: 'changed' }],
      },
    ],
    isComplete: true,
  });

  // Masking the Server Knowledge page reports `withdrawn` on the next administrator Turn.
  const maskPreview = await core.call(
    'knowledge.server.mask',
    { pageId: 'server-lantern', baseRevision: rev2, reason: 'Retired server fact.' },
    admin.session
  );
  expect(maskPreview.status).toBe(409);
  ok(
    await core.call(
      'knowledge.server.mask',
      {
        pageId: 'server-lantern',
        baseRevision: rev2,
        reason: 'Retired server fact.',
        confirmationDigest: maskPreview.body.details.confirmationDigest,
      },
      admin.session
    )
  );
  const afterMask = await askAdmin('And after masking?', 'Noted.');
  expect(toldOf(afterMask.seen)).toMatchObject({
    answers: [
      {
        answerBeginsWith: 'Checking again.',
        pages: [{ notebook: 'server', pageId: 'server-lantern', state: 'withdrawn' }],
      },
      {
        answerBeginsWith: ANSWER,
        pages: [{ notebook: 'server', pageId: 'server-lantern', state: 'withdrawn' }],
      },
    ],
    isComplete: true,
  });
});
