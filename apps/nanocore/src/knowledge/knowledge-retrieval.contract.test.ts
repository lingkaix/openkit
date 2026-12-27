// openkit-test-platform: posix
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { formatReferenceUri } from '@openkit/protocol';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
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
  expect(ids(found.selected).sort()).toEqual(['ferry', 'harbour']);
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
  expect(ids([...first.selected, ...second.selected]).sort()).toEqual(['ferry', 'harbour']);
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

it('Scope And Relationships: a page is closed to the people to whom its conversation was closed', async () => {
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
  const cites = (reference: string) => (bytes: string) =>
    bytes.replace('sources: []', `sources: ${JSON.stringify([{ resource: reference }])}`);
  await write(
    'comet',
    'Comet',
    'The comet returns in spring.',
    cites(`source:${source.id}@${source.contentDigest}`)
  );
  const own = await search('comet returns');
  expect(ids(own.selected)).toEqual(['comet']);
  const [{ reference, contentDigest }] = own.selected;
  // A page that only cites the closed page is closed as well.
  await write(
    'comet-summary',
    'Comet summary',
    'A comet returns.',
    cites(formatReferenceUri(reference, contentDigest))
  );
  expect(ids((await search('comet returns')).selected).sort()).toEqual(['comet', 'comet-summary']);
  const { workspaceId } = team;
  await restrictThread(core, workspaceId, team.owner, { target: threadId, readers: [team.owner] });
  const other = await search('comet returns', {}, team.member);
  expect({ selected: other.selected, excluded: other.excluded }).toEqual({
    selected: [],
    excluded: [],
  });
  const pinned = await search('comet', { pinnedReferences: [reference] }, team.member);
  expect(pinned.excluded).toMatchObject([
    { reason: 'policy_excluded', contentDigest: null, sourceReferences: [] },
  ]);
  // The same question of the owner still finds both.
  expect(ids((await search('comet returns')).selected).sort()).toEqual(['comet', 'comet-summary']);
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
