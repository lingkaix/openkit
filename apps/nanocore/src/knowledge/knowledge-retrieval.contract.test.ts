// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { formatReferenceUri } from '@openkit/protocol';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { page } from '../test-support/workspace-content.js';

/* What a person finds in the notebook of a Workspace, by the promises of docs/core/knowledge.md. */

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

const call = (operation: string, input: object, person: Person = team.owner) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, person.session);

/** Adds one page and returns the notebook after it. */
async function write(id: string, title: string, text: string, change = (bytes: string) => bytes) {
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  const content = change(page(title, text, { kind: 'workspace', workspaceId: team.workspaceId }));
  ok(
    await call('knowledge.notebook.create', {
      baseRevision,
      path: `${id}.md`,
      summary: `Add ${id}`,
      content,
    })
  );
}

const search = async (query: string, input: object = {}, person?: Person) =>
  ok(await call('knowledge.retrieval', { query, ...input }, person));

type Found = { readonly reference: { readonly objectId: string } };
const ids = (pages: readonly Found[]) => pages.map(({ reference }) => reference.objectId);

it('A-STO-48: ranks the pages that answer a query, and names the exact bytes of each', async () => {
  await write('ferry', 'Ferry timetable', 'The ferry to the island leaves at nine.');
  await write('harbour', 'Harbour', 'The harbour master also sells ferry tickets for the island.');
  await write('bread', 'Bread', 'Knead the dough for ten minutes.');
  const found = await search('island ferry');
  expect(ids(found.selected)).toEqual(['ferry', 'harbour']);
  const { pages, notebookRevision } = ok(await call('knowledge.notebook.list', {}));
  for (const { reference, revision, contentDigest } of found.selected) {
    const stored = pages.find(({ id }: { id: string }) => id === reference.objectId);
    expect({ revision, contentDigest }).toEqual({
      revision: notebookRevision,
      contentDigest: stored.contentDigest,
    });
  }
  // Nobody's work asked, so there is nothing that a record could belong to.
  expect(found.retrievalTraceRef).toBeUndefined();

  const first = await search('island ferry', { limit: 1 });
  const second = await search('island ferry', { limit: 1, cursor: first.nextCursor });
  expect(ids([...first.selected, ...second.selected])).toEqual(['ferry', 'harbour']);
  expect(second.nextCursor).toBeNull();

  const prepared = ok(await call('knowledge.context.prepare', { query: 'dough' }));
  expect(prepared).toMatchObject({ outcome: 'prepared', caller: 'app-api' });
  expect(ids(prepared.selected)).toEqual(['bread']);
  expect(ok(await call('knowledge.context.prepare', { query: 'zeppelin' }))).toMatchObject({
    outcome: 'insufficient-evidence',
    selected: [],
  });
});

it('Retrieval And Context: tells why a page is no fact, and nothing more about a sensitive one', async () => {
  const set = (field: string, value: string) => (bytes: string) =>
    bytes.replace(new RegExp(`^${field}: .*$`, 'm'), `${field}: ${JSON.stringify(value)}`);
  await write(
    'lantern-stale',
    'Lantern',
    'Lantern oil is delivered.',
    set('x-openkit-freshness', 'stale')
  );
  await write('lantern-draft', 'Lantern', 'Lantern oil is cheap.', set('status', 'draft'));
  await write(
    'lantern-hidden',
    'Lantern',
    'Lantern code QUARTZ-VAULT-4711.',
    set('x-openkit-sensitivity', 'confidential')
  );
  await write('lantern', 'Lantern', 'Lantern oil is kept in the shed.');
  const found = await search('lantern oil');
  expect(ids(found.selected)).toEqual(['lantern']);
  const reasons = Object.fromEntries(
    found.excluded.map((entry: Found & { reason: string }) => [entry.reference.objectId, entry])
  );
  expect(reasons).toMatchObject({
    'lantern-stale': { reason: 'freshness_expired' },
    'lantern-draft': { reason: 'lower_conformance', eligibilityReason: 'state_not_selected' },
    'lantern-hidden': { reason: 'sensitive_content', contentDigest: null, sourceReferences: [] },
  });
  expect(JSON.stringify(found)).not.toContain('QUARTZ-VAULT-4711');
  expect(ids((await search('lantern oil', { states: ['draft'] })).selected)).toEqual([
    'lantern-draft',
  ]);
  expect(ids((await search('lantern oil', { types: ['Rule'] })).selected)).toEqual([]);
});

it('Scope And Relationships: notebook list, app.search, and retrieval follow one audience and sensitivity rule', async () => {
  const { workspaceId, owner, member, administrator } = team;
  const setField = (field: string, value: string) => (bytes: string) =>
    bytes.replace(new RegExp(`^${field}: .*$`, 'm'), `${field}: ${JSON.stringify(value)}`);
  const cites = (reference: string) => (bytes: string) =>
    bytes.replace('sources: []', `sources: ${JSON.stringify([{ resource: reference }])}`);
  const withGoalScope = (goalId: string) => (bytes: string) =>
    bytes
      .replace(
        /^x-openkit-required-features: .*$/m,
        'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1","openkit.knowledge-goal-scope.v1"]'
      )
      .replace(
        /^x-openkit-scope: .*$/m,
        (line) => `${line}\nx-openkit-goal-id: ${JSON.stringify(goalId)}`
      );

  // Enable 'restricted' sensitivity through the public Scope Knowledge Schema flow.
  const exported = await core.send(
    `/api/app/operations/knowledge.package.export?workspaceId=${workspaceId}`,
    { method: 'POST' },
    owner.session
  );
  expect(exported.status).toBe(200);
  const tar = Buffer.from(await exported.arrayBuffer()).toString('utf8');
  const [, currentSchema] = /\0(schema_version: [^\0]*)/.exec(tar)!;
  const schemaText = currentSchema!.replace('"confidential"]', '"confidential","restricted"]');
  const schemaRequestId = randomUUID();
  const schemaBaseRevision = ok(await call('knowledge.notebook.list', {}))
    .notebookRevision as string;
  const reviewedReport = ok(
    await call('knowledge.schema.preview', {
      requestId: schemaRequestId,
      baseRevision: schemaBaseRevision,
      schemaText,
    })
  );
  ok(
    await core.call(
      'knowledge.schema.apply',
      {
        workspaceId,
        requestId: schemaRequestId,
        baseRevision: schemaBaseRevision,
        schemaText,
        reviewedReport,
      },
      owner.session,
      schemaRequestId
    )
  );

  const { id: threadId } = ok(
    await call('thread.create', { name: 'Talk', visibility: 'workspace' })
  );
  const { source } = ok(
    await call('knowledge.source.register', {
      kind: 'transcript',
      title: 'Notes',
      content: 'The comet returns in spring.',
      originatingThreadId: threadId,
    })
  );
  const sourceRef = `source:${source.id}@${source.contentDigest}`;
  const otherGoal = ok(await call('goal.create', { intent: 'Separate Goal notebook scope' }))
    .goal as {
    goalId: string;
  };

  await write('baseline-open', 'Baseline Open', 'Open baseline note perigeeopen.');
  await write('comet', 'Comet', 'The comet returns in spring cometperigee.', cites(sourceRef));
  const own = await search('comet returns');
  expect(ids(own.selected)).toEqual(['comet']);
  const [{ reference, contentDigest }] = own.selected;
  // A page that only cites the closed page is closed as well.
  await write(
    'comet-summary',
    'Comet summary',
    'A comet returns cometsummaryonly.',
    cites(formatReferenceUri(reference, contentDigest))
  );
  expect(ids((await search('comet returns')).selected).sort()).toEqual(['comet', 'comet-summary']);

  // Goal-scoped page, masked page, and sensitive pages (open and closed-origin, confidential and restricted).
  await write(
    'goal-scoped-note',
    'Goal Scoped Note',
    'Goal-only note heliospheregoal.',
    withGoalScope(otherGoal.goalId)
  );
  await write('masked-note', 'Masked Note', 'Withdrawn note eclipsemasked.');
  await write(
    'open-confidential',
    'Open Confidential',
    'Open confidential note nebulaopenconf.',
    setField('x-openkit-sensitivity', 'confidential')
  );
  await write(
    'open-restricted',
    'Open Restricted',
    'Open restricted note quasaropenrestr.',
    setField('x-openkit-sensitivity', 'restricted')
  );
  await write(
    'closed-confidential',
    'Closed Confidential',
    'Closed confidential note pulsarcrossconf.',
    (bytes) => setField('x-openkit-sensitivity', 'confidential')(cites(sourceRef)(bytes))
  );
  await write(
    'closed-restricted',
    'Closed Restricted',
    'Closed restricted note magnetarcrossrestr.',
    (bytes) => setField('x-openkit-sensitivity', 'restricted')(cites(sourceRef)(bytes))
  );

  // Mask the masked page through the public confirmation flow, then restrict the origin thread.
  const { notebookRevision: maskBase } = ok(await call('knowledge.notebook.list', {}));
  const maskInput = {
    pageId: 'masked-note',
    baseRevision: maskBase,
    reason: 'Withdrawn from notebook.',
  };
  const challenge = await call('knowledge.notebook.mask', maskInput, administrator);
  expect(challenge.status).toBe(409);
  ok(
    await call(
      'knowledge.notebook.mask',
      { ...maskInput, confirmationDigest: challenge.body.details.confirmationDigest },
      administrator
    )
  );
  await restrictThread(core, workspaceId, owner, { target: threadId, readers: [owner] });

  const listIdsAndTitles = async (person: Person, targetWorkspaceId = workspaceId) => {
    const { pages } = ok(
      await core.call('knowledge.notebook.list', { workspaceId: targetWorkspaceId }, person.session)
    ) as {
      pages: Array<{ id: string; content: string }>;
    };
    const titleOf = (id: string, content: string) => {
      const match = /^title: (".*")$/m.exec(content);
      return match ? (JSON.parse(match[1]!) as string) : id;
    };
    return new Map(pages.map(({ id, content }) => [id, titleOf(id, content)]));
  };
  const appSearchKnowledge = async (
    query: string,
    person: Person,
    targetWorkspaceId = workspaceId
  ) => {
    const reply = ok(await core.call('app.search', { query }, person.session)) as {
      items: Array<{ kind: string; id: string; title: string; workspaceId?: string }>;
      truncated?: boolean;
    };
    const knowledgeItems = reply.items.filter((entry) => entry.kind === 'knowledge');
    for (const entry of knowledgeItems) {
      expect(entry.workspaceId, `app.search workspaceId for ${query}/${entry.id}`).toBe(
        targetWorkspaceId
      );
    }
    return {
      items: knowledgeItems,
      truncated: reply.truncated,
    };
  };

  const ownerList = await listIdsAndTitles(owner);
  const memberList = await listIdsAndTitles(member);

  // Existing retrieval checks for closed-origin + citing pages and pinned exclusion.
  const other = await search('comet returns', {}, member);
  expect({ selected: other.selected, excluded: other.excluded }).toEqual({
    selected: [],
    excluded: [],
  });
  const pinned = await search('comet', { pinnedReferences: [reference] }, member);
  expect(pinned.excluded).toMatchObject([
    { reason: 'policy_excluded', contentDigest: null, sourceReferences: [] },
  ]);
  expect(ids((await search('comet returns')).selected).sort()).toEqual(['comet', 'comet-summary']);

  const cases: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly word: string;
    readonly owner: {
      readonly listed: boolean;
      readonly retrieval: 'selected' | 'sensitive' | 'absent';
    };
    readonly member: {
      readonly listed: boolean;
      readonly retrieval: 'selected' | 'sensitive' | 'absent';
    };
  }> = [
    {
      id: 'baseline-open',
      title: 'Baseline Open',
      word: 'perigeeopen',
      owner: { listed: true, retrieval: 'selected' },
      member: { listed: true, retrieval: 'selected' },
    },
    {
      id: 'comet',
      title: 'Comet',
      word: 'cometperigee',
      owner: { listed: true, retrieval: 'selected' },
      member: { listed: false, retrieval: 'absent' },
    },
    {
      id: 'comet-summary',
      title: 'Comet summary',
      word: 'cometsummaryonly',
      owner: { listed: true, retrieval: 'selected' },
      member: { listed: false, retrieval: 'absent' },
    },
    {
      id: 'goal-scoped-note',
      title: 'Goal Scoped Note',
      word: 'heliospheregoal',
      owner: { listed: false, retrieval: 'absent' },
      member: { listed: false, retrieval: 'absent' },
    },
    {
      id: 'masked-note',
      title: 'Masked Note',
      word: 'eclipsemasked',
      owner: { listed: false, retrieval: 'absent' },
      member: { listed: false, retrieval: 'absent' },
    },
    {
      id: 'open-confidential',
      title: 'Open Confidential',
      word: 'nebulaopenconf',
      owner: { listed: true, retrieval: 'sensitive' },
      member: { listed: true, retrieval: 'sensitive' },
    },
    {
      id: 'open-restricted',
      title: 'Open Restricted',
      word: 'quasaropenrestr',
      owner: { listed: true, retrieval: 'sensitive' },
      member: { listed: true, retrieval: 'sensitive' },
    },
    {
      id: 'closed-confidential',
      title: 'Closed Confidential',
      word: 'pulsarcrossconf',
      owner: { listed: true, retrieval: 'sensitive' },
      member: { listed: false, retrieval: 'absent' },
    },
    {
      id: 'closed-restricted',
      title: 'Closed Restricted',
      word: 'magnetarcrossrestr',
      owner: { listed: true, retrieval: 'sensitive' },
      member: { listed: false, retrieval: 'absent' },
    },
  ];

  for (const entry of cases) {
    for (const [role, person, visibleMap, expected] of [
      ['owner', owner, ownerList, entry.owner],
      ['member', member, memberList, entry.member],
    ] as const) {
      expect(visibleMap.has(entry.id), `${role} list ${entry.id}`).toBe(expected.listed);
      const foundSearch = await appSearchKnowledge(entry.word, person);
      expect(foundSearch.truncated, `${role} app.search truncated ${entry.id}`).toBeUndefined();
      if (expected.listed) {
        expect(foundSearch.items, `${role} app.search ${entry.id}`).toEqual([
          { kind: 'knowledge', id: entry.id, title: entry.title, workspaceId },
        ]);
        expect(visibleMap.get(entry.id), `${role} list title ${entry.id}`).toBe(entry.title);
      } else {
        expect(foundSearch.items, `${role} app.search ${entry.id}`).toEqual([]);
      }

      const retrieved = await search(entry.word, {}, person);
      if (expected.retrieval === 'selected') {
        expect(ids(retrieved.selected), `${role} retrieval selected ${entry.id}`).toEqual([
          entry.id,
        ]);
        expect(retrieved.excluded, `${role} retrieval excluded ${entry.id}`).toEqual([]);
      } else if (expected.retrieval === 'sensitive') {
        expect(retrieved.selected, `${role} retrieval selected ${entry.id}`).toEqual([]);
        expect(retrieved.excluded, `${role} retrieval excluded ${entry.id}`).toMatchObject([
          {
            reference: { objectId: entry.id },
            reason: 'sensitive_content',
            contentDigest: null,
            sourceReferences: [],
          },
        ]);
        expect(JSON.stringify(retrieved)).not.toContain(entry.word);
      } else {
        expect(
          { selected: retrieved.selected, excluded: retrieved.excluded },
          `${role} retrieval absent ${entry.id}`
        ).toEqual({ selected: [], excluded: [] });
      }
    }
  }

  // Count and truncated flag in an isolated Workspace: 2 closed-origin + 1 Goal-scoped + 1 masked
  // sorted before 50 open pages so hidden pages cannot consume member slots or flip truncated.
  const capWorkspaceId = ok(
    await core.call('workspace.create', { name: 'Search Cap Scope' }, owner.session)
  ).id as string;
  await joinWorkspace(core, capWorkspaceId, owner, member);
  await joinWorkspace(core, capWorkspaceId, owner, administrator);
  const capCall = (operation: string, input: object, person: Person = owner) =>
    core.call(operation, { workspaceId: capWorkspaceId, ...input }, person.session);

  const { id: capThreadId } = ok(
    await capCall('thread.create', { name: 'Cap Talk', visibility: 'workspace' })
  );
  const { source: capSource } = ok(
    await capCall('knowledge.source.register', {
      kind: 'transcript',
      title: 'Cap Notes',
      content: 'Cap origin transcript.',
      originatingThreadId: capThreadId,
    })
  );
  const capSourceRef = `source:${capSource.id}@${capSource.contentDigest}`;
  const capGoal = ok(await capCall('goal.create', { intent: 'Cap Goal Scope' })).goal as {
    goalId: string;
  };
  const capWord = 'solsticecapword';
  const capChanges: Array<{ path: string; content: string }> = [
    {
      path: 'aaa-cap-closed-00.md',
      content: cites(capSourceRef)(
        page('Cap Closed 00', `Closed cap entry ${capWord} 00.`, {
          kind: 'workspace',
          workspaceId: capWorkspaceId,
        })
      ),
    },
    {
      path: 'aaa-cap-closed-01.md',
      content: cites(capSourceRef)(
        page('Cap Closed 01', `Closed cap entry ${capWord} 01.`, {
          kind: 'workspace',
          workspaceId: capWorkspaceId,
        })
      ),
    },
    {
      path: 'aaa-cap-goal-00.md',
      content: withGoalScope(capGoal.goalId)(
        page('Cap Goal 00', `Goal cap entry ${capWord} 00.`, {
          kind: 'workspace',
          workspaceId: capWorkspaceId,
        })
      ),
    },
    {
      path: 'aaa-cap-masked-00.md',
      content: page('Cap Masked 00', `Masked cap entry ${capWord} 00.`, {
        kind: 'workspace',
        workspaceId: capWorkspaceId,
      }),
    },
  ];
  for (let i = 0; i < 50; i += 1) {
    const suffix = String(i).padStart(2, '0');
    capChanges.push({
      path: `zzz-cap-open-${suffix}.md`,
      content: page(`Cap Open ${suffix}`, `Open cap entry ${capWord} ${suffix}.`, {
        kind: 'workspace',
        workspaceId: capWorkspaceId,
      }),
    });
  }
  const capBaseRevision = ok(await capCall('knowledge.notebook.list', {}))
    .notebookRevision as string;
  const capRequestId = randomUUID();
  ok(
    await core.call(
      'knowledge.notebook.update',
      {
        workspaceId: capWorkspaceId,
        requestId: capRequestId,
        baseRevision: capBaseRevision,
        summary: 'Seed search cap boundary pages',
        changes: capChanges,
      },
      owner.session,
      capRequestId
    )
  );
  const { notebookRevision: capMaskBase } = ok(await capCall('knowledge.notebook.list', {}));
  const capMaskInput = {
    pageId: 'aaa-cap-masked-00',
    baseRevision: capMaskBase,
    reason: 'Withdrawn from cap notebook.',
  };
  const capMaskChallenge = await capCall('knowledge.notebook.mask', capMaskInput, administrator);
  expect(capMaskChallenge.status).toBe(409);
  ok(
    await capCall(
      'knowledge.notebook.mask',
      {
        ...capMaskInput,
        confirmationDigest: capMaskChallenge.body.details.confirmationDigest,
      },
      administrator
    )
  );
  await restrictThread(core, capWorkspaceId, owner, { target: capThreadId, readers: [owner] });

  const ownerCapList = await listIdsAndTitles(owner, capWorkspaceId);
  const memberCapList = await listIdsAndTitles(member, capWorkspaceId);
  const expectedOpenCapIds = Array.from(
    { length: 50 },
    (_, index) => `zzz-cap-open-${String(index).padStart(2, '0')}`
  );
  const expectedOwnerCapIds = new Set([
    'aaa-cap-closed-00',
    'aaa-cap-closed-01',
    ...expectedOpenCapIds,
  ]);
  for (const hiddenId of ['aaa-cap-goal-00', 'aaa-cap-masked-00']) {
    expect(ownerCapList.has(hiddenId)).toBe(false);
    expect(memberCapList.has(hiddenId)).toBe(false);
  }
  for (const closedId of ['aaa-cap-closed-00', 'aaa-cap-closed-01']) {
    expect(ownerCapList.has(closedId)).toBe(true);
    expect(memberCapList.has(closedId)).toBe(false);
  }

  const ownerCapSearch = await appSearchKnowledge(capWord, owner, capWorkspaceId);
  expect(ownerCapSearch.items).toHaveLength(50);
  expect(ownerCapSearch.truncated).toBe(true);
  const ownerCapReturnedIds = ownerCapSearch.items.map(({ id }) => id);
  expect(new Set(ownerCapReturnedIds).size).toBe(50);
  for (const item of ownerCapSearch.items) {
    expect(expectedOwnerCapIds.has(item.id)).toBe(true);
    expect(ownerCapList.get(item.id)).toBe(item.title);
  }

  const memberCapSearch = await appSearchKnowledge(capWord, member, capWorkspaceId);
  expect(memberCapSearch.items).toHaveLength(50);
  expect(memberCapSearch.truncated).toBeUndefined();
  const memberCapReturnedIds = memberCapSearch.items.map(({ id }) => id);
  expect(new Set(memberCapReturnedIds).size).toBe(50);
  for (const item of memberCapSearch.items) {
    expect(memberCapList.get(item.id)).toBe(item.title);
  }
  expect([...memberCapReturnedIds].sort()).toEqual([...expectedOpenCapIds].sort());
});

it('A-STO-48: the index is derived: without it, the same question has the same answer', async () => {
  const before = await search('island ferry');
  await core.stop();
  const indexes = join(core.dataRoot, 'workspaces', team.workspaceId, 'indexes', 'retrieval');
  expect(existsSync(indexes) && readdirSync(indexes).length > 0).toBe(true);
  const { rm } = await import('node:fs/promises');
  await rm(indexes, { recursive: true });
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  expect((await search('island ferry')).selected).toEqual(before.selected);
});

it('A-STO-48: a damaged index pointer is rebuilt, and the same question has the same answer', async () => {
  const before = await search('island ferry');
  await core.stop();
  const indexes = join(core.dataRoot, 'workspaces', team.workspaceId, 'indexes', 'retrieval');
  const { writeFile } = await import('node:fs/promises');
  let damaged = 0;
  for (const name of readdirSync(indexes)) {
    const current = join(indexes, name, 'CURRENT');
    if (!existsSync(current)) continue;
    await writeFile(current, 'corrupt');
    damaged += 1;
  }
  expect(damaged).toBeGreaterThan(0);
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  expect((await search('island ferry')).selected).toEqual(before.selected);
});

it('refuses a person who is no member, a foreign cursor and Knowledge of the server', async () => {
  expect(await call('knowledge.retrieval', { query: 'ferry' }, team.outsider)).toMatchObject({
    status: 403,
  });
  expect(await call('knowledge.retrieval', { query: 'ferry', cursor: 'abc' })).toMatchObject({
    status: 400,
  });
  // A structurally valid cursor issued by a different Workspace must also be refused by owner check.
  const otherWorkspaceId = ok(
    await core.call('workspace.create', { name: 'Other cursor workspace' }, team.owner.session)
  ).id as string;
  for (const [id, title, body] of [
    ['other-ferry-a', 'Other Ferry A', 'The other ferry crosses the bay at eight.'],
    ['other-ferry-b', 'Other Ferry B', 'Another ferry crosses the bay at ten.'],
  ] as const) {
    const { notebookRevision: baseRevision } = ok(
      await core.call(
        'knowledge.notebook.list',
        { workspaceId: otherWorkspaceId },
        team.owner.session
      )
    );
    ok(
      await core.call(
        'knowledge.notebook.create',
        {
          workspaceId: otherWorkspaceId,
          baseRevision,
          path: `${id}.md`,
          summary: `Add ${id}`,
          content: page(title, body, { kind: 'workspace', workspaceId: otherWorkspaceId }),
        },
        team.owner.session
      )
    );
  }
  const otherPage = ok(
    await core.call(
      'knowledge.retrieval',
      { workspaceId: otherWorkspaceId, query: 'ferry', limit: 1 },
      team.owner.session
    )
  );
  expect(typeof otherPage.nextCursor).toBe('string');
  expect(
    await call('knowledge.retrieval', { query: 'ferry', cursor: otherPage.nextCursor })
  ).toMatchObject({ status: 400 });
  expect(
    await call('knowledge.retrieval', { query: 'ferry', sourceScope: 'server' })
  ).toMatchObject({ status: 403 });
});

it('pages many matching results without gaps or repeats and omits pages withdrawn between pages', async () => {
  const { id: restrictedThreadId } = ok(
    await call('thread.create', { name: 'Cedar notes', visibility: 'workspace' })
  );
  const { source: cedarSource } = ok(
    await call('knowledge.source.register', {
      kind: 'transcript',
      title: 'Cedar transcript',
      content: 'Cedar archive inventory record.',
      originatingThreadId: restrictedThreadId,
    })
  );
  const citesCedar = (bytes: string) =>
    bytes.replace(
      'sources: []',
      `sources: ${JSON.stringify([{ resource: `source:${cedarSource.id}@${cedarSource.contentDigest}` }])}`
    );

  // Create 20 open pages (6 high-relevance pages first, 14 lower-relevance pages after) plus 5
  // lower-relevance pages citing the thread so we can page across 25 matches and withdraw tail
  // pages between pages 1 and 2 without inverting the keyset score boundary.
  const expectedAll: string[] = [];
  for (let i = 0; i < 20; i++) {
    const id = `cedar-open-${String(i).padStart(2, '0')}`;
    expectedAll.push(id);
    const body =
      i < 6
        ? `Cedar archive cedar archive cedar archive priority cedar archive note ${i}.`
        : `Cedar archive baseline record number ${i} with ordinary filler words for length.`;
    await write(id, `Cedar Open ${i}`, body);
  }
  const citedIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const id = `cedar-cited-${String(i).padStart(2, '0')}`;
    expectedAll.push(id);
    citedIds.push(id);
    await write(
      id,
      `Cedar Cited ${i}`,
      `Cedar archive baseline record citing ${i} with ordinary filler words for length.`,
      citesCedar
    );
  }

  // Page through all 25 matches in pages of 6: zero gaps, zero repeats.
  const pagedOwner: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 10; guard++) {
    const reply = await search(
      'cedar archive',
      cursor ? { limit: 6, cursor } : { limit: 6 },
      team.owner
    );
    pagedOwner.push(...ids(reply.selected));
    cursor = reply.nextCursor;
    if (cursor === null) break;
  }
  expect(cursor).toBeNull();
  expect(pagedOwner).toHaveLength(25);
  expect(new Set(pagedOwner).size).toBe(25);
  expect([...pagedOwner].sort()).toEqual([...expectedAll].sort());

  // Now member starts paging with limit 6; between page 1 and page 2, one remaining open page is
  // masked and the thread behind the 5 cited pages is restricted to owner only.
  const page1 = await search('cedar archive', { limit: 6 }, team.member);
  expect(page1.selected).toHaveLength(6);
  expect(page1.nextCursor).not.toBeNull();
  const seenBeforeWithdrawal = new Set(ids(page1.selected));
  const maskTarget = expectedAll.find(
    (id) => id.startsWith('cedar-open-') && !seenBeforeWithdrawal.has(id)
  )!;
  expect(maskTarget).toBeDefined();

  const { notebookRevision } = ok(await call('knowledge.notebook.list', {}));
  const maskInput = {
    pageId: maskTarget,
    baseRevision: notebookRevision,
    reason: 'Withdrawn between pages.',
  };
  const maskChallenge = await call('knowledge.notebook.mask', maskInput, team.administrator);
  expect(maskChallenge.status).toBe(409);
  ok(
    await call(
      'knowledge.notebook.mask',
      { ...maskInput, confirmationDigest: maskChallenge.body.details.confirmationDigest },
      team.administrator
    )
  );
  await restrictThread(core, team.workspaceId, team.owner, {
    target: restrictedThreadId,
    readers: [team.owner],
  });

  // Member finishes paging from page 1's cursor: zero repeats, neither masked nor closed pages appear,
  // and every still-open remaining page appears once.
  const memberAll = [...ids(page1.selected)];
  let nextCursor: string | null = page1.nextCursor;
  for (let guard = 0; guard < 10 && nextCursor !== null; guard++) {
    const reply = await search('cedar archive', { limit: 6, cursor: nextCursor }, team.member);
    memberAll.push(...ids(reply.selected));
    nextCursor = reply.nextCursor;
  }
  expect(nextCursor).toBeNull();
  expect(new Set(memberAll).size).toBe(memberAll.length);
  expect(memberAll).not.toContain(maskTarget);
  for (const closedId of citedIds) {
    if (!seenBeforeWithdrawal.has(closedId)) expect(memberAll).not.toContain(closedId);
  }
  const expectedRemainingOpen = expectedAll.filter(
    (id) => id !== maskTarget && !citedIds.includes(id)
  );
  for (const openId of expectedRemainingOpen) {
    expect(memberAll).toContain(openId);
  }

  // Owner still sees all 24 unmasked pages (20 - 1 masked + 5 restricted-to-owner).
  const ownerAfter: string[] = [];
  let ownerCursor: string | null = null;
  for (let guard = 0; guard < 5; guard++) {
    const reply = await search(
      'cedar archive',
      ownerCursor ? { limit: 20, cursor: ownerCursor } : { limit: 20 },
      team.owner
    );
    ownerAfter.push(...ids(reply.selected));
    ownerCursor = reply.nextCursor;
    if (ownerCursor === null) break;
  }
  expect(ownerCursor).toBeNull();
  expect(ownerAfter).toHaveLength(24);
  expect(new Set(ownerAfter).size).toBe(24);
  expect(ownerAfter).not.toContain(maskTarget);
  for (const closedId of citedIds) expect(ownerAfter).toContain(closedId);
});

it('fails closed identically for one unreadable page and among many pages', async () => {
  const { execFileSync } = await import('node:child_process');
  for (const totalPages of [1, 5]) {
    const wsId = ok(
      await core.call('workspace.create', { name: `Damaged ${totalPages}` }, team.owner.session)
    ).id as string;
    for (let i = 0; i < totalPages; i++) {
      const { notebookRevision: baseRevision } = ok(
        await core.call('knowledge.notebook.list', { workspaceId: wsId }, team.owner.session)
      );
      ok(
        await core.call(
          'knowledge.notebook.create',
          {
            workspaceId: wsId,
            baseRevision,
            path: `item-${i}.md`,
            summary: `Add item ${i}`,
            content: page(`Item ${i}`, `Quartz marker ${i}.`, {
              kind: 'workspace',
              workspaceId: wsId,
            }),
          },
          team.owner.session
        )
      );
    }
    const { notebookRevision } = ok(
      await core.call('knowledge.notebook.list', { workspaceId: wsId }, team.owner.session)
    );
    const repoPath = join(core.dataRoot, 'workspaces', wsId, 'knowledge', 'notebook.git');
    const blobOid = execFileSync(
      'git',
      [`--git-dir=${repoPath}`, 'rev-parse', `${notebookRevision}:pages/item-0.md`],
      { encoding: 'utf8' }
    ).trim();
    unlinkSync(join(repoPath, 'objects', blobOid.slice(0, 2), blobOid.slice(2)));

    const reply = await core.call(
      'knowledge.retrieval',
      { workspaceId: wsId, query: 'quartz marker' },
      team.owner.session
    );
    expect(reply.status).toBe(503);
    expect(reply.body).toMatchObject({ code: 'recovery_required' });
  }
});

it('reports policy_excluded for every pinned closed page regardless of sensitivity', async () => {
  const { owner, member } = team;
  const wsId = ok(await core.call('workspace.create', { name: 'Closed Pins' }, owner.session))
    .id as string;
  await joinWorkspace(core, wsId, owner, member);

  const wsCall = (operation: string, input: object, person: Person = owner) =>
    core.call(operation, { workspaceId: wsId, ...input }, person.session);

  const { id: threadId } = ok(
    await wsCall('thread.create', { name: 'Restricted Notes', visibility: 'workspace' })
  );
  const { source } = ok(
    await wsCall('knowledge.source.register', {
      kind: 'transcript',
      title: 'Origin Notes',
      content: 'Restricted origin fact.',
      originatingThreadId: threadId,
    })
  );
  const sourceRef = `source:${source.id}@${source.contentDigest}`;
  const addPage = async (id: string, title: string, sensitivity: 'normal' | 'confidential') => {
    const { notebookRevision: baseRevision } = ok(await wsCall('knowledge.notebook.list', {}));
    const bytes = page(title, `Fact for ${id}.`, { kind: 'workspace', workspaceId: wsId })
      .replace('sources: []', `sources: ${JSON.stringify([{ resource: sourceRef }])}`)
      .replace(
        /^x-openkit-sensitivity: .*$/m,
        `x-openkit-sensitivity: ${JSON.stringify(sensitivity)}`
      );
    ok(
      await wsCall('knowledge.notebook.create', {
        baseRevision,
        path: `${id}.md`,
        summary: `Add ${id}`,
        content: bytes,
      })
    );
  };

  await addPage('closed-normal', 'Closed Normal', 'normal');
  await addPage('closed-sensitive', 'Closed Sensitive', 'confidential');

  const ownerNormal = ok(await wsCall('knowledge.retrieval', { query: 'closed-normal' }));
  const scopeId = ownerNormal.selected[0].reference.scopeId as string;
  await restrictThread(core, wsId, owner, { target: threadId, readers: [owner] });

  const memberPinned = ok(
    await wsCall(
      'knowledge.retrieval',
      {
        query: 'restricted',
        pinnedReferences: [
          { scopeId, objectId: 'closed-normal' },
          { scopeId, objectId: 'closed-sensitive' },
        ],
      },
      member
    )
  );
  expect(memberPinned.selected).toEqual([]);
  expect(memberPinned.excluded).toEqual([
    expect.objectContaining({
      reference: { scopeId, objectId: 'closed-normal' },
      reason: 'policy_excluded',
      contentDigest: null,
      sourceReferences: [],
    }),
    expect.objectContaining({
      reference: { scopeId, objectId: 'closed-sensitive' },
      reason: 'policy_excluded',
      contentDigest: null,
      sourceReferences: [],
    }),
  ]);

  // An authorized reader for whom the page is open still sees sensitive_content.
  const ownerPinned = ok(
    await wsCall(
      'knowledge.retrieval',
      {
        query: 'restricted',
        pinnedReferences: [{ scopeId, objectId: 'closed-sensitive' }],
      },
      owner
    )
  );
  expect(ownerPinned.excluded).toEqual([
    expect.objectContaining({
      reference: { scopeId, objectId: 'closed-sensitive' },
      reason: 'sensitive_content',
      contentDigest: null,
      sourceReferences: [],
    }),
  ]);
});
