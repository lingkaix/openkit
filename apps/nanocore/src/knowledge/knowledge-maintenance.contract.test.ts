// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  type Person,
  type Reply,
  readStandingConfig,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { expectPromptToolAgreement } from '../test-support/internal-agent-prompts.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/*
 * What people get who give the Knowledge Manager work. Each case names the promise that it proves: a
 * clause id, or a section of docs/core/knowledge.md. "KM runtime" is the accepted archived contract
 * legacy:docs/specs/20260704-knowledge_manager_internal_agent_runtime.md.
 */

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

/** The only Thread in which the Knowledge Manager maintains this notebook. */
async function maintenanceThread(): Promise<string> {
  const { items } = ok(await call('thread.list', {}));
  const found = items.filter(({ entryPath }: Any) => entryPath === 'knowledge-manager');
  expect(found).toHaveLength(1);
  return found[0].id;
}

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
  // Knowledge Engine; Automatic Learning And Evidence Assessment: the approval governs publication.
  let task: Any;
  let promptRequest: ModelRequest | undefined;
  play(
    (_, request) => {
      task = given(request);
      promptRequest = request;
      return edit({
        path: 'harbour.md',
        content: text('harbour', `The harbour opens at six.`).replace(
          'sources: []',
          `sources: [{"resource":"${task.information.reference}"}]`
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
  // Internal Role Tool Identity And Admission: maintenance instructions use the wire names.
  expectPromptToolAgreement(promptRequest!, [
    'knowledge.notebook.edit',
    'knowledge.notebook.update',
  ]);
  expect(task.information.content).toBe(content);
  // Nothing is in the notebook before a person decides, except the Source that the owner gave.
  expect((await pages()).pages).toEqual(before.pages);
  const { threadId, turnId, proposalId } = result;
  const turn = ok(await call('turn.read', { threadId, turnId }, team.member));
  expect(turn).toMatchObject({ status: 'completed', agentId: 'knowledge-manager' });

  const proposal = ok(await call('knowledge.proposal.read', { proposalId, path: 'harbour.md' }));
  expect(proposal.paths).toEqual(['harbour.md']);
  expect(JSON.stringify(proposal)).toContain(task.information.reference);
  const { candidateRevision } = proposal;
  const decideRequestId = randomUUID();
  const decided = ok(
    await send('knowledge.proposal.decide', decideRequestId, {
      proposalId,
      decision: 'accepted',
      candidateRevision,
    })
  );
  // Exact replay verifies the published commit metadata retained sourceReferences verbatim.
  expect(
    ok(
      await send('knowledge.proposal.decide', decideRequestId, {
        proposalId,
        decision: 'accepted',
        candidateRevision,
      })
    )
  ).toEqual(decided);
  const publishedHarbour = await read('harbour');
  expect(publishedHarbour).toContain('The harbour opens at six.');
  expect(publishedHarbour).toContain(task.information.reference);
  const { sourceReferences } = ok(await call('knowledge.indexes', {}));
  expect(sourceReferences.references).toContainEqual(
    expect.objectContaining({ reference: task.information.reference, resolved: true })
  );
});

it('Knowledge Manager: tells the model what is wrong, and does not touch a page that it has not read', async () => {
  // KM runtime, maintain: the publisher validates the candidate; one publication for each run.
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
  // A-PRT-103, A-PRT-105; A-PRT-102 for the changed input.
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
  // Knowledge Engine: one writer. A lost connection is no cancellation; A-PRT-105 gives the repeat
  // the result of the run. The next case has the cancellation.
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

it('Knowledge Manager: a run that a person interrupts ends, and hands in nothing', async () => {
  // A-PRT-27, A-PRT-39: an interruption is the public status `interrupted`. KM runtime, caller
  // cancellation: nothing is added to the Turn later.
  provider.answer = () => ({ text: 'Let me think.', hold: true });
  const asked = call('knowledge.maintain', { instruction: 'Look at everything.' });
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  const threadId = await maintenanceThread();
  const { turnId } = ok(await call('thread.items', { threadId })).items.at(-1);
  ok(await call('turn.interrupt', { threadId, turnId }));
  expect(ok(await asked)).toMatchObject({ outcome: 'failed', turnId });
  expect(ok(await call('turn.read', { threadId, turnId }))).toMatchObject({
    status: 'interrupted',
  });
  expect(provider.requests).toHaveLength(1);
});

it('Knowledge Manager: what was told stays when no model can be asked', async () => {
  // KM runtime, knowledge.tell: the terminal record of the run names the Source and how to go on.
  provider.answer = () => ({ status: 503, message: 'Overloaded.' });
  const content = 'The lighthouse was painted in May.';
  const failed = ok(await call('knowledge.tell', { content }));
  expect(failed).toMatchObject({ outcome: 'failed' });
  const [, sourceId] = /source:(ks_[\w-]+)/.exec(failed.summary)!;
  const { threadId, turnId } = failed;
  expect(ok(await call('turn.read', { threadId, turnId })).error.message).toBe(failed.summary);
  let sawSource = false;
  play(
    (_, request) => {
      expect(given(request).sources).toMatchObject([{ sourceId, isAvailable: true }]);
      return use('knowledge_source_read', { sourceId });
    },
    (source) => {
      sawSource = true;
      expect(source.content).toBe(content);
      return finish('Nothing had to change.');
    }
  );
  const resumed = ok(
    await call('knowledge.maintain', { instruction: 'Go on.', sourceIds: [sourceId] })
  );
  expect(resumed).toMatchObject({ outcome: 'no-change', summary: 'Nothing had to change.' });
  expect(sawSource).toBe(true);
  expect(provider.requests.length).toBeGreaterThanOrEqual(2);
});

it('Knowledge Manager: a page can cite one Item of the shared work behind it', async () => {
  // Scope And Relationships
  play(() => finish('Nothing had to change.'));
  const { threadId } = ok(await call('knowledge.maintain', { instruction: 'Look.' }));
  const [item] = ok(await call('thread.items', { threadId })).items;
  const { notebookRevision: baseRevision } = await pages();
  const content = text('beach', 'Two beaches.').replace(
    'sources: []',
    `sources: [{"resource":"item:${item.id}"}]`
  );
  const summary = 'Add beach';
  ok(await call('knowledge.notebook.create', { baseRevision, path: 'beach.md', summary, content }));
  expect(await read('beach')).toContain(item.id);
});

it('Knowledge Manager: a run that a crash cut off stays the same failure, whatever people edit later', async () => {
  // A-PRT-105; KM runtime, caller cancellation: a restart never replays a model run.
  const requestId = randomUUID();
  const input = { content: 'The mill burned down in June.' };
  const { notebookRevision } = await pages();
  provider.answer = () => ({ text: 'Thinking', hold: true });
  const asked = send('knowledge.tell', requestId, input).catch(() => null);
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  await core.kill();
  await asked;
  core = await start();
  const failed = ok(await send('knowledge.tell', requestId, input));
  expect(failed).toMatchObject({
    outcome: 'failed',
    notebookRevision,
    summary: expect.stringMatching(/server stopped.*source:ks_/),
  });
  // The Turn says what Core saw. Only the answer to the request adds where the information is.
  const { threadId, turnId } = failed;
  const { error } = ok(await call('turn.read', { threadId, turnId }));
  expect(error.message).toContain('server stopped');
  expect(error.message).not.toContain('source:');
  await write('unrelated', 'Unrelated', 'A later edit of a person.');
  expect((await pages()).notebookRevision).not.toBe(notebookRevision);
  expect(ok(await send('knowledge.tell', requestId, input))).toEqual(failed);
  expect(provider.requests).toHaveLength(1);
});

it('Knowledge Manager: nothing takes the place of its archived Thread', async () => {
  // Knowledge Engine: one maintenance Thread is the work record. KM runtime, maintain: an unavailable
  // Thread is recovery_required.
  play(() => finish('Nothing had to change.'));
  const { threadId } = ok(await call('knowledge.maintain', { instruction: 'Look.' }));
  expect(await maintenanceThread()).toBe(threadId);
  ok(await call('thread.update', { threadId, name: 'Care of the notebook', status: 'archived' }));
  expect(await call('knowledge.maintain', { instruction: 'Look again.' })).toMatchObject({
    status: 409,
    body: { code: 'recovery_required' },
  });
  expect(await maintenanceThread()).toBe(threadId);
  expect(provider.requests).toHaveLength(1);
  ok(await call('thread.update', { threadId, status: 'active' }));
  play(() => finish('Nothing had to change.'));
  expect(ok(await call('knowledge.maintain', { instruction: 'Look again.' })).threadId).toBe(
    threadId
  );
});

it('Knowledge Manager: gets nothing that came from a Thread for some members only', async () => {
  // A-POL-30, A-POL-54; Invariants of docs/core/knowledge.md
  const { workspaceId, owner } = team;
  const shared = { name: 'Small circle', visibility: 'workspace' };
  const { id: originatingThreadId } = ok(await call('thread.create', shared));
  const source = { kind: 'transcript', title: 'Notes', content: 'The vault is under the stairs.' };
  const { source: kept } = ok(
    await call('knowledge.source.register', { ...source, originatingThreadId })
  );
  const { notebookRevision: baseRevision } = await pages();
  const content = text('vault', source.content).replace(
    'sources: []',
    `sources: [{"resource":"source:${kept.id}@${kept.contentDigest}"}]`
  );
  const summary = 'Add vault';
  ok(await call('knowledge.notebook.create', { baseRevision, path: 'vault.md', summary, content }));
  /** What a run gets of the page and of its Source, for a person who may read both. */
  const got = async () => {
    let task: Any;
    play((_, request) => {
      task = given(request);
      return finish('Nothing had to change.');
    });
    ok(await call('knowledge.maintain', { instruction: 'Look.', sourceIds: [kept.id] }));
    return {
      page: task.pages.some(({ path }: Any) => path === 'vault.md'),
      source: task.sources[0].isAvailable,
    };
  };
  expect(await got()).toEqual({ page: true, source: true });
  await restrictThread(core, workspaceId, owner, { target: originatingThreadId, readers: [owner] });
  expect(await got()).toEqual({ page: false, source: false });
  expect(await read('vault')).toContain('under the stairs');
});

it('Knowledge Manager: publishes on the authority that the Workspace gave, except protected and removed pages', async () => {
  // Automatic Learning And Evidence Assessment: the delegation governs publication, and edits of
  // people since the run before are inputs.
  await core.stop();
  core = await start();
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: team.workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const current = await readStandingConfig(core, team.administrator.session, key);
  await applyStandingConfig(
    core,
    team.administrator.session,
    key,
    {
      ...current.document,
      knowledgeMaintenance: { enabled: true, reviewRequiredPageIds: ['ferry'] },
    },
    current,
    'Publish Workspace knowledge maintenance authority.'
  );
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
  // A page that the Agent wrote on that authority counts in a search like one of a person.
  const { selected } = ok(await call('knowledge.retrieval', { query: 'dough' }));
  expect(selected.map(({ reference }: Any) => reference.objectId)).toContain('bread');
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

it('Knowledge Manager: publishes beside a person editing another page, and never overwrites a page a person changed meanwhile', async () => {
  // A-KNW-14: human edits are inputs and are never overwritten; disjoint pages proceed.
  let isHeld = false;
  provider.answer = (request) => {
    const result = lastToolResult(request);
    if (result === undefined) return edit({ path: 'moon.md', content: text('moon', 'It is far.') });
    if (isHeld) return finish('The moon.');
    isHeld = true;
    return { text: 'Let me think.', hold: true };
  };
  const disjoint = call('knowledge.maintain', { instruction: 'Write about the moon.' });
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  await write('sun', 'Sun', 'It is hot.');
  provider.settle('complete');
  expect(ok(await disjoint)).toMatchObject({ outcome: 'published' });
  expect(await read('sun')).toContain('It is hot.');
  expect(await read('moon')).toContain('It is far.');

  // When a person creates or changes the same page during the run, the run's edit is refused.
  isHeld = false;
  provider.answer = (request) => {
    const result = lastToolResult(request);
    if (result === undefined)
      return edit({ path: 'star.md', content: text('star', 'Agent star text.') });
    if (isHeld) return finish('The star.');
    isHeld = true;
    return { text: 'Let me think.', hold: true };
  };
  const samePage = call('knowledge.maintain', { instruction: 'Write about the star.' });
  await expect.poll(provider.waiting, { timeout: 20_000 }).toBe(1);
  await write('star', 'Star', 'Human star text.');
  provider.settle('complete');
  expect(ok(await samePage)).toMatchObject({
    outcome: 'failed',
    summary: expect.stringContaining('changed during this run'),
  });
  expect(await read('star')).toContain('Human star text.');
  expect(await read('star')).not.toContain('Agent star text.');
});
