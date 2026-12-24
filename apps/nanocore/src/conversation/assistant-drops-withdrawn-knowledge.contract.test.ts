// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { toolNames } from '../test-support/goals.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/*
 * A-POL-59, A-POL-123: an answer of the Assistant rests on every page that the Knowledge Manager was
 * given for it, whether the answer names the page or not. When one of them is withdrawn, no later run
 * gets that answer again, or anything that repeats it. What was published stays, and the
 * conversation goes on.
 */

const MARKER = 'violet-lantern-51';
const QUESTION = 'Where is the violet lantern?';
const RESTART = 'Earlier answers are not used any more';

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
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
  // The first page of the Memory writes the settings of the person.
  await remember('tea', 'It is green.', 'Tea');
  await core.stop();
  const settings = join(team.dataRoot, 'users', team.owner.userId, 'config', 'user.jsonc');
  const config = JSON.parse(readFileSync(settings, 'utf8'));
  config.knowledgeMaintenance = { enabled: true, reviewRequiredPageIds: [] };
  writeFileSync(settings, JSON.stringify(config));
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
const writeOverview = (...lines: string[]) =>
  change('update', {
    changes: [
      {
        path: 'index.md',
        content: `---\nokf_version: "0.2"\n---\n# Overview\n\n${lines.join('\n')}\n`,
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
function manager(request: ModelRequest, { answer = MARKER, cites, query }: Managed) {
  const result = lastToolResult(request) as Any;
  const overview = taskOf(request).overviews[0]?.pageId;
  if (query && result === undefined) return use('knowledge_retrieval', { query });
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
const items = async (): Promise<Any[]> => ok(await call('thread.items', { threadId })).items;
const restarts = async () => (await items()).filter(({ title }) => title === RESTART);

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

/** Has the Assistant answer a question from Knowledge. */
async function answerFrom(managed: Managed, tool = 'knowledge_ask') {
  const calls = [[tool, { question: QUESTION }]] as const;
  const { response, results } = await say(QUESTION, `The place is ${MARKER}.`, { calls, managed });
  ok(response);
  expect(results[0]).toMatchObject({ citations: [expect.anything()] });
}

describe('A-POL-59, A-POL-123: an answer whose Knowledge was withdrawn reaches no later run', () => {
  const lantern = `The violet lantern is ${MARKER}.`;
  const found = { cites: 'found', query: 'violet lantern' } as const;

  const cases: Record<string, () => Promise<() => Promise<unknown>>> = {
    'the overview line that it cited was replaced': async () => {
      await writeOverview(lantern);
      await answerFrom({ cites: 'overview' });
      return () => writeOverview('The violet lantern is lost.');
    },
    'the overview line that it used and did not cite was removed': async () => {
      await writeOverview(lantern, 'The shelves hold spare rope.');
      await addPage('shelf', 'The violet lantern stands on a shelf.');
      await answerFrom(found);
      return () => writeOverview('The shelves hold spare rope.');
    },
    'the page that it found was deleted': async () => {
      await addPage('lantern', lantern);
      await answerFrom(found);
      return () => deletePage('lantern');
    },
    'the page that it found has another text': async () => {
      await addPage('lantern', lantern);
      await answerFrom(found);
      const content = written('Violet lantern', 'Nobody knows the place.');
      return () => change('update', { changes: [{ path: 'lantern.md', content }] });
    },
    'the conversation that the page rests on was closed': async () => {
      const { owner } = team;
      const { id: source } = ok(
        await call('thread.create', { name: 'Search', visibility: 'workspace' })
      );
      const { turnId } = ok(
        await call('thread.message-append', { threadId: source, text: lantern })
      );
      await addPage('lantern', lantern, [`turn:${turnId}`]);
      await answerFrom(found);
      return () => restrictThread(core, workspaceId, owner, { target: source, readers: [] });
    },
    'the person forgot the page of their Memory': async () => {
      const { session } = team.owner;
      const memory = async () => ok(await core.call('memory.list', {}, session));
      const pageId = `lantern-${randomUUID()}`;
      await remember(pageId, lantern);
      await answerFrom(found, 'memory_ask');
      return async () => {
        const { notebookRevision, pages } = await memory();
        const { digest } = pages.find(({ id }: Any) => id === pageId);
        const requestId = randomUUID();
        const target = { pageId, notebookRevision, digest };
        const asked = ok(await call('memory.forget.prepare', target, requestId));
        const { pendingRequestId } = asked;
        ok(
          await call('approval.respond', {
            threadId: asked.threadId,
            turnId: asked.turnId,
            approvalRequestId: pendingRequestId,
            decision: 'granted',
          })
        );
        ok(await call('memory.forget', { threadId: asked.threadId, pendingRequestId }, requestId));
      };
    },
  };

  it.each(Object.entries(cases))('%s', async (_name, arrange) => {
    const withdraw = await arrange();
    // A later answer can repeat an earlier one, and then no page stands beside it.
    const repeated = await say('Say it again.', `Again, ${MARKER}.`);
    expect(repeated.seen).toContain(MARKER);
    await withdraw();

    const third = await say('What did you find?', 'I have to look again.');
    expect(ok(third.response).turn.status).toBe('completed');
    expect(third.seen).not.toContain(MARKER);
    expect(third.seen).toContain(QUESTION);
    expect(await restarts()).toMatchObject([{ type: 'status', status: 'completed' }]);

    const fourth = await say('Go on.', 'Done.');
    ok(fourth.response);
    expect(fourth.seen).not.toContain(MARKER);
    expect(fourth.seen).toContain('I have to look again.');
    expect(await restarts()).toHaveLength(1);
    // What was published stays where it is.
    expect(await publishedWith(MARKER)).toHaveLength(2);
  });

  it('gives it back neither by its words nor by its place, and still finds what the person said', async () => {
    await writeOverview(lantern);
    await answerFrom({ cites: 'overview' });
    const published = await items();
    await writeOverview('The violet lantern is lost.');
    const range = {
      threadId,
      firstItemId: published[0].id,
      lastItemId: published.at(-1).id,
    };
    const { response, results, seen } = await say('What did you find?', 'Nothing.', {
      calls: [
        ['thread_history_read', { query: 'violet', limit: 20 }],
        ['thread_history_read', { range, limit: 20 }],
      ],
    });
    ok(response);
    expect(seen).not.toContain(MARKER);
    const said = [{ text: QUESTION, type: 'user-message' }];
    expect(results).toMatchObject([{ items: said }, { items: said }]);
  });

  it('refuses the run in which the page changes, and answers the next message', async () => {
    await addPage('lantern', lantern);
    await answerFrom(found);
    let calls = 0;
    provider.answer = async () => {
      calls += 1;
      if (calls === 1) await deletePage('lantern');
      return calls === 1
        ? use('thread_history_read', { query: 'nothing' })
        : { text: `Still ${MARKER}.` };
    };
    const during = await call('conversation.submit', {
      threadId,
      targetRef: 'internal-role:assistant',
      input: 'Repeat it.',
    });
    expect(during.status).toBe(502);
    expect(calls).toBe(1);
    const next = await say('And now?', 'I have to look again.');
    ok(next.response);
    expect(next.seen).not.toContain(MARKER);
  });
});

describe('A-POL-122: what a run was given itself', () => {
  const lantern = `The violet lantern is ${MARKER}.`;
  const found = { cites: 'found', query: 'violet lantern' } as const;

  it('is checked before its answer is published', async () => {
    await addPage('lantern', lantern);
    provider.answer = async (request) => {
      if (isManager(request)) return manager(request, found);
      if (lastToolResult(request) === undefined)
        return use('knowledge_ask', { question: QUESTION });
      expect(request.raw).toContain(MARKER);
      await deletePage('lantern');
      return { text: `The place is ${MARKER}.` };
    };
    const target = { threadId, targetRef: 'internal-role:assistant' };
    const during = await call('conversation.submit', { ...target, input: QUESTION });
    expect(during.status).toBe(502);
    expect(await publishedWith(MARKER)).toEqual([]);
    const next = await say('And now?', 'I have to look again.');
    ok(next.response);
    expect(next.seen).not.toContain(MARKER);
  });

  describe('and changed itself', () => {
    const pageId = `lantern-${randomUUID()}`;
    const isMaintainer = (request: ModelRequest) =>
      toolNames(request).includes('knowledge_notebook_edit');
    /** Asks for the page, has it corrected, and then answers. */
    async function correct(meanwhile: () => Promise<unknown>, pageId: string) {
      const steps = [
        use('memory_ask', { question: QUESTION }),
        use('memory_tell', { content: 'The violet lantern hangs in the hall.' }),
      ];
      let done = 0;
      let edits = 0;
      provider.answer = async (request) => {
        if (isManager(request)) return manager(request, found);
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
        expect(lastToolResult(request)).toMatchObject({ outcome: 'published' });
        await meanwhile();
        return { text: `It is not ${MARKER} any more.` };
      };
      return call('conversation.submit', {
        ...{ threadId, targetRef: 'internal-role:assistant', input: 'It hangs in the hall now.' },
      });
    }

    it('is no reason to refuse its answer', async () => {
      await remember(pageId, lantern);
      await answerFrom(found, 'memory_ask');
      ok(await correct(async () => {}, pageId));
      expect(await publishedWith('any more')).toHaveLength(1);
    });

    it('is one when somebody changes the page once more', async () => {
      const later = `${pageId}-later`;
      await remember(later, lantern);
      const { session, userId } = team.owner;
      const refused = await correct(async () => {
        const { notebookRevision: baseRevision } = ok(await core.call('memory.list', {}, session));
        const content = page('Violet lantern', 'Nobody knows.', { kind: 'user', userId });
        const input = { baseRevision, pageId: later, content, summary: 'Nobody knows.' };
        ok(await core.call('memory.update', input, session));
      }, later);
      expect(refused.status).toBe(502);
      expect(await publishedWith('any more')).toEqual([]);
    });
  });
});

describe('A-POL-59: the record of what a Turn was given', () => {
  const lose: Record<string, (records: string) => () => void> = {
    'is lost': (records) => {
      renameSync(records, `${records}-lost`);
      return () => renameSync(`${records}-lost`, records);
    },
    'says something else': (records) => {
      const [name] = readdirSync(records);
      const path = join(records, name as string);
      const text = readFileSync(path, 'utf8');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(text), selected: [] }));
      return () => writeFileSync(path, text);
    },
  };

  it.each(Object.entries(lose))('refuses the next run when it %s', async (_name, damage) => {
    await writeOverview(`The violet lantern is ${MARKER}.`);
    await answerFrom({ cites: 'overview' });
    const putBack = damage(recordsOf((await items()).at(-1)));
    const refused = await say('Repeat it.', 'As I said.');
    expect(refused.response.status).toBe(502);
    expect(refused.seen).toBe('');
    putBack();
    const next = await say('Repeat it.', 'As I said.');
    ok(next.response);
    expect(next.seen).toContain(`The place is ${MARKER}.`);
  });

  it('holds in a restored Workspace, and is no part of an export', async () => {
    await writeOverview(`The violet lantern is ${MARKER}.`);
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
    expect(exported).toContain(`The place is ${MARKER}.`);
    expect(exported).not.toMatch(/knowledgeTraces|turn-knowledge/);

    const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
    ok(await administer('workspace.backup-capture', { backupId, purpose: 'backup' }));
    const archived = async () => (await call('workspace.archive', {})).body?.state;
    await expect.poll(archived, { timeout: 30_000 }).toBe('archived');
    ok(await administer('workspace.backup-restore', { backupId, acknowledgeLostSafety: true }));
    const next = await say('Repeat it.', 'As I said.');
    ok(next.response);
    expect(next.seen).toContain(`The place is ${MARKER}.`);
    const records = recordsOf((await items())[0]);
    renameSync(records, `${records}-lost`);
    expect((await say('Repeat it.', 'As I said.')).response.status).toBe(502);
  });
});

describe('A-POL-123: an answer whose Knowledge still holds stays in the conversation', () => {
  const keeps = async () => {
    const next = await say('Repeat it.', 'As I said.');
    ok(next.response);
    expect(next.seen).toContain(`The place is ${MARKER}.`);
    expect(await restarts()).toEqual([]);
  };

  it('when the overview got another line', async () => {
    await writeOverview(`The violet lantern is ${MARKER}.`);
    await answerFrom({ cites: 'overview' });
    await writeOverview('The amber bell is new.', `The violet lantern is ${MARKER}.`);
    await keeps();
  });

  it('whatever the answer of the Knowledge Manager looks like', async () => {
    await writeOverview(`The violet lantern is ${MARKER}.`);
    await answerFrom({ cites: 'overview', answer: `${MARKER}\n\nSources: see the handbook` });
    await keeps();
  });

  it('when the record of other work cannot be read', async () => {
    await writeOverview(`The violet lantern is ${MARKER}.`);
    await answerFrom({ cites: 'overview' });
    provider.answer = (request) => manager(request, { cites: 'overview' });
    const other = ok(await call('knowledge.ask', { question: QUESTION }));
    const records = recordsOf(other);
    for (const name of readdirSync(records)) writeFileSync(join(records, name), 'damaged');
    await keeps();
  });

  it('when it used no Knowledge at all', async () => {
    ok((await say('Hello.', `The place is ${MARKER}.`)).response);
    await writeOverview('The violet lantern is lost.');
    await keeps();
  });
});
