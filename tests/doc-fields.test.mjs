import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fieldSchemas, parseFrontmatter, validateFields } from '../scripts/lib/doc-fields.mjs';

// The closed documentation type set (root `AGENTS.md` DM-9). A type added to or
// removed from `scripts/lib/doc-fields.mjs` must change this list, root
// `AGENTS.md` section DM, the validator, and the index generator in one change.
const DOCUMENTATION_TYPES = [
  'audit',
  'change',
  'change-findings',
  'cookbook',
  'core',
  'decision',
  'index',
  'intent',
  'local-guide',
  'manual',
  'platform-reference',
  'role',
  'snapshot',
  'spec',
];

/**
 * Splits one schema's declared fields into required and optional names.
 *
 * Optionality is read behaviorally: a field whose schema accepts `undefined`
 * is optional, so the split cannot drift from what validation actually does.
 *
 * @param {import('zod').ZodObject} schema Per-type field schema.
 * @returns {{required: string[], optional: string[]}} Sorted field names.
 */
function schemaFieldNames(schema) {
  const required = [];
  const optional = [];

  for (const [key, value] of Object.entries(schema.shape)) {
    if (value.safeParse(undefined).success) {
      optional.push(key);
    } else {
      required.push(key);
    }
  }

  return { optional: optional.sort(), required: required.sort() };
}

describe('doc frontmatter parsing', () => {
  it('parses a frontmatter block and reports the body offset', () => {
    const content = '---\nstatus: Accepted\nimplementation: Partial\n---\n\n# Title\n';
    const parsed = parseFrontmatter(content);

    assert.equal(parsed.kind, 'frontmatter');
    assert.deepEqual(parsed.fields, { implementation: 'Partial', status: 'Accepted' });
    assert.deepEqual(parsed.errors, []);
    assert.equal(content.slice(parsed.bodyOffset), '\n# Title\n');
  });

  it('keeps the body offset within content when frontmatter ends at EOF', () => {
    const content = '---\nstatus: Accepted\n---';
    const parsed = parseFrontmatter(content);

    assert.equal(parsed.kind, 'frontmatter');
    assert.ok(parsed.bodyOffset <= content.length, `${parsed.bodyOffset} > ${content.length}`);
  });

  it('reports an explicit absent result when a document carries no metadata', () => {
    const parsed = parseFrontmatter('# Title\n\nJust prose.\n');

    assert.equal(parsed.kind, 'absent');
    assert.deepEqual(parsed.fields, {});
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.bodyOffset, 0);
  });

  it('treats legacy header lines as prose and leaves required-field rejection to validation', () => {
    const content = '# Title\n\nStatus: Accepted\nImplementation: Partial\n\nBody line.\n';
    const parsed = parseFrontmatter(content);

    assert.equal(parsed.kind, 'absent');
    assert.deepEqual(parsed.fields, {});
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.bodyOffset, 0);
    const validationErrors = validateFields('spec', parsed.fields);

    assert.ok(
      validationErrors.includes('`implementation` is required.'),
      validationErrors.join(' | ')
    );
    assert.ok(validationErrors.includes('`status` is required.'), validationErrors.join(' | '));
  });

  it('rejects an unterminated frontmatter block', () => {
    const parsed = parseFrontmatter('---\nstatus: Accepted\n');

    assert.equal(parsed.kind, 'invalid');
    assert.ok(parsed.errors.some((error) => error.includes('unterminated')));
  });

  it('keeps YAML 1.2 core scalar typing visible instead of normalizing it', () => {
    const parsed = parseFrontmatter(
      '---\ndate: 2026-05-31\nbranch: no\nstatus: 1.10\nimplementation: 0123\n---\n'
    );

    assert.equal(parsed.kind, 'frontmatter');
    assert.equal(parsed.fields.date, '2026-05-31');
    assert.equal(parsed.fields.branch, 'no');
    assert.equal(parsed.fields.status, 1.1);
    assert.equal(parsed.fields.implementation, 123);
  });

  it('accepts an array of strings as inside the allowed subset', () => {
    const parsed = parseFrontmatter('---\nstatus:\n  - Accepted\n  - Draft\n---\n');

    assert.equal(parsed.kind, 'frontmatter');
    assert.deepEqual(parsed.fields.status, ['Accepted', 'Draft']);
  });

  it('rejects an implicitly typed non-string scalar inside an array', () => {
    const parsed = parseFrontmatter('---\nstatus:\n  - Accepted\n  - 1.10\n---\n');

    assert.equal(parsed.kind, 'invalid');
    assert.deepEqual(parsed.fields, {});
    assert.ok(
      parsed.errors.some((error) => error.includes('status') && error.includes('string')),
      parsed.errors.join(' | ')
    );
  });

  it('rejects a nested mapping, naming the construct', () => {
    const parsed = parseFrontmatter('---\nstatus:\n  inner: x\n---\n');

    assert.equal(parsed.kind, 'invalid');
    assert.ok(
      parsed.errors.some((error) => error.includes('nested mapping') && error.includes('`status`')),
      parsed.errors.join(' | ')
    );
  });

  it('rejects an array of mappings, naming the construct', () => {
    const parsed = parseFrontmatter('---\nstatus:\n  - inner: x\n---\n');

    assert.equal(parsed.kind, 'invalid');
    assert.ok(
      parsed.errors.some((error) => error.includes('array of mappings')),
      parsed.errors.join(' | ')
    );
  });

  it('rejects an anchor, naming the construct', () => {
    const parsed = parseFrontmatter('---\nstatus: &ref Accepted\n---\n');

    assert.equal(parsed.kind, 'invalid');
    assert.ok(
      parsed.errors.some((error) => error.includes('anchor') && error.includes('&ref')),
      parsed.errors.join(' | ')
    );
  });

  it('rejects an alias, naming the construct', () => {
    const parsed = parseFrontmatter('---\nstatus: &ref Accepted\ntype: *ref\n---\n');

    assert.equal(parsed.kind, 'invalid');
    assert.ok(
      parsed.errors.some((error) => error.includes('alias') && error.includes('*ref')),
      parsed.errors.join(' | ')
    );
  });

  it('rejects a multi-document stream, naming the construct', () => {
    const parsed = parseFrontmatter('---\nstatus: Accepted\n...\ntype: change-plan\n---\n');

    assert.equal(parsed.kind, 'invalid');
    assert.ok(
      parsed.errors.some((error) => error.includes('multi-document')),
      parsed.errors.join(' | ')
    );
  });

  it('rejects a duplicate YAML key', () => {
    const parsed = parseFrontmatter('---\nstatus: Accepted\nstatus: Draft\n---\n');

    assert.equal(parsed.kind, 'invalid');
    assert.deepEqual(parsed.fields, {});
    assert.ok(
      parsed.errors.some((error) => error.includes('duplicate') && error.includes('status')),
      parsed.errors.join(' | ')
    );
  });

  it('rejects a metadata block that is not a mapping', () => {
    const parsed = parseFrontmatter('---\n- Accepted\n- Draft\n---\n');

    assert.equal(parsed.kind, 'invalid');
    assert.ok(
      parsed.errors.some((error) => error.includes('mapping')),
      parsed.errors.join(' | ')
    );
  });
});

describe('documentation field validation', () => {
  it('limits specification enums to current authority and implementation states', () => {
    const fields = {
      aspect: 'security',
      kind: 'concept',
      status: 'Accepted',
      implementation: 'Partial',
    };
    for (const status of ['Draft', 'Accepted']) {
      for (const implementation of ['Implemented', 'Partial', 'Not Started']) {
        assert.deepEqual(validateFields('spec', { ...fields, status, implementation }), []);
      }
    }
    for (const status of ['Deprecated', 'Superseded', 'Retired', 'Rejected']) {
      assert.ok(
        validateFields('spec', { ...fields, status }).some((error) => error.includes('`status`'))
      );
    }
    for (const implementation of ['In Progress', 'Diverged', 'N/A']) {
      assert.ok(
        validateFields('spec', { ...fields, implementation }).some((error) =>
          error.includes('`implementation`')
        )
      );
    }
  });

  it('admits exactly the four spec fields and removes transition metadata and Core updated', () => {
    const fields = {
      aspect: 'security',
      kind: 'concept',
      status: 'Accepted',
      implementation: 'Partial',
    };
    for (const key of [
      'date',
      'updated',
      'status-changed',
      'current-guidance',
      'decision-evidence',
    ]) {
      assert.ok(
        validateFields('spec', { ...fields, [key]: '2026-11-16' }).some((error) =>
          error.includes(`\`${key}\``)
        )
      );
    }
    assert.ok(
      validateFields('core', { status: 'Accepted', updated: '2026-11-16' }).some((error) =>
        error.includes('`updated`')
      )
    );
    assert.deepEqual(validateFields('core', { status: 'Accepted', date: '2026-11-16' }), []);
    assert.throws(() => validateFields('spec-terminal', {}), /unknown documentation type/u);
  });

  it('requires an aspect and admits only Core basenames or process', () => {
    const fields = { implementation: 'Partial', kind: 'concept', status: 'Accepted' };
    assert.deepEqual(validateFields('spec', fields), ['`aspect` is required.']);
    const aspects = [
      'agent-session',
      'agent-supply',
      'architecture',
      'communication',
      'contract-evolution',
      'core-concepts',
      'doctrine',
      'evidence',
      'fault-tolerance',
      'generative-apps',
      'identity',
      'knowledge',
      'mediation',
      'policy',
      'protocol',
      'runtime-model',
      'sandbox',
      'security',
      'storage',
      'vault',
      'work-model',
      'process',
    ];
    for (const aspect of aspects) {
      assert.deepEqual(validateFields('spec', { ...fields, aspect }), [], aspect);
    }
    for (const aspect of ['README', 'AGENTS', 'model', '', 'Security', 12, ['security']]) {
      assert.ok(
        validateFields('spec', { ...fields, aspect }).some((error) => error.includes('`aspect`'))
      );
    }
  });

  it('accepts a canonical specification field set', () => {
    assert.deepEqual(
      validateFields('spec', {
        aspect: 'process',
        implementation: 'Partial',
        kind: 'concept',
        status: 'Accepted',
      }),
      []
    );
  });

  it('reports an unknown field', () => {
    const errors = validateFields('spec', {
      aspect: 'process',
      'applies-when': 'never',
      implementation: 'Partial',
      status: 'Accepted',
    });

    assert.ok(
      errors.some((error) => error.includes('unknown field') && error.includes('`applies-when`')),
      errors.join(' | ')
    );
  });

  it('reports a vocabulary field that its type does not permit', () => {
    const errors = validateFields('spec', {
      aspect: 'process',
      branch: '`codex/example`',
      implementation: 'Partial',
      status: 'Accepted',
    });

    assert.ok(
      errors.some((error) => error.includes('`branch`') && error.includes('not permitted')),
      errors.join(' | ')
    );
  });

  it('reports a missing required field', () => {
    const errors = validateFields('spec', {
      aspect: 'process',
      kind: 'concept',
      status: 'Accepted',
    });

    assert.deepEqual(errors, ['`implementation` is required.']);
  });

  it('requires an active specification to declare one kind from the closed set', () => {
    assert.deepEqual(
      validateFields('spec', { aspect: 'process', implementation: 'Partial', status: 'Accepted' }),
      ['`kind` is required.']
    );
    const errors = validateFields('spec', {
      aspect: 'process',
      implementation: 'Partial',
      kind: 'feature',
      status: 'Accepted',
    });
    assert.ok(
      errors.some((error) => error.includes('`kind`') && error.includes('"feature"')),
      errors.join(' | ')
    );
  });

  it('accepts a decision record and rejects a status outside its set', () => {
    assert.deepEqual(
      validateFields('decision', { date: '2026-09-24', decider: 'Engineer', status: 'Accepted' }),
      []
    );
    const errors = validateFields('decision', {
      date: '2026-09-24',
      decider: 'Engineer',
      status: 'Draft',
    });
    assert.ok(
      errors.some((error) => error.includes('`status`')),
      errors.join(' | ')
    );
  });

  it('reports a value outside a canonical set', () => {
    const errors = validateFields('spec', {
      aspect: 'process',
      implementation: 'Not started',
      kind: 'concept',
      status: 'Accepted',
    });

    assert.deepEqual(errors, [
      '`implementation` must use one canonical value; found "Not started".',
    ]);
  });

  it('reports a value implicitly coerced away from string, naming the received type', () => {
    // `1.10` is the YAML 1.2 core coercion the owning specification names: it
    // becomes the number 1.1 rather than staying the string the author wrote.
    const parsed = parseFrontmatter('---\nstatus: Accepted\nimplementation: 1.10\n---\n');
    const errors = validateFields('spec', parsed.fields);

    assert.equal(parsed.fields.implementation, 1.1);
    assert.ok(
      errors.some(
        (error) =>
          error.includes('`implementation`') &&
          error.includes('number') &&
          error.includes('1.1') &&
          error.includes('Quote')
      ),
      errors.join(' | ')
    );
  });

  it('reports an array value for a string-shaped field', () => {
    const errors = validateFields('spec', {
      aspect: 'process',
      implementation: 'Partial',
      status: ['Accepted', 'Draft'],
    });

    assert.ok(
      errors.some((error) => error.includes('`status`') && error.includes('array')),
      errors.join(' | ')
    );
  });

  it('accepts YYYY-MM-DD across centuries while rejecting a malformed date', () => {
    const errors = validateFields('role', {
      date: '2100-01-01',
      status: 'Accepted',
      updated: '2100-1-01',
    });

    assert.equal(errors.length, 1, errors.join(' | '));
    assert.ok(
      errors[0].includes('`updated`') && errors[0].includes('YYYY-MM-DD'),
      errors.join(' | ')
    );
  });

  it('throws for a documentation type outside the closed set', () => {
    assert.throws(() => validateFields('long-run-archive', {}), /long-run-archive/u);
  });
});

describe('field contract type set', () => {
  it('declares exactly the closed documentation type set', () => {
    const transitional = 'spec-terminal' in fieldSchemas ? ['spec-terminal'] : [];

    assert.deepEqual(
      Object.keys(fieldSchemas).sort(),
      [...DOCUMENTATION_TYPES, ...transitional].sort()
    );
  });

  it('keeps the shared accepted-status row for role, intent, platform reference, and manual', () => {
    for (const key of ['role', 'intent', 'platform-reference', 'manual']) {
      assert.deepEqual(schemaFieldNames(fieldSchemas[key]), {
        optional: ['date', 'updated'],
        required: ['status'],
      });
    }
  });
});
