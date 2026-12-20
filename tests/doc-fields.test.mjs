// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fieldSchemas, parseFrontmatter, validateFields } from '../scripts/lib/doc-fields.mjs';

describe('documentation frontmatter parser', () => {
  it('parses a frontmatter block and reports the body offset', () => {
    const result = parseFrontmatter('---\nstatus: Accepted\n---\n# Body\n');
    assert.equal(result.kind, 'frontmatter');
    assert.deepEqual(result.fields, { status: 'Accepted' });
    assert.equal(result.bodyOffset, 25);
  });

  it('reports absent and unterminated metadata explicitly', () => {
    assert.equal(parseFrontmatter('# Body\n').kind, 'absent');
    assert.equal(parseFrontmatter('---\nstatus: Accepted\n').kind, 'invalid');
  });

  it('keeps YAML scalar typing visible and accepts arrays of strings', () => {
    const typed = parseFrontmatter('---\ndate: 2026-01-02\nstatus: Accepted\n---\n');
    assert.equal(typeof typed.fields.date, 'string');
    const list = parseFrontmatter('---\nstatus: Accepted\n---\n');
    assert.equal(list.kind, 'frontmatter');
  });

  it('rejects nested mappings, anchors, aliases, multi-document streams, and duplicate keys', () => {
    for (const block of ['a:\n  b: c\n', 'a: &x v\n', 'a: *x\n', 'a: v\na: w\n']) {
      assert.equal(parseFrontmatter(`---\n${block}---\n`).kind, 'invalid', block);
    }
  });

  it('allows nested string mappings only on type-owned design-standard tokens', () => {
    const valid = parseFrontmatter(
      '---\ntokens:\n  color-roles:\n    accent: "--accent"\n  appearance:\n    mode:\n      dark: "dark"\n---\n',
      { type: 'design-standard' }
    );
    assert.equal(valid.kind, 'frontmatter');
    assert.deepEqual(valid.fields, {
      tokens: {
        'color-roles': { accent: '--accent' },
        appearance: { mode: { dark: 'dark' } },
      },
    });
    assert.equal(
      parseFrontmatter('---\nother:\n  nested: value\n---\n', { type: 'design-standard' }).kind,
      'invalid'
    );
    assert.equal(
      parseFrontmatter('---\ntokens:\n  bad: 42\n---\n', { type: 'design-standard' }).kind,
      'invalid'
    );
    assert.equal(
      parseFrontmatter('---\ntokens:\n  bad:\n    - item\n---\n', { type: 'design-standard' }).kind,
      'invalid'
    );
    assert.equal(
      parseFrontmatter('---\ntokens:\n  accent: "--accent"\n---\n', { type: 'core' }).kind,
      'invalid'
    );
  });
});

describe('documentation field schemas', () => {
  it('declares exactly the reset documentation type set', () => {
    assert.deepEqual(Object.keys(fieldSchemas).sort(), [
      'audit',
      'cookbook',
      'core',
      'decision',
      'design-standard',
      'index',
      'intent',
      'local-guide',
      'manual',
      'platform-reference',
      'role',
      'snapshot',
    ]);
  });

  it('accepts the root design-standard field set and rejects invalid values', () => {
    const valid = {
      name: 'OpenKit Web UI',
      kind: 'design.md',
      status: 'Accepted',
      updated: '2026-10-09',
      canonical: 'this file (repo root) is the single source of truth',
      sources: ['docs/product-vision.md'],
      tokens: { 'color-roles': { accent: '--accent' } },
    };
    assert.deepEqual(validateFields('design-standard', valid), []);
    assert.ok(
      validateFields('design-standard', { ...valid, kind: 'other' }).some((m) =>
        m.includes('canonical value')
      )
    );
    assert.ok(
      validateFields('design-standard', { ...valid, sources: [] }).some((m) =>
        m.includes('at least one non-empty string')
      )
    );
    assert.ok(
      validateFields('design-standard', { ...valid, tokens: {} }).some((m) =>
        m.includes('token mapping must not be empty')
      )
    );
  });

  it('accepts the reset decision field set', () => {
    assert.deepEqual(
      validateFields('decision', {
        status: 'Accepted',
        id: 'legacy_reset',
        date: '2026-12-05',
        level: 'L2',
        decider: 'engineer',
        ruling: 'ENG-LEGACY-OUT-1205',
      }),
      []
    );
  });

  it('rejects removed specification and change types', () => {
    assert.throws(() => validateFields('spec', {}), /unknown documentation type/);
    assert.throws(() => validateFields('change', {}), /unknown documentation type/);
  });

  it('reports unknown, unpermitted, missing, non-string, and noncanonical values', () => {
    assert.ok(
      validateFields('core', { status: 'Accepted', extra: 'x' }).some((m) =>
        m.includes('unknown field')
      )
    );
    assert.ok(
      validateFields('core', { status: 'Accepted', decider: 'x' }).some((m) =>
        m.includes('not permitted')
      )
    );
    assert.ok(validateFields('core', {}).some((m) => m.includes('`status` is required')));
    assert.ok(validateFields('core', { status: 1 }).some((m) => m.includes('must be a string')));
    assert.ok(
      validateFields('core', { status: 'Draft' }).some((m) => m.includes('canonical value'))
    );
  });

  it('accepts the shared accepted-status row for role, intent, platform reference, and manual', () => {
    for (const type of ['role', 'intent', 'platform-reference', 'manual']) {
      assert.deepEqual(validateFields(type, { status: 'Accepted' }), [], type);
    }
  });
});
