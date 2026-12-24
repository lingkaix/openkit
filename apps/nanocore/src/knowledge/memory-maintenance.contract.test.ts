// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  runningCore,
  seedTeam,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

afterEach(stopCaseCores);

/*
 * What a person gets who tells the Knowledge Manager something for their own Memory. "Personal Memory"
 * is the accepted archived contract
 * legacy:docs/specs/20260909-personal_memory_and_knowledge_learning.md.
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
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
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
const self = (operation: string, input: object, person: Person = team.owner) =>
  core.call(operation, input as Readonly<Record<string, unknown>>, person.session);

// biome-ignore lint/suspicious/noExplicitAny: A result is read by its documented members.
type Any = any;
const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
const edit = (...changes: object[]) => use('knowledge_notebook_edit', { changes });
const finish = (summary: string) => use('knowledge_notebook_update', { summary });
/** What the model got at the start of the run that is running. */
function given(request: ModelRequest): Any {
  for (const [whole] of JSON.stringify(request).matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const value = JSON.parse(whole);
    if (value.startsWith('{"task":"maintenance"')) return JSON.parse(value);
  }
  throw new Error('The model got no task.');
}
/** Plays these replies one after the other. Each sees the result of the Tool call before it. */
function play(...steps: ((result: Any, request: ModelRequest) => object)[]) {
  provider.answer = (request) => steps.shift()!(lastToolResult(request), request) as Any;
}

const text = (title: string, body: string) =>
  page(title, body, { kind: 'user', userId: team.owner.userId });
const memory = async () => ok(await self('memory.list', {}));
const read = async (pageId: string): Promise<string> =>
  ok(await self('memory.read', { pageId })).page.content;

async function personalWorkspace(person: Person): Promise<string> {
  const { items } = ok(await self('workspace.list', {}, person));
  return items.find(({ workspace }: Any) => workspace.kind === 'personal').workspace.id;
}

/** Forgets one page, with the consent that the person gives for it. */
async function forget(pageId: string) {
  const { pages, notebookRevision } = await memory();
  const { digest } = pages.find(({ id }: Any) => id === pageId);
  const requestId = randomUUID();
  const target = { pageId, notebookRevision, digest };
  const asked = ok(await call('memory.forget.prepare', target, team.owner, requestId));
  const { pendingRequestId, threadId, turnId } = asked;
  const decision = { threadId, turnId, approvalRequestId: pendingRequestId, decision: 'granted' };
  ok(await call('approval.respond', decision));
  ok(await call('memory.forget', { threadId, pendingRequestId }, team.owner, requestId));
}

it('Personal Memory: takes nothing from somebody without a private conversation in the Workspace', async () => {
  for (const [operation, input] of [
    ['memory.tell', { content: 'I like jasmine tea.' }],
    ['memory.maintain', { instruction: 'Tidy up.' }],
  ] as const)
    expect(await call(operation, input)).toMatchObject({
      status: 403,
      body: { code: 'memory_access_denied' },
    });
  expect(provider.requests).toHaveLength(0);
  ok(await call('thread.create', { name: 'Mine' }));
});

it('Personal Memory: keeps what the person told as a Proposal, in a run that no other member can read', async () => {
  let task: Any;
  play(
    (_, request) => {
      task = given(request);
      // The model may name any state and time. Core sets them.
      const content = text('Tea', 'My favourite tea is jasmine.')
        .replace('openkit_status: "active"', 'openkit_status: "draft"')
        .replace('status: "stable"', 'status: "draft"')
        .replace('source_refs: []', `source_refs: ["${task.information.reference}"]`);
      return edit({ path: 'tea.md', content });
    },
    () => finish('The favourite tea.')
  );
  const content = 'I like jasmine tea best.';
  const began = new Date().toISOString();
  const result = ok(await call('memory.tell', { content }));
  expect(result).toMatchObject({ outcome: 'review-required', summary: 'The favourite tea.' });
  expect(task.information.content).toBe(content);
  expect((await memory()).pages.map(({ id }: Any) => id)).not.toContain('tea');

  // The run is in the personal Workspace, not where it was asked for.
  const { proposalId, threadId, turnId } = result;
  const home = { workspaceId: await personalWorkspace(team.owner), threadId, turnId };
  expect(ok(await self('turn.read', home))).toMatchObject({
    id: turnId,
    status: 'completed',
    agentId: 'knowledge-manager',
  });
  // A-POL-55: only an administrator can read it, too.
  for (const person of [team.member, team.outsider])
    expect((await self('turn.read', home, person)).status).toBeGreaterThanOrEqual(400);
  expect((await call('turn.read', { threadId, turnId })).status).toBe(404);

  // The person decides exactly this change.
  const proposal = ok(await self('memory.proposal.read', { proposalId }));
  const { proposalDigest, baseRevision, candidateRevision } = proposal;
  const decision = { proposalId, proposalDigest, baseRevision, candidateRevision };
  const accepted = { ...decision, decision: 'accepted' };
  ok(await self('memory.proposal.decide', accepted));
  const tea = await read('tea');
  expect(tea).toContain('My favourite tea is jasmine.');
  expect(tea).toMatch(/^openkit_status: "?active"?$/m);
  expect(tea).toMatch(/^status: "?stable"?$/m);
  const created = /^created_at: "?([^"\n]+)"?$/m.exec(tea)![1]!;
  expect(created >= began).toBe(true);
});

it('Personal Memory: answers a repeat with the same result and asks no model again', async () => {
  const requestId = randomUUID();
  const input = { instruction: 'Look whether something is missing.' };
  play(() => finish('Nothing is missing.'));
  const first = ok(await call('memory.maintain', input, team.owner, requestId));
  expect(first).toMatchObject({ outcome: 'no-change' });
  expect(ok(await call('memory.maintain', input, team.owner, requestId))).toEqual(first);
  expect(provider.requests).toHaveLength(1);
  expect(
    await call('memory.maintain', { instruction: 'Another.' }, team.owner, requestId)
  ).toMatchObject({ status: 409, body: { code: 'idempotency_key_conflict' } });
});

it('A-POL-59: a run gets neither the name nor the text of a page that the person forgot', async () => {
  const { notebookRevision: baseRevision } = await memory();
  const content = text('Lighthouse', 'The lamp has the number 7431.');
  const input = { baseRevision, pageId: 'lighthouse', summary: 'Remember', content };
  ok(await self('memory.create', input));
  // A run that read the page goes before, so its words are in the Thread of all runs.
  play(
    (_, request) => {
      const { pages } = given(request);
      const { pageId } = pages.find(({ path }: Any) => path === 'lighthouse.md');
      return use('knowledge_page_read', { pageId });
    },
    () => finish('The Lighthouse has the number 7431.')
  );
  ok(await call('memory.maintain', { instruction: 'Read the pages.' }));
  await forget('lighthouse');
  provider.requests.length = 0;
  play(() => finish('Nothing to do.'));
  ok(await call('memory.maintain', { instruction: 'Look again.' }));
  expect(provider.requests).toHaveLength(1);
  expect(JSON.stringify(provider.requests)).not.toMatch(/lighthouse|7431/i);
});

it('A-POL-59: what comes from something that the person forgot is not shown, not kept and not published', async () => {
  const { source } = ok(
    await self('memory.source.register', {
      kind: 'document',
      title: 'Lake',
      content: 'The lake is 31 metres deep.',
    })
  );
  const reference = `source:${source.id}@${source.contentDigest}`;
  const { notebookRevision: baseRevision } = await memory();
  const scope = { kind: 'user', userId: team.owner.userId } as const;
  const content = page('Lake', 'It is 31 metres deep.', scope, [reference]);
  ok(await self('memory.create', { baseRevision, pageId: 'lake', summary: 'Remember', content }));

  // Each Proposal has another name. One cites the Source, and the others only repeat what was read.
  const drafts: { readonly proposalId: string; readonly path: string; readonly decide: Any }[] = [];
  for (const [id, sources] of [
    ['water', [reference]],
    ['depth', []],
    ['gauge', []],
    ['chart', []],
  ] as const) {
    play(
      () =>
        edit({ path: `${id}.md`, content: page(id, 'The lake: 31 metres.', scope, [...sources]) }),
      () => finish('What was read.')
    );
    const { proposalId } = ok(await call('memory.maintain', { instruction: 'Sort it.' }));
    const shown = await self('memory.proposal.read', { proposalId, path: `${id}.md` });
    expect(JSON.stringify(ok(shown))).toContain('31 metres');
    const { proposalDigest, candidateRevision, baseRevision } = ok(shown);
    const exact = { proposalId, proposalDigest, candidateRevision, baseRevision };
    drafts.push({
      proposalId,
      path: `${id}.md`,
      decide: (decision: string) => self('memory.proposal.decide', { ...exact, decision }),
    });
  }
  const [, , rejected, accepted] = drafts;
  ok(await rejected!.decide('rejected'));
  const staysHidden = async () => {
    for (const { path, proposalId } of drafts)
      for (const part of proposalId === accepted!.proposalId ? [] : [{}, { path }]) {
        const answer = await self('memory.proposal.read', { proposalId, ...part });
        expect(answer.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(answer.body)).not.toContain('31 metres');
      }
  };
  ok(await accepted!.decide('accepted'));
  await forget('lake');
  await staysHidden();
  // What the person accepted is a page of its own, which they can forget by itself.
  expect(await read('chart')).toContain('31 metres');
  // A decision that says no is possible, and shows nothing again.
  for (const { decide } of drafts.slice(0, 2)) ok(await decide('rejected'));
  await staysHidden();

  // A later run names the Source that it may not read, in either form of a reference.
  for (const cited of [`source:${source.id}`, reference]) {
    const refused: Any[] = [];
    play(
      () => edit({ path: 'pond.md', content: page('Pond', 'It is deep.', scope, [cited]) }),
      () => finish('The pond.'),
      (result) => {
        refused.push(result);
        return edit({ path: 'pond.md', content: page('Pond', 'It is blue.', scope) });
      },
      () => finish('The pond.')
    );
    const input = { instruction: 'Write about the pond.', sourceIds: [source.id] };
    const result = ok(await call('memory.maintain', input));
    expect(JSON.stringify(refused)).toContain('source_not_available');
    // The same run can still hand in a page that does not come from it.
    expect(result).toMatchObject({ outcome: 'review-required' });
  }
});

it('Personal Memory: publishes on the authority that the person gave, and an edit of times alone is no change', async () => {
  await core.stop();
  const path = join(team.dataRoot, 'users', team.owner.userId, 'config', 'user.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.knowledgeMaintenance = { enabled: true, reviewRequiredPageIds: ['bread'] };
  await writeFile(path, JSON.stringify(config));
  core = await start();
  const before = await read('tea');
  const readTea = (_: Any, request: ModelRequest) => {
    const { pageId } = given(request).pages.find(({ path }: Any) => path === 'tea.md');
    return use('knowledge_page_read', { pageId });
  };
  const created = /^created_at: .*$/m;
  const updated = /^updated_at: .*$/m;

  play(
    readTea,
    () =>
      edit({
        path: 'tea.md',
        content: before.replace(updated, 'updated_at: "2030-01-01T00:00:00.000Z"'),
      }),
    () => finish('Only a time.')
  );
  expect(ok(await call('memory.tell', { content: 'Jasmine it is.' }))).toMatchObject({
    outcome: 'no-change',
  });
  expect(await read('tea')).toBe(before);

  const changed = before
    .replace('jasmine', 'oolong')
    .replace(created, 'created_at: "2020-01-01T00:00:00.000Z"');
  play(
    readTea,
    () => edit({ path: 'tea.md', content: changed }),
    () => finish('Another tea.')
  );
  const result = ok(await call('memory.tell', { content: 'I like oolong more now.' }));
  expect(result).toMatchObject({ outcome: 'published', summary: 'Another tea.' });
  const after = await read('tea');
  expect(after).toContain('My favourite tea is oolong.');
  expect(after.match(created)![0]).toBe(before.match(created)![0]);
  expect(after.match(updated)![0] > before.match(updated)![0]).toBe(true);

  // The authority does not reach what the person forgot.
  const forgotten = ok(
    await self('memory.source.register', { kind: 'document', title: 'Sea', content: 'Salt.' })
  ).source;
  const reference = `source:${forgotten.id}@${forgotten.contentDigest}`;
  const sea = page('Sea', 'It is salty.', { kind: 'user', userId: team.owner.userId }, [reference]);
  const { notebookRevision: baseRevision } = await memory();
  ok(await self('memory.create', { baseRevision, pageId: 'sea', summary: 'Sea', content: sea }));
  await forget('sea');
  let refusal: Any;
  play(
    () => edit({ path: 'ocean.md', content: sea }),
    () => finish('The ocean.'),
    (told) => {
      refusal = told;
      return { text: 'I cannot.' };
    },
    () => ({ text: 'I cannot.' })
  );
  expect(ok(await call('memory.maintain', { instruction: 'Go on.' })).outcome).toBe('failed');
  expect(JSON.stringify(refusal)).toContain('source_not_available');

  // A page that the person protected still waits for them.
  play(
    () => edit({ path: 'bread.md', content: text('Bread', 'I bake rye bread.') }),
    () => finish('The bread.')
  );
  expect(ok(await call('memory.tell', { content: 'I bake rye bread.' }))).toMatchObject({
    outcome: 'review-required',
  });
});
