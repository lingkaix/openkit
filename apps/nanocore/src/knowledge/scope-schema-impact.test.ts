import { createHash } from 'node:crypto';
import { formatReferenceUri } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import {
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
  parseScopeKnowledgeSchema,
  updateOkfFrontmatter,
} from './okf.js';
import { checkSchemaRecords, previewSchemaIndexImpact } from './scope-schema-impact.js';

/* What a report says about content that a candidate schema would change. */

const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const ownerScope = { kind: 'workspace', workspaceId } as const;
const pageScopeId = `page/workspace/${workspaceId}/kb_00000000-0000-7000-8000-000000000001`;
const sourceId = 'ks_00000000-0000-7000-8000-000000000001';
const sourceDigest = `sha256:${createHash('sha256').update('Exact captured Source.').digest('hex')}`;
const sourcePin = `source:${sourceId}@${sourceDigest}`;
const staleSourcePin = `source:${sourceId}@sha256:${'0'.repeat(64)}`;
const alpha = serializeKnowledgePageFixture(
  {
    title: 'Alpha',
    content: 'Exact target bytes.',
    createdAt: '2026-10-31T00:00:00.000Z',
    updatedAt: '2026-10-31T00:00:00.000Z',
  },
  ownerScope
);
const alphaDigest = `sha256:${createHash('sha256').update(alpha).digest('hex')}`;
const pagePin = formatReferenceUri({ scopeId: pageScopeId, objectId: 'alpha' }, alphaDigest);
const zeta = serializeKnowledgePageFixture(
  {
    title: 'Zeta',
    content: '[Alpha](alpha.md) [Missing](missing.md)',
    sourceReferences: [sourcePin, pagePin],
    createdAt: '2026-10-31T00:00:00.000Z',
    updatedAt: '2026-10-31T00:00:00.000Z',
  },
  ownerScope
);
const stale = serializeKnowledgePageFixture(
  {
    title: 'Stale',
    content: '[Alpha](alpha.md)',
    sourceReferences: [staleSourcePin],
    createdAt: '2026-10-31T00:00:00.000Z',
    updatedAt: '2026-10-31T00:00:00.000Z',
  },
  ownerScope
);

/** The default schema with other allowed types. */
const allowing = (types: string) =>
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT.replace(/^allowed_types:.*$/m, `allowed_types: [${types}]`);
const ofType = (path: string, type: string, extra: Record<string, string> = {}) =>
  updateOkfFrontmatter({ path, content: alpha, updates: { type, ...extra } });

it('checks each page and Source against the candidate, and says what is wrong but not with what', async () => {
  const sourcePath = `@sources/${sourceId}.md`;
  const foreignWorkspaceId = workspaceId.replace(/1$/, '2');
  const files = new Map([
    ['alpha.md', alpha],
    ['malformed.md', '---\ntype: [broken\n---\n'],
    ['foreign.md', alpha.replaceAll(workspaceId, foreignWorkspaceId)],
    ['observation.md', ofType('observation.md', 'Observation')],
    ['draft.md', ofType('draft.md', 'Observation', { status: 'draft' })],
    [sourcePath, ofType(sourcePath, 'SourceSummary')],
  ]);
  const check = async (schemaText: string) => {
    const records = await checkSchemaRecords(
      workspaceId,
      files,
      parseScopeKnowledgeSchema(schemaText)
    );
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain('Exact target bytes.');
    expect(serialized).not.toContain('[broken');
    expect(serialized).not.toContain(foreignWorkspaceId);
    for (const record of records) {
      for (const diagnostic of record.diagnostics) {
        const keys = Object.keys(diagnostic).sort();
        expect(keys.every((key) => key === 'code' || key === 'field')).toBe(true);
      }
    }
    return Object.fromEntries(
      records.map(({ path, status, diagnostics }) => [
        path,
        [status, ...diagnostics.map(({ code }) => code)],
      ])
    );
  };
  expect(await check(DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT)).toMatchObject({
    'alpha.md': ['valid'],
    'malformed.md': ['needs-review', 'okf.invalid_yaml', 'okf.missing_type'],
    'foreign.md': ['needs-review', expect.any(String)],
    'observation.md': ['valid'],
    'draft.md': ['valid'],
    [sourcePath]: ['valid'],
  });
  const refused = 'scope_schema.type_not_allowed';
  expect(await check(allowing('KnowledgePage'))).toMatchObject({
    'alpha.md': ['valid'],
    'observation.md': ['needs-review', refused],
    'draft.md': ['invalid-draft', refused],
    [sourcePath]: ['needs-review', refused],
  });
  expect((await check('schema_version: [broken'))['alpha.md']?.[0]).toBe('needs-review');
});

const notebook = (files: Record<string, string>) => ({
  pages: new Map(Object.entries(files)),
  pageScopeId,
  registeredSources: new Map([[sourceId, sourceDigest]]),
  scopeSchemaText: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
});
const rows = ({ impact }: Awaited<ReturnType<typeof previewSchemaIndexImpact>>) =>
  impact.map(({ id, changes, needsReview }) => [id, changes, needsReview]);

it('finds no impact on the indexes when only a comment changes', async () => {
  const result = await previewSchemaIndexImpact(
    notebook({ zeta, stale, alpha }),
    `${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT}\n# Same constraints.\n`,
    true
  );
  expect(rows(result)).toEqual([
    ['validation', false, false],
    ['source-references', false, false],
    ['links', false, false],
  ]);
  expect(result.after).toEqual(result.before);
});

it('asks for a review when pages and links would no longer be found', async () => {
  const result = await previewSchemaIndexImpact(
    notebook({ zeta, alpha }),
    allowing('Observation'),
    true
  );
  expect(rows(result)).toEqual([
    ['validation', true, true],
    ['source-references', false, false],
    ['links', true, true],
  ]);
  expect(result.before.edges).toHaveLength(2);
  expect(result.after.edges).toEqual([]);
});

it('does not hold back a schema that only makes more pages valid', async () => {
  const recipe = ofType('recipe.md', 'Recipe');
  const allowed = parseScopeKnowledgeSchema(DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT).schema;
  const result = await previewSchemaIndexImpact(
    notebook({ recipe, alpha }),
    allowing([...(allowed?.allowedTypes ?? []), 'Recipe'].join(', ')),
    true
  );
  expect(rows(result)[0]).toEqual(['validation', true, false]);
  expect(result.before.records.map(({ indexed }) => indexed)).toEqual([true, false]);
  expect(result.after.records.map(({ indexed }) => indexed)).toEqual([true, true]);
});

it('asks for a review of every index when the candidate is no schema, also in an empty notebook', async () => {
  const result = await previewSchemaIndexImpact(notebook({}), 'schema_version: [broken', false);
  expect(result.impact.map(({ needsReview }) => needsReview)).toEqual([true, true, true]);
});
