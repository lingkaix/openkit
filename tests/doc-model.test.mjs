// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { checkDocIndex, generateDocIndex, writeDocIndex } from '../scripts/generate-doc-index.mjs';
import {
  changedGuidanceErrors,
  classifyDocuments,
  countRootWords,
  ROOT_BYTE_LIMIT,
  ROOT_WORD_CEILING,
  rootByteLimitErrors,
  rootWordCeilingErrors,
  validateDocModel,
} from '../scripts/validate-doc-model.mjs';

import { repository } from './support/git-repository.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const roots = new Set();
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

const decision = `---
status: Accepted
id: sample_decision
date: "2026-01-02"
level: L1
decider: engineer
ruling: ENG-SAMPLE
---
# Sample Decision

## Question

Which form records the decision?

## Options

- Keep the old record form. Rejected: it does not carry the reset fields.
- Use the reset form. Chosen.

## Criteria

- D-P9.

## Choice

Use the reset form.

## Premises

- The owner exists.

## Effects

- docs/core/model.md

## Reasoning

The reset form names its question, choice, and effects directly.
`;

const designStandard = `---
name: OpenKit Web UI
kind: design.md
status: Accepted
updated: 2026-10-09
canonical: this file (repo root) is the single source of truth for OpenKit Web UI design
sources:
  - docs/product-vision.md
tokens:
  color-roles:
    accent: "--accent-background-color-default"
---

# OpenKit — Design Guide (DESIGN.md)

This is the durable, canonical design guide for the OpenKit Web UI.
`;

function write(root, path, content) {
  const target = join(root, path);
  mkdirSync(resolve(target, '..'), { recursive: true });
  writeFileSync(target, content);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'doc-model-'));
  roots.add(root);
  write(root, 'AGENTS.md', '# Rules\n');
  write(
    root,
    'docs/engineering-doctrine.md',
    '---\nstatus: Accepted\n---\n# Doctrine\n\nOwns intent.\n'
  );
  write(
    root,
    'docs/product-vision.md',
    '---\nstatus: Accepted\n---\n# Vision\n\nOwns product intent.\n'
  );
  write(root, 'docs/core/model.md', '---\nstatus: Accepted\n---\n# Model\n\nOwns one concept.\n');
  write(
    root,
    'docs/roles/reviewer.md',
    '---\nstatus: Accepted\n---\n# Reviewer\n\nReviews work.\n'
  );
  write(
    root,
    'docs/audits/20260102-sample_reading.md',
    '# Sample Reading\n\nObserved with owner `legacy:docs/specs/20260101-sample_design.md`.\n'
  );
  write(root, 'docs/decisions/20260102-sample_decision.md', decision);
  write(root, 'docs/cookbooks/setup.md', '# Setup\n\nSteps.\n');
  write(root, 'docs/cookbooks/README.md', '# Cookbooks\n');
  write(
    root,
    'docs/manual/operating.en.md',
    '---\nstatus: Accepted\n---\n# Operating\n\nUse the product.\n'
  );
  writeDocIndex(root);
  return root;
}

describe('documentation model validator', () => {
  it('accepts a minimal reset-model fixture', () => {
    assert.deepEqual(validateDocModel(fixture()), []);
  });

  it('rejects a document outside the closed type set', () => {
    const root = fixture();
    write(root, 'docs/unowned.md', '# Unowned\n');
    assert.ok(validateDocModel(root).some((error) => error.includes('unknown documentation type')));
  });

  it('rejects the removed specification and change families as unknown documents', () => {
    const root = fixture();
    write(root, 'docs/specs/20260101-old.md', '# Old\n');
    write(root, 'docs/changes/202601010000000001-old.md', '# Old\n');
    const errors = validateDocModel(root);
    assert.ok(errors.some((error) => error.startsWith('docs/specs/')));
    assert.ok(errors.some((error) => error.startsWith('docs/changes/')));
  });

  it('rejects a missing repository Markdown target', () => {
    const root = fixture();
    write(
      root,
      'docs/core/model.md',
      '---\nstatus: Accepted\n---\n# Model\n\nSee `docs/core/missing.md`.\n'
    );
    assert.ok(validateDocModel(root).some((error) => error.includes('docs/core/missing.md')));
  });

  it('ignores legacy archive markers as repository links', () => {
    const root = fixture();
    write(
      root,
      'docs/core/model.md',
      '---\nstatus: Accepted\n---\n# Model\n\nSee `legacy:docs/specs/20260101-missing.md`.\n'
    );
    assert.equal(
      validateDocModel(root).some((error) => error.includes('legacy:docs/specs')),
      false
    );
  });

  it('requires core metadata and permits metadata-free cookbooks', () => {
    const root = fixture();
    write(root, 'docs/core/model.md', '# Model\n');
    const errors = validateDocModel(root);
    assert.ok(errors.some((error) => error.startsWith('docs/core/model.md:')));
    assert.ok(!errors.some((error) => error.startsWith('docs/cookbooks/setup.md:')));
  });

  it('checks decision headings and supersession metadata', () => {
    const root = fixture();
    write(
      root,
      'docs/decisions/20260102-sample_decision.md',
      decision.replace('## Reasoning', '## Reasoning\n\nText.\n\n## Extra')
    );
    assert.ok(
      validateDocModel(root).some((error) => error.includes('decision records use exactly'))
    );
    write(
      root,
      'docs/decisions/20260102-sample_decision.md',
      decision.replace('status: Accepted', 'status: Superseded')
    );
    assert.ok(validateDocModel(root).some((error) => error.includes('superseded-by')));
  });

  it('requires an audit owner link or archived owner marker', () => {
    const root = fixture();
    write(root, 'docs/audits/20260102-sample_reading.md', '# Reading\n\nNo owner.\n');
    assert.ok(
      validateDocModel(root).some((error) => error.includes('archived specification or rule owner'))
    );
  });

  it('enforces manual language suffixes and canonical translations', () => {
    const root = fixture();
    write(root, 'docs/manual/plain.md', '# Plain\n');
    assert.ok(validateDocModel(root).some((error) => error.includes('language suffix')));
    write(root, 'docs/manual/plain.md', '# Plain\n');
    write(root, 'docs/manual/orphan.zh.md', '---\nstatus: Accepted\n---\n# Orphan\n');
    assert.ok(validateDocModel(root).some((error) => error.includes('canonical')));
  });

  it('rejects a translated manual whose canonical sibling is a symlink', () => {
    const root = fixture();
    write(root, 'external.en.md', '---\nstatus: Accepted\n---\n# External\n');
    rmSync(join(root, 'docs/manual/operating.en.md'));
    symlinkSync(join(root, 'external.en.md'), join(root, 'docs/manual/operating.en.md'));
    write(root, 'docs/manual/operating.zh.md', '---\nstatus: Accepted\n---\n# Operating\n');
    assert.ok(
      validateDocModel(root).some(
        (error) => error.includes('docs/manual/operating.zh.md') && error.includes('canonical')
      )
    );
  });

  it('checks links in local rule files without an AGENTS exemption', () => {
    const root = fixture();
    write(root, 'docs/core/AGENTS.md', '# Core Rules\n\nSee `docs/core/missing-owner.md`.\n');
    assert.ok(
      validateDocModel(root).some(
        (error) => error.startsWith('docs/core/AGENTS.md:') && error.includes('missing-owner.md')
      )
    );
  });

  it('refuses a link of the operations Skill to a file that its package does not hold', () => {
    const root = fixture();
    const guide = 'skills/openkit-ops/references/operating.en.md';
    write(root, 'docs/core/model.md', '# Model\n');
    write(root, guide, '# Operating\n\n[Model](../../../docs/core/model.md)\n');
    const outside = (error) => error.startsWith(guide) && error.includes('packaged without');
    assert.ok(validateDocModel(root).some(outside));
    write(root, guide, '# Operating\n\n[Model](https://example.com/docs/core/model.md)\n');
    assert.ok(!validateDocModel(root).some(outside));
  });

  it('resolves escaped source filenames and fragments in top-level guides', () => {
    const root = fixture();
    write(
      root,
      'apps/README.md',
      '# Guide\n\n[Source](./source%20file.ts#entry)\n[Document](../docs/core/model.md#rules)\n'
    );
    let errors = validateDocModel(root);
    assert.ok(errors.some((error) => error.includes('source') && error.includes('file.ts')));
    write(root, 'apps/source file.ts', '// Source\n');
    write(root, 'docs/core/model.md', '---\nstatus: Accepted\n---\n# Model\n\n## Rules\n\nRule.\n');
    errors = validateDocModel(root);
    assert.ok(!errors.some((error) => error.startsWith('apps/README.md:')), errors.join('\n'));
  });
  it('admits root DESIGN.md as design-standard without adding a general root-file mechanism', () => {
    const committed = classifyDocuments(repoRoot);
    assert.ok(
      committed.some(
        (document) => document.path === 'DESIGN.md' && document.type === 'design-standard'
      )
    );

    const root = fixture();
    write(root, 'DESIGN.md', designStandard);
    write(root, 'OTHER.md', '# Unclassified Root\n');
    writeDocIndex(root);
    assert.deepEqual(validateDocModel(root), []);
    const classified = classifyDocuments(root);
    assert.ok(
      classified.some(
        (document) => document.path === 'DESIGN.md' && document.type === 'design-standard'
      )
    );
    assert.equal(
      classified.some((document) => document.path === 'OTHER.md'),
      false
    );
    const index = generateDocIndex(root);
    assert.ok(index.includes('## Design Standard'));
    assert.ok(
      index.includes(
        '- `DESIGN.md` — This is the durable, canonical design guide for the OpenKit Web UI.'
      )
    );

    write(root, 'docs/DESIGN.md', designStandard);
    assert.ok(
      validateDocModel(root).some(
        (error) =>
          error.startsWith('docs/DESIGN.md:') && error.includes('unknown documentation type')
      )
    );
    rmSync(join(root, 'docs/DESIGN.md'));

    write(root, 'DESIGN.md', '# Missing Frontmatter\n');
    assert.ok(validateDocModel(root).some((error) => error.startsWith('DESIGN.md:')));
  });
});

describe('documentation index generator', () => {
  it('generates deterministic output without removed families', () => {
    const root = fixture();
    const first = generateDocIndex(root);
    assert.equal(first, generateDocIndex(root));
    assert.ok(!first.includes('## Specifications'));
    assert.ok(!first.includes('## Change Plans'));
    assert.ok(first.includes('## Core Model'));
    assert.ok(first.includes('## Decision Records'));
  });

  it('rejects a root rule file above the gov-docs-eval word ceiling', () => {
    assert.ok(countRootWords(repoRoot) <= ROOT_WORD_CEILING);
    assert.deepEqual(rootWordCeilingErrors(repoRoot), []);
    const root = fixture();
    write(root, 'AGENTS.md', `${'word '.repeat(ROOT_WORD_CEILING + 1)}\n`);
    const errors = rootWordCeilingErrors(root);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /gov-docs-eval ceiling/u);
    assert.match(errors[0], new RegExp(String(ROOT_WORD_CEILING), 'u'));
  });

  it('rejects a root rule file at or above 16384 UTF-8 bytes, counting bytes not characters', () => {
    assert.equal(ROOT_BYTE_LIMIT, 16384);
    assert.deepEqual(rootByteLimitErrors(repoRoot), []);
    const root = fixture();
    const errorsFor = (content) => {
      write(root, 'AGENTS.md', content);
      return rootByteLimitErrors(root);
    };
    assert.deepEqual(errorsFor('a'.repeat(16383)), []);
    for (const size of [16384, 16385]) {
      const errors = errorsFor('a'.repeat(size));
      assert.equal(errors.length, 1);
      assert.match(errors[0], new RegExp(`has ${size} UTF-8 bytes; it must stay below 16384`, 'u'));
    }
    // 5461 three-byte characters are 16383 bytes; one more ASCII byte reaches the limit at 5462 characters.
    assert.deepEqual(errorsFor('\u4e2d'.repeat(5461)), []);
    assert.match(errorsFor(`${'\u4e2d'.repeat(5461)}a`)[0] ?? '', /has 16384 UTF-8 bytes/u);
  });

  it('detects index drift and writes the projection', () => {
    const root = fixture();
    write(root, 'docs/INDEX.md', '# stale\n');
    assert.equal(checkDocIndex(root).current, false);
    writeDocIndex(root);
    assert.equal(checkDocIndex(root).current, true);
  });
});

// AGENTS.md TC-2 and T-3. Keep historical examples and Markdown structure out of the command gate.
it('checks added guide commands and soft paragraph breaks while retaining structured examples', (t) => {
  const r = repository(t);
  const guide = join(r.dir, 'README.md');
  writeFileSync(guide, 'old wrapped\nparagraph\n\n');
  r.base = r.commit('existing stock');
  mkdirSync(join(r.dir, 'scripts'));
  writeFileSync(join(r.dir, 'scripts/repo-init.sh'), 'mise exec -- pnpm install\n');
  const before = 'old wrapped\nparagraph\n\n- one\n- two\n\n| a | b |\n|---|---|\n| c | d |\n\n';
  writeFileSync(
    guide,
    before +
      'Use shims. Avoid the `mise exec --` prefix.  \nExplicit break.\n\n```text\nfirst\nsecond\n```\n'
  );
  const check = () => changedGuidanceErrors(r.dir, { OPENKIT_CHANGE_BASE: r.base });
  assert.deepEqual(check(), []);
  writeFileSync(
    guide,
    `${before}This sentence\ncontinues here.\n\n\`\`\`bash\nmise exec -- pnpm build\n\`\`\`\n`
  );
  writeFileSync(join(r.dir, 'scripts/run.sh'), 'set -e\nmise run test\n');
  const findings = check();
  assert.equal(findings.length, 3);
  assert.match(findings.join('\n'), /README.md:\d+: T-3/);
  assert.match(findings.join('\n'), /README.md:\d+: TC-2/);
  assert.match(findings.join('\n'), /scripts\/run.sh:2: TC-2/);
});
