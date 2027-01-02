// openkit-test-platform: posix
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId, formatReferenceUri } from '@openkit/protocol';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import {
  type Core,
  disposeCores,
  ok,
  openSession,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { contentDigest, page } from '../test-support/workspace-content.js';
import { retrievalTraceRelativePath, writeRetrievalTrace } from './retrieval-traces.js';

/* How a person looks after the notebook of a Workspace: its indexes, its health and its Scope Schema. */

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await shutdownFileWorker();
  await disposeCores();
});

/** The schema operations name their request in the input too. */
const named = (operation: string, requestId: string) =>
  operation.startsWith('knowledge.schema.') ? { requestId } : {};

/** One Workspace of its own, so that no case depends on the pages of another. */
async function workspace(person: Person = team.owner) {
  const { id: workspaceId } = ok(
    await core.call('workspace.create', { name: 'Notebook' }, person.session)
  );
  const call = (
    operation: string,
    input: object = {},
    requestId: string = randomUUID(),
    by = person
  ) =>
    core.call(
      operation,
      { workspaceId, ...named(operation, requestId), ...input },
      by.session,
      requestId
    );
  const revision = async (): Promise<string> =>
    ok(await call('knowledge.notebook.list')).notebookRevision;
  const text = (
    title: string,
    body: string,
    change: (bytes: string) => string = (bytes) => bytes
  ) => change(page(title, body, { kind: 'workspace', workspaceId }));
  const write = async (id: string, content: string) =>
    ok(
      await call('knowledge.notebook.create', {
        baseRevision: await revision(),
        path: `${id}.md`,
        summary: `Add ${id}`,
        content,
      })
    );
  /** The text of the schema in force, read from the published Git tree. */
  const schema = async () =>
    execFileSync(
      'git',
      [
        '--git-dir',
        join(core.dataRoot, 'workspaces', workspaceId, 'knowledge', 'notebook.git'),
        'cat-file',
        '-p',
        'refs/heads/published:schema/scope-schema.yaml',
      ],
      { encoding: 'utf8' }
    );
  const preview = async (schemaText: string) =>
    ok(await call('knowledge.schema.preview', { baseRevision: await revision(), schemaText }));
  return { workspaceId, call, revision, text, write, schema, preview };
}

const set = (field: string, value: unknown) => (bytes: string) =>
  bytes.replace(new RegExp(`^${field}: .*$`, 'm'), `${field}: ${JSON.stringify(value)}`);
const put = (_state: string, status: string) => set('status', status);
const cites = (reference: string) => set('sources', [{ resource: reference }]);
const withoutType = (schemaText: string, type: string) =>
  schemaText.replace(`"${type}",`, '').replace(`,"${type}"`, '');
const family = (report: { dependencyInventory: { family: string }[] }, name: string) =>
  report.dependencyInventory.find((row) => row.family === name);

it('knowledge.indexes: tells which pages count, what they cite and where they lead', async () => {
  const { call, write, text } = await workspace();
  await write('harbour', text('Harbour', 'The harbour opens at six.'));
  await write('ferry', text('Ferry', 'See [the harbour](harbour.md) and [home](index.md).'));
  await write('plan', text('Plan', 'Not ready.', put('draft', 'draft')));
  const { validation, sourceReferences, linkGraph } = ok(await call('knowledge.indexes'));
  expect(
    validation.records.map(({ conceptId, title, active, indexed }: Record<string, unknown>) => [
      conceptId,
      title,
      active,
      indexed,
    ])
  ).toEqual([
    ['ferry', 'Ferry', true, true],
    ['harbour', 'Harbour', true, true],
    ['plan', 'Plan', false, false],
  ]);
  expect(sourceReferences.references).toEqual([]);
  expect(linkGraph.edges).toEqual([
    { fromId: 'ferry', target: 'harbour.md', toId: 'harbour', resolved: true },
    { fromId: 'ferry', target: 'index.md', toId: 'index', resolved: true },
  ]);
});

it('knowledge.health.check: names duplicate titles and suggests their repair, within the limit', async () => {
  const { call, write, text } = await workspace();
  const health = async (input: object = {}) => ok(await call('knowledge.health.check', input));
  expect(await health()).toMatchObject({
    outcome: 'healthy',
    checks: [{ code: 'knowledge-present', status: 'warn' }, { status: 'pass' }],
    repairSuggestions: [],
  });
  await write('bread', text('Bread', 'Knead it.'));
  await write('old-bread', text('Bread', 'Buy it.', put('archived', 'deprecated')));
  expect(await health()).toMatchObject({
    outcome: 'healthy',
    checks: [{ status: 'pass' }, { status: 'pass' }],
  });

  await write('bread-again', text('  bread ', 'Bake it.'));
  await write('oven', text('Oven', 'Hot.'));
  await write('oven-two', text('Oven', 'Hotter.'));
  const { outcome, suggestions } = ok(await call('knowledge.repair.suggest'));
  expect(outcome).toBe('suggested');
  expect(suggestions).toMatchObject([
    { kind: 'duplicate-title', affectedKnowledgeEntryIds: ['bread', 'bread-again'] },
    { kind: 'duplicate-title', affectedKnowledgeEntryIds: ['oven', 'oven-two'] },
  ]);
  // The same problem keeps its name, so that a person can come back to it.
  expect(ok(await call('knowledge.repair.suggest', { limit: 1 })).suggestions).toEqual([
    suggestions[0],
  ]);
  const limited = await health({ limit: 1 });
  expect(limited).toMatchObject({
    outcome: 'needs-attention',
    repairSuggestions: [suggestions[0]],
  });
  expect(limited.checks[1].detail).toContain('2 repair suggestions');
});

it('Scope And Relationships: a page is absent for the people to whom its conversation was closed', async () => {
  const call = (operation: string, input: object, person: Person = team.owner) => {
    const requestId = randomUUID();
    const { workspaceId } = team;
    const complete = { workspaceId, ...named(operation, requestId), ...input };
    return core.call(operation, complete, person.session, requestId);
  };
  const { id: threadId } = ok(
    await call('thread.create', { name: 'Talk', visibility: 'workspace' })
  );
  const { source } = ok(
    await call('knowledge.source.register', {
      kind: 'transcript',
      title: 'Notes',
      content: 'The comet returns.',
      originatingThreadId: threadId,
    })
  );
  const write = async (id: string, title: string, change: (bytes: string) => string) => {
    const owner = { kind: 'workspace', workspaceId: team.workspaceId } as const;
    const { notebookRevision } = ok(await call('knowledge.notebook.list', {}));
    const content = change(page(title, 'Text.', owner));
    ok(
      await call('knowledge.notebook.create', {
        baseRevision: notebookRevision,
        path: `${id}.md`,
        summary: 'Add',
        content,
      })
    );
    return contentDigest(content);
  };
  await write('comet', 'Comet', cites(`source:${source.id}@${source.contentDigest}`));
  const { pages, knowledgeBaseId } = ok(await call('knowledge.notebook.list', {}));
  const comet = pages.find(({ id }: { id: string }) => id === 'comet');
  const scopeId = `page/workspace/${team.workspaceId}/${knowledgeBaseId}`;
  await write(
    'summary',
    'Comet',
    cites(formatReferenceUri({ scopeId, objectId: 'comet' }, comet.contentDigest))
  );
  await write('open', 'Open', (bytes) => bytes);
  const { workspaceId } = team;
  await restrictThread(core, workspaceId, team.owner, { target: threadId, readers: [team.owner] });

  const seen = async (person: Person) =>
    ok(await call('knowledge.indexes', {}, person)).validation.records.map(
      ({ conceptId }: { conceptId: string }) => conceptId
    );
  expect(await seen(team.owner)).toEqual(['comet', 'open', 'summary']);
  expect(await seen(team.member)).toEqual(['open']);
  expect(ok(await call('knowledge.repair.suggest', {})).suggestions).toHaveLength(1);
  const others = ok(await call('knowledge.health.check', {}, team.member));
  expect(others).toMatchObject({ outcome: 'healthy', repairSuggestions: [] });
  expect(JSON.stringify(others)).not.toMatch(/comet/i);

  // The report says that something is missing, and not what. Nobody can apply a schema on it.
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  const schemaText = execFileSync(
    'git',
    [
      '--git-dir',
      join(core.dataRoot, 'workspaces', team.workspaceId, 'knowledge', 'notebook.git'),
      'cat-file',
      '-p',
      `${baseRevision}:schema/scope-schema.yaml`,
    ],
    { encoding: 'utf8' }
  );
  const partial = ok(
    await call('knowledge.schema.preview', { baseRevision, schemaText }, team.member)
  );
  expect(partial.inventoryComplete).toBe(false);
  expect(partial.records.map(({ path }: { path: string }) => path)).toEqual(['open.md']);
  expect(family(partial, 'indexes')).toEqual({
    family: 'indexes',
    complete: false,
    records: [],
    diagnostics: [{ code: 'schema.inventory_unavailable' }],
  });
  expect(JSON.stringify(partial)).not.toMatch(new RegExp(`comet|summary|${source.id}`));
  expect(
    await call(
      'knowledge.schema.apply',
      { baseRevision, schemaText, reviewedReport: partial },
      team.member
    )
  ).toMatchObject({ status: 400, body: { message: expect.stringContaining('incomplete') } });
});

it('a page whose citation went out of date is reported, and does not stop a schema change', async () => {
  const { workspaceId, call, revision, text, write, schema, preview } = await workspace();
  await write('tide', text('Tide', 'High at noon.'));
  const { pages, knowledgeBaseId } = ok(await call('knowledge.notebook.list'));
  const { contentDigest: digest } = pages.find(({ id }: { id: string }) => id === 'tide');
  const scopeId = `page/workspace/${workspaceId}/${knowledgeBaseId}`;
  const reference = formatReferenceUri({ scopeId, objectId: 'tide' }, digest);
  await write('plan', text('Plan', 'Leave at noon.', cites(reference)));
  ok(
    await call('knowledge.notebook.update', {
      baseRevision: await revision(),
      changes: [{ path: 'tide.md', content: text('Tide', 'High at one.') }],
      summary: 'Correct the tide',
    })
  );
  expect(ok(await call('knowledge.health.check'))).toMatchObject({
    outcome: 'needs-attention',
    checks: [{ code: 'knowledge-present', status: 'warn' }, { status: 'pass' }],
  });
  const { validation, sourceReferences } = ok(await call('knowledge.indexes'));
  expect(validation.records[0]).toMatchObject({
    conceptId: 'plan',
    indexed: false,
    errors: [{ code: 'reference.unresolved_knowledge' }],
  });
  expect(sourceReferences.references).toMatchObject([{ reference, resolved: false }]);
  const same = await schema();
  const updatedSchema = `${same}# Same rules.\n`;
  const report = await preview(updatedSchema);
  expect(report.inventoryComplete).toBe(true);
  expect(report.records.every(({ status }: { status: string }) => status === 'valid')).toBe(true);
  ok(
    await call('knowledge.schema.apply', {
      baseRevision: await revision(),
      schemaText: updatedSchema,
      reviewedReport: report,
    })
  );
  expect(await schema()).toBe(updatedSchema);
});

it('knowledge.schema.preview: checks pages, Sources, indexes and pending Proposals', async () => {
  const { workspaceId, call, revision, text, write, schema, preview } = await workspace();
  const { source } = ok(
    await call('knowledge.source.register', { kind: 'document', title: 'Log', content: 'Text.' })
  );
  await write('ferry', text('Ferry', 'It leaves at nine.'));
  const propose = async (id: string, type: string) => {
    const reference = `source:${source.id}@${source.contentDigest}`;
    const bytes = text('Tide', 'High at noon.', (page) =>
      cites(reference)(set('type', type)(set('x-openkit-review-state', 'accepted')(page)))
    );
    return ok(
      await call('knowledge.proposal.draft', {
        baseRevision: await revision(),
        knowledgePageId: id,
        canonicalPageBytes: bytes,
        contentDigest: contentDigest(bytes),
        sourceReferences: [reference],
        rationale: 'Seen today.',
        confidence: 0.9,
      })
    ).proposal.id;
  };
  const moved = await propose('harbour', 'Observation');
  const earlierOpen = await propose('beacon', 'Observation');
  await write('harbour', text('Harbour', 'It opens at six.'));
  const pending = await propose('tide', 'Observation');
  const current = await schema();

  const same = await preview(current);
  expect(same).toMatchObject({ inventoryComplete: true, schemaDiagnostics: [] });
  expect(same.baseSchemaDigest).toBe(same.candidateSchemaDigest);
  expect(same.records).toEqual(
    [`@sources/${source.id}.md`, 'ferry.md', 'harbour.md'].map((path) => ({
      path,
      status: 'valid',
      diagnostics: [],
    }))
  );
  // Under A-KNW-26, a Proposal whose page moved cannot be accepted, while an earlier Proposal on an
  // untouched page can still be accepted and must be checked against the candidate schema.
  const expectedOpenIds = [earlierOpen, pending];
  expect(moved).toMatch(/^kp_[a-f0-9]{64}$/);
  expect(family(same, 'proposals')).toMatchObject({
    complete: true,
    records: expectedOpenIds.map((id) => ({ id, status: 'valid' })),
  });
  // Work selected the page before. That record is history, also when the schema would refuse the page.
  const { id: threadId } = ok(await call('thread.create', { name: 'Trip' }));
  const { knowledgeBaseId, notebookRevision, pages } = ok(await call('knowledge.notebook.list'));
  const ferry = pages.find(({ id }: { id: string }) => id === 'ferry');
  const sourceScope = `page/workspace/${workspaceId}/${knowledgeBaseId}`;
  const actor = { kind: 'user', id: team.owner.userId } as const;
  const { reference: trace } = await writeRetrievalTrace(core.dataRoot, {
    traceId: allocateEntityId('krt'),
    queryContext: { serverId: 'dep_test', workspaceId, actor, threadId },
    sourceScope,
    notebookRevision,
    caller: 'assistant',
    requestDigest: contentDigest('ferry'),
    retrievalParameters: {
      limit: 1,
      states: ['active'],
      pinnedReferences: [],
      sourceScope: 'workspace',
    },
    createdAt: new Date().toISOString(),
    selected: [
      {
        reference: { scopeId: sourceScope, objectId: 'ferry' },
        revision: notebookRevision,
        contentDigest: ferry.contentDigest,
        sourceReferences: [],
      },
    ],
    excluded: [],
  });
  const stored = join(core.dataRoot, 'workspaces', workspaceId, retrievalTraceRelativePath(trace));
  const bytes = await readFile(stored, 'utf8');
  const nothingDepends = { complete: true, records: [], diagnostics: [] };

  const refused = [{ code: 'scope_schema.type_not_allowed', field: 'type' }];
  const narrower = await preview(withoutType(current, 'Observation'));
  expect(family(narrower, 'proposals')).toMatchObject({
    records: expectedOpenIds.map((id) => ({ id, status: 'needs-review', diagnostics: refused })),
  });
  const fewer = await preview(withoutType(current, 'KnowledgePage'));
  expect(fewer.records[1]).toEqual({
    path: 'ferry.md',
    status: 'needs-review',
    diagnostics: refused,
  });
  expect(family(fewer, 'indexes')).toMatchObject({
    records: [{ id: 'validation', status: 'needs-review' }, { status: 'valid' }, {}],
  });
  for (const report of [await preview(current), narrower, fewer])
    for (const name of ['maintenance', 'trace-references'])
      expect(family(report, name)).toMatchObject(nothingDepends);
  expect(await readFile(stored, 'utf8')).toBe(bytes);
  const broken = await preview('schema_version: [broken');
  expect(broken.schemaDiagnostics.length).toBeGreaterThan(0);

  // A preview changes nothing.
  expect(await schema()).toBe(current);
  const old = await call('knowledge.schema.preview', {
    baseRevision: '0'.repeat(64),
    schemaText: current,
  });
  expect(old).toMatchObject({
    status: 409,
    body: { code: 'conflict', details: { currentRevision: await revision() } },
  });
});

it('knowledge.schema.apply: puts a reviewed schema in force once, also when the request repeats', async () => {
  const { workspaceId, call, revision, text, write, schema, preview } = await workspace();
  await write('ferry', text('Ferry', 'It leaves at nine.'));
  const before = await schema();
  const schemaText = before.replace('"KnowledgePage"', '"KnowledgePage","Recipe"');
  const reviewedReport = await preview(schemaText);
  const request = { baseRevision: reviewedReport.notebookRevision, schemaText, reviewedReport };
  const recipe = text('Soup', 'Boil it.', set('type', 'Recipe'));
  const addRecipe = async () =>
    call('knowledge.notebook.create', {
      baseRevision: await revision(),
      path: 'soup.md',
      summary: 'Add soup',
      content: recipe,
    });
  expect(await addRecipe()).toMatchObject({ status: 400 });
  // A page that is valid under both schemas does not make the review worthless.
  await write('harbour', text('Harbour', 'It opens at six.'));

  const requestId = randomUUID();
  const applied = ok(await call('knowledge.schema.apply', request, requestId));
  expect(applied).toEqual({
    workspaceId,
    notebookRevision: await revision(),
    baseSchemaDigest: contentDigest(before),
    candidateSchemaDigest: contentDigest(schemaText),
    reportDigest: expect.stringMatching(/^sha256:/),
  });
  expect(await schema()).toBe(schemaText);
  expect((await addRecipe()).status).toBe(200);
  // The earlier schema stays in Git history and both reports stay in content storage.
  expect(
    execFileSync(
      'git',
      [
        '--git-dir',
        join(core.dataRoot, 'workspaces', workspaceId, 'knowledge', 'notebook.git'),
        'cat-file',
        '-p',
        `${applied.notebookRevision}^:schema/scope-schema.yaml`,
      ],
      { encoding: 'utf8' }
    )
  ).toBe(before);
  const content = join(core.dataRoot, 'workspaces', workspaceId, 'knowledge/content/sha256');
  const stored = (digest: string) => readFile(join(content, digest.slice(7)), 'utf8');
  expect(JSON.parse(await stored(applied.reportDigest))).toMatchObject({
    reviewedReport,
    actualReport: { notebookRevision: applied.notebookRevision },
  });

  expect(ok(await call('knowledge.schema.apply', request, requestId))).toEqual(applied);
  // A later change stays when the first request comes again, also after its receipt has expired.
  const later = `${schemaText}# Reviewed.\n`;
  const laterReport = await preview(later);
  const laterRequest = {
    baseRevision: laterReport.notebookRevision,
    schemaText: later,
    reviewedReport: laterReport,
  };
  ok(await call('knowledge.schema.apply', laterRequest));
  expect(ok(await call('knowledge.schema.apply', request, requestId))).toEqual(applied);
  await core.stop();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  expect(ok(await call('knowledge.schema.apply', request, requestId))).toEqual(applied);
  expect(await schema()).toBe(later);
  await core.stop();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server', daysLater: 8 });
  const { owner } = team;
  const again = await openSession(core, owner.email.split('@')[0] as string);
  const repeat = await call('knowledge.schema.apply', request, requestId, again);
  expect(ok(repeat)).toEqual(applied);
  expect(
    await call('knowledge.schema.apply', { ...request, schemaText: later }, requestId, again)
  ).toMatchObject({ status: 409, body: { code: 'idempotency_key_conflict' } });
  expect(await schema()).toBe(later);
  await core.stop();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
});

it('knowledge.schema.apply: refuses a wrong request and names what is wrong', async () => {
  const { call, revision, text, write, schema, preview } = await workspace();
  await write('ferry', text('Ferry', 'It leaves at nine.'));
  const before = await schema();
  const apply = (input: object) => call('knowledge.schema.apply', input);
  const refusal = (status: number, message: string) => ({
    status,
    body: { message: expect.stringContaining(message) },
  });

  const schemaText = withoutType(before, 'Observation');
  const reviewedReport = await preview(schemaText);
  const baseRevision = await revision();
  const request = { baseRevision, schemaText, reviewedReport };
  expect(await apply({ ...request, schemaText: before })).toMatchObject(
    refusal(400, 'another schema text')
  );
  expect(await apply({ ...request, baseRevision: '0'.repeat(64) })).toMatchObject(
    refusal(400, 'another revision')
  );
  const breaking = withoutType(before, 'KnowledgePage');
  expect(
    await apply({ baseRevision, schemaText: breaking, reviewedReport: await preview(breaking) })
  ).toMatchObject(refusal(400, 'not valid'));
  const broken = 'schema_version: [broken';
  expect(
    await apply({ baseRevision, schemaText: broken, reviewedReport: await preview(broken) })
  ).toMatchObject(refusal(400, 'not valid'));
  // A report counts only as the preview gave it: with the evidence of each family, and no open problem.
  const indexesWith = (change: object) => ({
    ...reviewedReport,
    dependencyInventory: reviewedReport.dependencyInventory.map((row: { family: string }) =>
      row.family === 'indexes' ? { ...row, ...change } : row
    ),
  });
  for (const change of [
    { inventoryDigest: undefined },
    { diagnostics: [{ code: 'schema.inventory_unavailable' }] },
  ])
    expect(await apply({ ...request, reviewedReport: indexesWith(change) })).toMatchObject(
      refusal(400, 'does not prove its inventory')
    );
  const [first, ...others] = reviewedReport.records;
  const records = [{ ...first, diagnostics: [{ code: 'document.unreadable' }] }, ...others];
  expect(await apply({ ...request, reviewedReport: { ...reviewedReport, records } })).toMatchObject(
    refusal(400, 'has problems')
  );
  expect(await call('knowledge.schema.apply', request, undefined, team.outsider)).toMatchObject({
    status: 403,
  });

  // A page came after the review, and the schema would refuse it.
  await write('sighting', text('Sighting', 'A seal.', set('type', 'Observation')));
  const refused = await apply(request);
  expect(refused).toMatchObject(refusal(409, 'changed after this report'));
  expect(refused.body.details.actualReport.records).toContainEqual(
    expect.objectContaining({ path: 'sighting.md', status: 'needs-review' })
  );
  expect(await schema()).toBe(before);

  // Somebody else changed the schema after the review.
  const other = `${before}# Another change.\n`;
  const otherReport = await preview(other);
  const late = `${before}# A late change.\n`;
  const lateReport = await preview(late);
  const current = await revision();
  ok(await apply({ baseRevision: current, schemaText: other, reviewedReport: otherReport }));
  expect(
    await apply({ baseRevision: current, schemaText: late, reviewedReport: lateReport })
  ).toMatchObject({
    ...refusal(409, 'schema changed'),
    body: { details: { currentSchemaDigest: contentDigest(other) } },
  });
  expect(await schema()).toBe(other);
});

it('a repeated schema request answers as before and does not bring its older schema back', async () => {
  const { call, text, write, schema, preview } = await workspace();
  await write('ferry', text('Ferry', 'It leaves at nine.'));
  const apply = async (
    schemaText: string,
    reviewedReport: { readonly notebookRevision: string },
    requestId: string
  ) =>
    ok(
      await call(
        'knowledge.schema.apply',
        { baseRevision: reviewedReport.notebookRevision, schemaText, reviewedReport },
        requestId
      )
    );
  const first = `${await schema()}# First.\n`;
  const firstReport = await preview(first);
  const requestId = randomUUID();
  const applied = await apply(first, firstReport, requestId);
  const second = `${first}# Second.\n`;
  const secondReport = await preview(second);
  expect(secondReport.baseSchemaDigest).toBe(contentDigest(first));
  await apply(second, secondReport, randomUUID());
  expect(await apply(first, firstReport, requestId)).toEqual(applied);
  expect(await schema()).toBe(second);
});

it('knowledge.schema.preview: omits masked pages and open Proposals targeting masked pages', async () => {
  const { workspaceId, call, revision, text, write, schema, preview } = await workspace();
  const { source } = ok(
    await call('knowledge.source.register', { kind: 'document', title: 'Notes', content: 'Notes.' })
  );
  await write('visible', text('Visible', 'Everyone reads this.'));
  const reference = `source:${source.id}@${source.contentDigest}`;
  const draftBytes = text('Hidden', 'Updated masked secret.', (page) =>
    cites(reference)(set('x-openkit-review-state', 'accepted')(page))
  );
  // Draft before `hidden.md` exists so after creating and masking `hidden.md`, base and head both lack `hidden.md` and only the suppression filter omits this open Proposal from schema preview.
  const preMaskProposalId = ok(
    await call('knowledge.proposal.draft', {
      baseRevision: await revision(),
      knowledgePageId: 'hidden',
      canonicalPageBytes: draftBytes,
      contentDigest: contentDigest(draftBytes),
      sourceReferences: [reference],
      rationale: 'Adds hidden page from pre-create base',
      confidence: 0.9,
    })
  ).proposal.id;
  await write('hidden', text('Hidden', 'Masked secret page.'));
  const hiddenProposalId = ok(
    await call('knowledge.proposal.draft', {
      baseRevision: await revision(),
      knowledgePageId: 'hidden',
      canonicalPageBytes: draftBytes,
      contentDigest: contentDigest(draftBytes),
      sourceReferences: [reference],
      rationale: 'Touches hidden page',
      confidence: 0.9,
    })
  ).proposal.id;

  const baseRevision = await revision();
  const askMask = await core.call(
    'knowledge.notebook.mask',
    { workspaceId, pageId: 'hidden', baseRevision, reason: 'Sensitive detail.' },
    team.administrator.session
  );
  expect(askMask.status).toBe(409);
  ok(
    await core.call(
      'knowledge.notebook.mask',
      {
        workspaceId,
        pageId: 'hidden',
        baseRevision,
        reason: 'Sensitive detail.',
        confirmationDigest: askMask.body.details.confirmationDigest,
      },
      team.administrator.session
    )
  );

  const report = await preview(await schema());
  expect(report.inventoryComplete).toBe(true);
  expect(report.records.map((entry: { path: string }) => entry.path)).not.toContain('hidden.md');
  expect(report.records.map((entry: { path: string }) => entry.path)).toContain('visible.md');
  const proposalFamily = family(report, 'proposals') as unknown as {
    readonly records: readonly { readonly id: string }[];
  };
  const proposalIds = proposalFamily.records.map((entry) => entry.id);
  expect(proposalIds).not.toContain(preMaskProposalId);
  expect(proposalIds).not.toContain(hiddenProposalId);
});
