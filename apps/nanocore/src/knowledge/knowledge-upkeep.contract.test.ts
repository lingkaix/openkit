// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  openSession,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';

/* How a person looks after the notebook of a Workspace, through the public operations. */

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

const call = (
  operation: string,
  input: object,
  person: Person = team.owner,
  requestId = randomUUID()
) => core.call(operation, { workspaceId: team.workspaceId, ...input }, person.session, requestId);

const revision = async (): Promise<string> =>
  ok(await call('knowledge.notebook.list', {})).notebookRevision;

/** The readable copy of the scope schema beside the notebook. */
const schemaText = () =>
  readFileSync(
    join(core.dataRoot, 'workspaces', team.workspaceId, 'knowledge', 'schema', 'scope-schema.yaml'),
    'utf8'
  );

async function write(id: string, title: string, change = (bytes: string) => bytes) {
  const content = change(
    page(title, `About ${title}.`, { kind: 'workspace', workspaceId: team.workspaceId })
  );
  ok(
    await call('knowledge.notebook.create', {
      baseRevision: await revision(),
      path: `${id}.md`,
      summary: `Add ${id}`,
      content,
    })
  );
}

it('shows indexes, health and repair suggestions without a change', async () => {
  await write('lantern', 'Lantern');
  await write('lantern-shed', '  lantern ');
  await write('ferry', 'Ferry');
  const before = await revision();

  const health = ok(await call('knowledge.health.check', {}));
  expect(health).toMatchObject({ operation: 'health-check', outcome: 'needs-attention' });
  expect(health.summary).toContain('3 pages that you can read');
  expect(health.repairSuggestions).toMatchObject([
    {
      kind: 'duplicate-title',
      affectedKnowledgeEntryIds: ['lantern', 'lantern-shed'],
      autoApplicable: false,
      reviewRequired: true,
    },
  ]);
  const repair = ok(await call('knowledge.repair.suggest', { limit: 1 }));
  expect(repair).toMatchObject({ outcome: 'suggested', suggestions: health.repairSuggestions });

  const indexes = ok(await call('knowledge.indexes', {}));
  const indexed = indexes.validation.records.map(
    ({ conceptId }: { conceptId: string }) => conceptId
  );
  expect(indexed).toEqual(expect.arrayContaining(['ferry', 'lantern', 'lantern-shed']));
  expect(indexes.linkGraph.workspaceId).toBe(team.workspaceId);
  expect(await revision()).toBe(before);
});

it('keeps a page that is closed to a member out of what the member sees', async () => {
  const { id: threadId } = ok(await call('thread.create', { name: 'Private' }));
  const { source } = ok(
    await call('knowledge.source.register', {
      kind: 'transcript',
      title: 'Notes',
      content: 'Private notes.',
      originatingThreadId: threadId,
    })
  );
  await write('ferry-private', 'Ferry', (bytes) =>
    bytes.replace(
      'source_refs: []',
      `source_refs: ${JSON.stringify([`source:${source.id}@${source.contentDigest}`])}`
    )
  );
  const own = ok(await call('knowledge.health.check', {}));
  expect(own.repairSuggestions.map(({ title }: { title: string }) => title)).toContain(
    'Duplicate title: Ferry'
  );
  const member = ok(await call('knowledge.health.check', {}, team.member));
  expect(JSON.stringify(member)).not.toContain('ferry-private');
  expect(member.summary).toContain('3 pages that you can read');
  const indexes = ok(await call('knowledge.indexes', {}, team.member));
  expect(JSON.stringify(indexes)).not.toContain('ferry-private');
  // A schema report covers the whole notebook, so the member gets none.
  const preview = await call(
    'knowledge.schema.preview',
    { requestId: randomUUID(), baseRevision: await revision(), schemaText: schemaText() },
    team.member
  );
  expect(preview.status, preview.raw).toBe(403);
});

it('previews a schema change, applies exactly the reviewed report, and answers a repeat the same', async () => {
  const baseRevision = await revision();
  const current = schemaText();
  const candidate = `${current}\n# Reviewed change.\n`;
  const preview = async (text: string, base = baseRevision) =>
    call('knowledge.schema.preview', {
      requestId: randomUUID(),
      baseRevision: base,
      schemaText: text,
    });

  const report = ok(await preview(candidate));
  expect(report).toMatchObject({
    workspaceId: team.workspaceId,
    notebookRevision: baseRevision,
    baseSchemaDigest: `sha256:${sha256Hex(current)}`,
    candidateSchemaDigest: `sha256:${sha256Hex(candidate)}`,
    coverage: 'workspace',
    inventoryComplete: true,
    completeMigration: false,
  });
  expect(report.records.every(({ status }: { status: string }) => status === 'valid')).toBe(true);
  expect(schemaText()).toBe(current);
  expect(await revision()).toBe(baseRevision);

  // A report that shows a broken schema cannot be applied.
  const broken = ok(await preview('schema: [unclosed'));
  expect(broken.schemaDiagnostics.length).toBeGreaterThan(0);
  const apply = (input: object, requestId = randomUUID()) =>
    call('knowledge.schema.apply', { requestId, ...input }, team.owner, requestId);
  const refused = await apply({
    baseRevision,
    schemaText: 'schema: [unclosed',
    reviewedReport: broken,
  });
  expect(refused.status, refused.raw).toBe(400);

  const requestId = randomUUID();
  const input = { baseRevision, schemaText: candidate, reviewedReport: report };
  const applied = ok(await apply(input, requestId));
  expect(applied).toEqual({
    workspaceId: team.workspaceId,
    notebookRevision: baseRevision,
    baseSchemaDigest: report.baseSchemaDigest,
    candidateSchemaDigest: report.candidateSchemaDigest,
    reportDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
  });
  expect(schemaText()).toBe(candidate);
  expect(await revision()).toBe(baseRevision);
  expect(ok(await preview(candidate)).baseSchemaDigest).toBe(report.candidateSchemaDigest);

  // The same request again, also after a restart, is the same answer and no second change.
  expect(ok(await apply(input, requestId))).toEqual(applied);
  await core.stop();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  expect(ok(await apply(input, requestId))).toEqual(applied);

  // The applied report no longer matches the notebook: its base schema changed.
  const stale = await apply(input);
  expect(stale.status, stale.raw).toBe(409);
  expect(schemaText()).toBe(candidate);

  // After the receipt ended, Audit still names the original result (A-PRT-105).
  await core.stop();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server', daysLater: 8 });
  team = { ...team, owner: await openSession(core, 'owner') };
  expect(ok(await apply(input, requestId))).toEqual(applied);
  expect(schemaText()).toBe(candidate);
});

it('refuses a report whose notebook changed after the review', async () => {
  const baseRevision = await revision();
  const candidate = `${schemaText()}\n# Second change.\n`;
  const report = ok(
    await call('knowledge.schema.preview', {
      requestId: randomUUID(),
      baseRevision,
      schemaText: candidate,
    })
  );
  await write('later', 'Later');
  const stalePreview = await call('knowledge.schema.preview', {
    requestId: randomUUID(),
    baseRevision,
    schemaText: candidate,
  });
  expect(stalePreview.status, stalePreview.raw).toBe(409);
  const requestId = randomUUID();
  const refused = await call(
    'knowledge.schema.apply',
    { requestId, baseRevision, schemaText: candidate, reviewedReport: report },
    team.owner,
    requestId
  );
  expect(refused.status, refused.raw).toBe(409);
  expect(schemaText()).not.toBe(candidate);
});
