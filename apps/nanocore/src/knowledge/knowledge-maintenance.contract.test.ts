// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/* What people get who give the Knowledge Manager work, by the promises of docs/core/knowledge.md. */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  core = await start();
  await write('ferry', 'Ferry timetable', 'The ferry to the island leaves at nine.');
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

/** Sends a command under one request id, so that a test can repeat it. */
const send = (operation: string, requestId: string, input: object): Promise<Reply> =>
  core.request(
    `/api/app/operations/${operation}`,
    {
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
      body: JSON.stringify({ workspaceId: team.workspaceId, ...input }),
    },
    team.owner.session
  );

const text = (id: string, body: string, title = id) =>
  page(title, body, { kind: 'workspace', workspaceId: team.workspaceId });

async function write(id: string, title: string, body: string) {
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  const content = text(id, body, title);
  ok(
    await call('knowledge.notebook.create', {
      baseRevision,
      path: `${id}.md`,
      summary: `Add ${id}`,
      content,
    })
  );
}

const pages = async () => ok(await call('knowledge.notebook.list', {}));
const read = async (pageId: string): Promise<string> =>
  (await pages()).pages.find(({ id }: { id: string }) => id === pageId).content;

// biome-ignore lint/suspicious/noExplicitAny: A result is read by its documented members.
type Any = any;
const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
const edit = (...changes: object[]) => use('knowledge_notebook_edit', { changes });
const finish = (summary: string) => use('knowledge_notebook_update', { summary });
/** What the model got at the start of the run that is running. */
function given(request: ModelRequest): Any {
  const texts = JSON.stringify(request).matchAll(/"((?:[^"\\]|\\.)*)"/g);
  for (const [whole] of texts) {
    const value = JSON.parse(whole);
    if (value.startsWith('{"task":"maintenance"')) return JSON.parse(value);
  }
  throw new Error('The model got no task.');
}
/** Plays these replies one after the other. Each sees the result of the Tool call before it. */
function play(...steps: ((result: Any, request: ModelRequest) => object)[]) {
  provider.answer = (request) => steps.shift()!(lastToolResult(request), request) as Any;
}

it('Knowledge Manager: keeps an edit as a Proposal, and a person puts exactly it into the notebook', async () => {
  let task: Any;
  play(
    (_, request) => {
      task = given(request);
      return edit({
        path: 'harbour.md',
        content: text('harbour', `The harbour opens at six.`).replace(
          'source_refs: []',
          `source_refs: ["${task.information.reference}"]`
        ),
      });
    },
    () => finish('The opening of the harbour.')
  );
  const before = await pages();
  const content = 'The harbour master said that the harbour opens at six.';
  const result = ok(await call('knowledge.tell', { content }));
  expect(result).toMatchObject({
    outcome: 'review-required',
    summary: 'The opening of the harbour.',
    proposalId: expect.any(String),
  });
  expect(task.information.content).toBe(content);
  // Nothing is in the notebook before a person decides, except the Source that the owner gave.
  expect((await pages()).pages).toEqual(before.pages);
  const { threadId, turnId, proposalId } = result;
  const turn = ok(await call('turn.read', { threadId, turnId }, team.member));
  expect(turn).toMatchObject({ status: 'completed', agentId: 'knowledge-manager' });

  const proposal = ok(await call('knowledge.proposal.read', { proposalId }));
  expect(proposal.paths).toEqual(['harbour.md']);
  const { baseRevision, candidateRevision, proposalDigest } = proposal;
  const decision = { proposalId, decision: 'accepted', baseRevision, candidateRevision };
  ok(await call('knowledge.proposal.decide', { ...decision, proposalDigest }));
  expect(await read('harbour')).toContain('The harbour opens at six.');
});

it('Knowledge Manager: tells the model what is wrong, and does not touch a page that it has not read', async () => {
  const refusals: string[] = [];
  const told = (result: Any) => void refusals.push(String(result));
  play(
    () => edit({ path: 'ferry.md', replace: [{ find: 'nine', with: 'ten' }] }),
    (result, request) => {
      told(result);
      const { pageId } = given(request).pages.find(({ path }: Any) => path === 'ferry.md');
      return use('knowledge_page_read', { pageId });
    },
    () => edit({ path: 'ferry.md', replace: [{ find: 'noon', with: 'ten' }] }),
    (result) => {
      told(result);
      return edit({ path: 'bad.md', content: 'No page at all.' });
    },
    () => finish('A new time.'),
    (result) => {
      told(result);
      return edit(
        { path: 'bad.md', remove: true },
        { path: 'ferry.md', replace: [{ find: 'at nine', with: 'at ten' }] }
      );
    },
    () => finish('A new time.')
  );
  const instruction = 'The ferry leaves at ten now.';
  const result = ok(await call('knowledge.maintain', { instruction, pageIds: ['ferry', 'gone'] }));
  expect(result).toMatchObject({ outcome: 'review-required' });
  expect(refusals).toEqual([
    expect.stringContaining('ferry.md'),
    expect.stringContaining('must occur exactly once'),
    expect.stringContaining('do not follow the contract'),
  ]);
  expect(given(provider.requests[0]!)).toMatchObject({
    instructions: instruction,
    unavailablePageIds: ['gone'],
  });
  expect(await read('ferry')).toContain('at nine');
});

it('Knowledge Manager: answers a repeat with the same result and asks no model again', async () => {
  const requestId = randomUUID();
  const input = { instruction: 'Look whether something is missing.' };
  play(() => finish('Nothing is missing.'));
  const first = ok(await send('knowledge.maintain', requestId, input));
  expect(first).toMatchObject({ outcome: 'no-change', summary: 'Nothing is missing.' });
  expect(ok(await send('knowledge.maintain', requestId, input))).toEqual(first);
  expect(provider.requests).toHaveLength(1);
  expect(
    await send('knowledge.maintain', requestId, { instruction: 'Something else.' })
  ).toMatchObject({ status: 409, body: { code: 'idempotency_key_conflict' } });
});

it('Knowledge Manager: one run at a time, and it goes on without its caller', async () => {
  let isHeld = true;
  provider.answer = () => {
    if (!isHeld) return finish('Nothing had to change.');
    isHeld = false;
    return { text: 'Let me think.', hold: true };
  };
  const requestId = randomUUID();
  const input = { instruction: 'Look at everything.' };
  const caller = new AbortController();
  const asked = core
    .send(
      '/api/app/operations/knowledge.maintain',
      {
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
        body: JSON.stringify({ workspaceId: team.workspaceId, ...input }),
        signal: caller.signal,
      },
      team.owner.session
    )
    .catch(() => null);
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  expect(await call('knowledge.maintain', { instruction: 'Another task.' })).toMatchObject({
    status: 409,
    body: { code: 'thread_busy' },
  });
  caller.abort();
  await asked;
  const repeated = send('knowledge.maintain', requestId, input);
  provider.settle('complete');
  expect(ok(await repeated)).toMatchObject({ outcome: 'no-change' });
  expect(provider.requests).toHaveLength(2);
});

it('Knowledge Manager: what was told stays when no model can be asked', async () => {
  provider.answer = () => ({ status: 503, message: 'Overloaded.' });
  const content = 'The lighthouse was painted in May.';
  const failed = ok(await call('knowledge.tell', { content }));
  expect(failed).toMatchObject({ outcome: 'failed' });
  const [, sourceId] = /source:(ks_[\w-]+)/.exec(failed.summary)!;
  play(
    (_, request) => {
      expect(given(request).sources).toMatchObject([{ sourceId, isAvailable: true }]);
      return use('knowledge_source_read', { sourceId });
    },
    (source) => {
      expect(source.content).toBe(content);
      return finish('Nothing had to change.');
    }
  );
  ok(await call('knowledge.maintain', { instruction: 'Go on.', sourceIds: [sourceId] }));
  expect(provider.requests.length).toBeGreaterThanOrEqual(2);
});

it('Knowledge Manager: a page can cite one Item of the shared work behind it', async () => {
  play(() => finish('Nothing had to change.'));
  const { threadId } = ok(await call('knowledge.maintain', { instruction: 'Look.' }));
  const [item] = ok(await call('thread.items', { threadId })).items;
  const { notebookRevision: baseRevision } = await pages();
  const content = text('beach', 'Two beaches.').replace('refs: []', `refs: ["item:${item.id}"]`);
  const summary = 'Add beach';
  ok(await call('knowledge.notebook.create', { baseRevision, path: 'beach.md', summary, content }));
  expect(await read('beach')).toContain(item.id);
});

it('Knowledge Manager: a run that a crash cut off has failed, and its model is not asked again', async () => {
  const requestId = randomUUID();
  const input = { instruction: 'Look at everything.' };
  provider.answer = () => ({ text: 'Thinking', hold: true });
  const asked = send('knowledge.maintain', requestId, input).catch(() => null);
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  await core.kill();
  await asked;
  core = await start();
  expect(ok(await send('knowledge.maintain', requestId, input))).toMatchObject({
    outcome: 'failed',
    summary: expect.stringContaining('server stopped'),
  });
  expect(provider.requests).toHaveLength(1);
});

it('Knowledge Manager: publishes on the authority that the Workspace gave, except protected and removed pages', async () => {
  await core.stop();
  const path = join(team.dataRoot, 'workspaces', team.workspaceId, 'config', 'workspace.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.workspace.knowledgeMaintenance = { enabled: true, reviewRequiredPageIds: ['ferry'] };
  await writeFile(path, JSON.stringify(config));
  core = await start();
  await write('bread', 'Bread', 'Knead the dough for ten minutes.');
  const readThen = (path: string, change: object, seen?: (task: Any) => void) => [
    (_: Any, request: ModelRequest) => {
      const task = given(request);
      seen?.(task);
      const { pageId } = task.pages.find((listed: Any) => listed.path === path);
      return use('knowledge_page_read', { pageId });
    },
    () => edit({ path, ...change }),
    () => finish(`Changed ${path}.`),
  ];
  const maintain = async () => ok(await call('knowledge.maintain', { instruction: 'Go.' }));

  play(
    ...readThen('bread.md', { replace: [{ find: 'ten', with: 'twelve' }] }, (task) =>
      // A person added this page after the last run.
      expect(task.changedByPeopleSinceLastRun.changed).toContain('bread.md')
    )
  );
  const published = await maintain();
  expect(published).toMatchObject({ outcome: 'published' });
  expect((await pages()).notebookRevision).toBe(published.notebookRevision);
  expect(await read('bread')).toContain('twelve minutes');
  const [latest] = ok(await call('knowledge.notebook.history', {})).revisions;
  expect(latest).toMatchObject({
    revision: published.notebookRevision,
    producer: { kind: 'agent', id: 'knowledge-manager' },
    changedPaths: ['bread.md'],
  });

  play(...readThen('ferry.md', { replace: [{ find: 'nine', with: 'ten' }] }));
  expect(await maintain()).toMatchObject({ outcome: 'review-required' });
  play(...readThen('bread.md', { remove: true }));
  expect(await maintain()).toMatchObject({ outcome: 'review-required' });
  expect((await pages()).notebookRevision).toBe(published.notebookRevision);
});

it('Knowledge Manager: does not use its edits when a person changed the notebook meanwhile', async () => {
  let isHeld = false;
  provider.answer = (request) => {
    const result = lastToolResult(request);
    if (result === undefined) return edit({ path: 'moon.md', content: text('moon', 'It is far.') });
    if (isHeld) return finish('The moon.');
    isHeld = true;
    return { text: 'Let me think.', hold: true };
  };
  const asked = call('knowledge.maintain', { instruction: 'Write about the moon.' });
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  await write('sun', 'Sun', 'It is hot.');
  provider.settle('complete');
  expect(ok(await asked)).toMatchObject({
    outcome: 'failed',
    summary: expect.stringContaining('changed during this run'),
  });
  expect((await pages()).pages.map(({ id }: Any) => id)).not.toContain('moon');
});
