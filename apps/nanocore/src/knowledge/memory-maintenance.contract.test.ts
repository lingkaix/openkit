// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import {
  arrangeConversationPolicy,
  arrangePersonRestriction,
} from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  readStandingConfig,
  runningCore,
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
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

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
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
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

/** Forgets one page directly through the two-step cascade confirmation contract. */
async function forget(pageId: string) {
  const { notebookRevision: baseRevision } = await memory();
  const preview = await self('memory.forget', { pageId, baseRevision });
  expect(preview.status).toBe(409);
  expect(preview.body.code).toBe('cascade_confirmation_required');
  const confirmationDigest = preview.body.details.confirmationDigest as string;
  ok(await self('memory.forget', { pageId, baseRevision, confirmationDigest }));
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
        .replace('status: "stable"', 'status: "draft"')
        .replace('sources: []', `sources: [{"resource": "${task.information.reference}"}]`);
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
  const { candidateRevision } = proposal;
  const decision = { proposalId, candidateRevision };
  const accepted = { ...decision, decision: 'accepted' };
  ok(await self('memory.proposal.decide', accepted));
  const tea = await read('tea');
  expect(tea).toContain('My favourite tea is jasmine.');
  expect(tea).toMatch(/^status: "?stable"?$/m);
  const generatedAt = /\bat:\s*"?([^"\n,}]+)"?/m.exec(tea)![1]!;
  expect(generatedAt >= began).toBe(true);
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
    const { candidateRevision } = ok(shown);
    const exact = { proposalId, candidateRevision };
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
  // A person who saw a draft before cannot publish it now, with or without a named Source.
  for (const { path, decide } of drafts.slice(0, 2)) {
    const refused = await decide('accepted');
    expect([path, refused.status >= 400]).toEqual([path, true]);
    expect(JSON.stringify(refused.body)).not.toContain('31 metres');
  }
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
  core = await start();
  const key = {
    scopeKind: 'user' as const,
    ownerId: team.owner.userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };
  const owner = await openSession(core, 'owner');
  const current = await readStandingConfig(core, team.administrator.session, key);
  await applyStandingConfig(
    core,
    owner.session,
    key,
    {
      ...(current.document ?? { schemaVersion: 1, workspaces: [] }),
      knowledgeMaintenance: { enabled: true, reviewRequiredPageIds: ['bread'] },
    },
    current,
    'Publish personal Memory maintenance authority.'
  );
  const before = await read('tea');
  const readTea = (_: Any, request: ModelRequest) => {
    const { pageId } = given(request).pages.find(({ path }: Any) => path === 'tea.md');
    return use('knowledge_page_read', { pageId });
  };
  const generatedAtLine = /(\bat:\s*)"?[^"\n,}]+"?/m;

  play(
    readTea,
    () =>
      edit({
        path: 'tea.md',
        content: before.replace(generatedAtLine, '$1"2099-01-01T00:00:00.000Z"'),
      }),
    () => finish('Only a time.')
  );
  expect(ok(await call('memory.tell', { content: 'Jasmine it is.' }))).toMatchObject({
    outcome: 'no-change',
  });
  expect(await read('tea')).toBe(before);

  const changed = before
    .replace('jasmine', 'oolong')
    .replace(generatedAtLine, '$1"2020-01-01T00:00:00.000Z"');
  play(
    readTea,
    () => edit({ path: 'tea.md', content: changed }),
    () => finish('Another tea.')
  );
  const result = ok(await call('memory.tell', { content: 'I like oolong more now.' }));
  expect(result).toMatchObject({ outcome: 'published', summary: 'Another tea.' });
  const after = await read('tea');
  expect(after).toContain('My favourite tea is oolong.');
  expect(after.match(generatedAtLine)![0] > before.match(generatedAtLine)![0]).toBe(true);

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

it('A-KNW-20, A-POL-104: isolates calling and personal Workspaces and enforces real Policy and Thread restrictions', async () => {
  await core.stop();
  const isolatedRoot = await copyRoot(team.dataRoot);
  let isolated: Core | undefined;
  try {
    isolated = await startCore({ dataRoot: isolatedRoot, mode: 'server', identified: true });
    const callIn = (
      workspaceId: string,
      operation: string,
      input: object,
      person: Person = team.owner
    ) => isolated!.call(operation, { workspaceId, ...input }, person.session);
    const selfIsolated = (operation: string, input: object, person: Person = team.owner) =>
      isolated!.call(operation, input as Readonly<Record<string, unknown>>, person.session);
    const personalOf = async (person: Person): Promise<string> => {
      const { items } = ok(await selfIsolated('workspace.list', {}, person));
      return items.find(({ workspace }: Any) => workspace.kind === 'personal').workspace.id;
    };

    const ownerPersonal = await personalOf(team.owner);
    const outsiderPersonal = await personalOf(team.outsider);

    // Outsider with a private Thread in their own personal Workspace cannot call Memory via team.workspaceId.
    ok(await callIn(outsiderPersonal, 'thread.create', { name: 'Outsider' }, team.outsider));
    provider.requests.length = 0;
    const outsiderRefusal = await callIn(
      team.workspaceId,
      'memory.maintain',
      { instruction: 'Outsider attempt.' },
      team.outsider
    );
    expect(outsiderRefusal.status).toBe(403);
    expect(provider.requests).toHaveLength(0);

    // Calling directly from the person's own personal Workspace succeeds (callingWorkspaceId === personalWorkspaceId).
    ok(await callIn(ownerPersonal, 'thread.create', { name: 'Personal Mine' }, team.owner));
    play(() => finish('Personal workspace direct maintain.'));
    expect(
      ok(await callIn(ownerPersonal, 'memory.maintain', { instruction: 'Direct personal.' }))
    ).toMatchObject({ outcome: 'no-change' });

    // Real Workspace Thread restriction stays enforced alongside Memory maintenance in the same Workspace.
    const restrictedSharedThreadId = await restrictThread(isolated, team.workspaceId, team.owner, {
      readers: [team.member],
    });
    expect(
      (
        await callIn(
          team.workspaceId,
          'thread.read',
          { threadId: restrictedSharedThreadId },
          team.administrator
        )
      ).status
    ).toBe(404);
    play(() => finish('Owner still allowed with restricted shared Thread present.'));
    expect(
      ok(await callIn(team.workspaceId, 'memory.maintain', { instruction: 'Owner unaffected.' }))
    ).toMatchObject({ outcome: 'no-change' });

    // Member succeeds before restriction, then is denied when Server Policy prohibits turn.run for them.
    ok(await callIn(team.workspaceId, 'thread.create', { name: 'Member Mine' }, team.member));
    play(() => finish('Member maintain before restriction.'));
    expect(
      ok(
        await callIn(
          team.workspaceId,
          'memory.maintain',
          { instruction: 'Before restriction.' },
          team.member
        )
      )
    ).toMatchObject({ outcome: 'no-change' });

    await isolated.stop();
    await arrangePersonRestriction(isolatedRoot, team.administrator.userId, team.member.userId, [
      'turn.run',
    ]);
    isolated = await startCore({ dataRoot: isolatedRoot, mode: 'server', identified: true });

    provider.requests.length = 0;
    expect(
      (
        await callIn(
          team.workspaceId,
          'memory.maintain',
          { instruction: 'After turn.run restriction.' },
          team.member
        )
      ).status
    ).toBe(403);
    expect(provider.requests).toHaveLength(0);
    // Non-Turn user operations remain available to that member, and unrestricted owner still succeeds.
    expect((await selfIsolated('memory.list', {}, team.member)).status).toBe(200);
    play(() => finish('Owner still allowed after member restriction.'));
    expect(
      ok(await callIn(team.workspaceId, 'memory.maintain', { instruction: 'Owner still ok.' }))
    ).toMatchObject({ outcome: 'no-change' });
  } finally {
    await isolated?.stop().catch(() => {});
    await rm(isolatedRoot, { recursive: true, force: true });
    core = await start();
  }
});

it('A-POL-104: fails closed on missing personal Workspace Policy evidence while keeping non-Thread user operations working', async () => {
  await core.stop();
  const isolatedRoot = await copyRoot(team.dataRoot);
  let isolated: Core | undefined;
  try {
    isolated = await startCore({ dataRoot: isolatedRoot, mode: 'server', identified: true });
    const { items } = ok(await isolated.call('workspace.list', {}, team.owner.session));
    const ownerPersonal = items.find(({ workspace }: Any) => workspace.kind === 'personal')
      .workspace.id as string;
    await isolated.stop();

    // Fault injection after valid setup: remove the personal Workspace DB so its Policy cannot be opened.
    const personalDb = workspaceGenerationPath(
      join(isolatedRoot, 'workspaces', ownerPersonal),
      ownerPersonal,
      1
    );
    await rm(personalDb, { force: true });
    await rm(`${personalDb}-wal`, { force: true });
    await rm(`${personalDb}-shm`, { force: true });

    isolated = await startCore({ dataRoot: isolatedRoot, mode: 'server', identified: true });
    provider.requests.length = 0;
    const missingPolicy = await isolated.call(
      'memory.maintain',
      { workspaceId: team.workspaceId, instruction: 'Should fail closed.' },
      team.owner.session
    );
    expect(missingPolicy).toMatchObject({
      status: 409,
      body: { code: 'recovery_required' },
    });
    expect(provider.requests).toHaveLength(0);

    // User-scoped operations that need no Thread continue to work without opening the personal Workspace.
    const listedMemory = ok(await isolated.call('memory.list', {}, team.owner.session));
    expect((await isolated.call('caller.read', {}, team.owner.session)).status).toBe(200);

    // A Thread-gated Memory write (memory.create) that does not itself open the personal Workspace DB must still fail closed at operation admission when personal Workspace Policy evidence is missing.
    const missingPolicyCreate = await isolated.call(
      'memory.create',
      {
        baseRevision: listedMemory.notebookRevision,
        pageId: 'blocked-by-missing-policy',
        summary: 'Should fail closed on missing personal Workspace Policy.',
        content: page('Blocked', 'Must not publish without personal Workspace Policy.', {
          kind: 'user',
          userId: team.owner.userId,
        }),
      },
      team.owner.session
    );
    expect(missingPolicyCreate).toMatchObject({
      status: 409,
      body: { code: 'recovery_required' },
    });
  } finally {
    await isolated?.stop().catch(() => {});
    await rm(isolatedRoot, { recursive: true, force: true });
    core = await start();
  }
});
