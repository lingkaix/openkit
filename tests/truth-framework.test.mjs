import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(import.meta.dirname, '..');

function run(script, args) {
  return spawnSync(process.execPath, [join(repoRoot, 'scripts', script), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

function write(root, path, text) {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, text);
}

function story(anchors = ['C-W9']) {
  return `---\nid: fixture-story\nkind: story\nowner: test-author\nlevel: L1\nenforced_by: []\npremises: []\nstatus: active\ntitle: Fixture story\npersona: evaluator\nentrypoint: cli\ndefault_tool: shell\ntimeout_seconds: 0\nrequires_real_provider: false\nrequires_real_codex: false\nanchors:\n${anchors.map((entry) => `  - ${entry}`).join('\n')}\n---\n\n# Fixture\n\n## Intent\nOne outcome.\n\n## Starting World\nA workspace exists.\n\n## Outcome Predicates\nThe outcome is visible.\n\n## Perturbations\nNone.\n\n## Integrity Invariants\nRecords stay readable.\n\n## Failure Triage Notes\nUse the lowest layer.\n`;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'truth-framework-'));
  write(root, 'package.json', '{"scripts":{}}');
  write(root, 'AGENTS.md', '# Rules\n');
  mkdirSync(join(root, 'docs/roles'), { recursive: true });
  write(root, 'docs/product-vision.md', '# Product Vision\n\n## 1. Purpose\n');
  write(
    root,
    'docs/engineering-doctrine.md',
    '# Doctrine\n\n## Ranked Trade-offs\n\n1. correctness\n\n## Next\n'
  );
  write(
    root,
    'docs/core/lifecycle-contract.json',
    JSON.stringify({
      transitions: [
        { id: 'W4', writer: 'owner' },
        { id: 'W6', writer: 'owner' },
        { id: 'W9', writer: 'owner' },
      ],
      protocols: [],
      premises: [],
      guarantees: [],
      retained_guarantees: [],
    })
  );
  write(root, 'docs/core/vault.md', '# Vault\n');
  write(root, 'tests/stories/fixture-story.story.md', story());
  write(root, 'apps/core/contract.test.ts', 'it("[C-W4/W6/W9] witness", () => {});\n');
  return root;
}

test('schema: generator emits one canonical Story envelope with derived traces and no duplicate story edge', () => {
  const root = fixture();
  const generated = run('generate-truth-index.mjs', ['--root', root]);
  assert.equal(generated.status, 0, generated.stderr);
  const index = JSON.parse(readFileSync(join(root, 'docs/core/truth-index.json'), 'utf8'));
  const unit = index.units.find((entry) => entry.envelope.id === 'fixture-story');
  assert.equal(unit.envelope.kind, 'story');
  assert.equal(unit.envelope.owner, 'test-author');
  assert.equal(unit.envelope.level, 'L1');
  assert.deepEqual(unit.envelope.traces, ['C-W9']);
  assert.equal(
    index.edges.some((edge) => edge.from === 'fixture-story'),
    false
  );
});

test('generated file check is byte equality and fails when the public output is stale', () => {
  const root = fixture();
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  writeFileSync(join(root, 'docs/core/truth-index.json'), '{}\n');
  const stale = run('generate-truth-index.mjs', ['--root', root, '--check']);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /not current/u);
});

test('checker resolves comma and slash test tags and reports a dangling target through the public command', () => {
  const root = fixture();
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const green = run('check-truth-envelope.mjs', ['--root', root]);
  assert.equal(green.status, 0, green.stdout + green.stderr);
  write(
    root,
    'apps/core/contract.test.ts',
    'it("[C-W4/W6/W9] witness", () => {});\nit("[C-X] missing", () => {});\n'
  );
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const red = run('check-truth-envelope.mjs', ['--root', root]);
  assert.equal(red.status, 1);
  assert.match(red.stdout, /dangling test-tag target C-X/u);
});

test('Story metadata has no contracts dual format and accepts legacy and unresolved gap markers', () => {
  const root = fixture();
  write(
    root,
    'tests/stories/fixture-story.story.md',
    story([
      'C-W9',
      'legacy:docs/specs/20260529-l6_story_acceptance.md',
      'unresolved:docs/core/vault.md',
    ])
  );
  const accepted = run('validate-story-schema.mjs', ['--root', root]);
  assert.equal(accepted.status, 0, accepted.stderr);
  const text = readFileSync(join(root, 'tests/stories/fixture-story.story.md'), 'utf8');
  write(
    root,
    'tests/stories/fixture-story.story.md',
    text.replace(
      'anchors:\n  - C-W9\n  - legacy:docs/specs/20260529-l6_story_acceptance.md\n  - unresolved:docs/core/vault.md',
      'contracts: legacy:docs/specs/20260529-l6_story_acceptance.md'
    )
  );
  const rejected = run('validate-story-schema.mjs', ['--root', root]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /anchors|unrecognized key|contracts/u);
});

test('zero timeout is valid and fractional timeout is rejected by the public schema command', () => {
  const root = fixture();
  assert.equal(run('validate-story-schema.mjs', ['--root', root]).status, 0);
  const path = join(root, 'tests/stories/fixture-story.story.md');
  writeFileSync(
    path,
    readFileSync(path, 'utf8').replace('timeout_seconds: 0', 'timeout_seconds: 1.5')
  );
  const rejected = run('validate-story-schema.mjs', ['--root', root]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /timeout_seconds/u);
});

test('Omni public plan pins the exact commit, version, and validate-help evidence command', () => {
  const result = run('check-omni-validate.mjs', ['--print-plan']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    repository: 'https://github.com/lingkaix/omni-knowledge.git',
    commit: '684fb7fa0774a577c478ddb8c6ac3cb444a74dc4',
    expectedVersion: 'omni 0.1.0',
    evidenceCommand: 'omni validate --help',
  });
});
