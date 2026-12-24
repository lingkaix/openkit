// openkit-test-platform: posix
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { formatReferenceUri } from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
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
import { restrictThread } from '../test-support/governed-change.js';
import { page } from '../test-support/workspace-content.js';

afterEach(stopCaseCores);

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
  await write('lantern-stale', 'Lantern', 'Lantern oil is delivered.', set('freshness', 'stale'));
  await write('lantern-draft', 'Lantern', 'Lantern oil is cheap.', (bytes) =>
    set('status', 'draft')(set('openkit_status', 'draft')(bytes))
  );
  await write(
    'lantern-hidden',
    'Lantern',
    'Lantern code 4711.',
    set('sensitivity', 'confidential')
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
  expect(JSON.stringify(found)).not.toContain('4711');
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
    bytes.replace('source_refs: []', `source_refs: ${JSON.stringify([reference])}`);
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
