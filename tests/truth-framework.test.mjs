// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { findUnregisteredAuthorityClaims } from '../scripts/lib/truth-model.mjs';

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
  write(root, 'package.json', '{"scripts":{"check:repo":"true"}}');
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

test('T1 checker reports duplicate Story IDs and Story collisions with target IDs', () => {
  const root = fixture();
  write(root, 'tests/stories/duplicate.story.md', story());
  write(root, 'tests/stories/collision.story.md', story().replace('id: fixture-story', 'id: C-W9'));
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const result = run('check-truth-envelope.mjs', ['--root', root]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /duplicate story ID fixture-story/u);
  assert.match(result.stdout, /story ID C-W9 collides with target/u);
});

test('T2 checker reports dangling Story premises and missing explicit Story enforcers', () => {
  const root = fixture();
  const path = join(root, 'tests/stories/fixture-story.story.md');
  writeFileSync(
    path,
    readFileSync(path, 'utf8')
      .replace(
        'enforced_by: []',
        'enforced_by: ["check:scripts/does-not-exist.mjs + check:pnpm missing-command"]'
      )
      .replace('premises: []', 'premises: [C-NOPE]')
  );
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const result = run('check-truth-envelope.mjs', ['--root', root]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /dangling story premise C-NOPE/u);
  assert.match(result.stdout, /missing check path scripts\/does-not-exist\.mjs/u);
  assert.match(result.stdout, /missing package command missing-command/u);
});

test('T3 checker resolves a named CI workflow path without inferring job coverage', () => {
  const root = fixture();
  write(
    root,
    'AGENTS.md',
    '| ID | Rule | Enforced-by | Traces to |\n|---|---|---|---|\n| V-7 | repository gate | check:pnpm check:repo + CI (`.github/workflows/missing.yml`) | RT-1 |\n'
  );
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const result = run('check-truth-envelope.mjs', ['--root', root]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /missing CI workflow \.github\/workflows\/missing\.yml/u);
  assert.doesNotMatch(result.stdout, /missing package command check:repo/u);
});

test('T4 registry includes WEB-D local rule rows and their count matches the table', () => {
  const root = fixture();
  write(
    root,
    'apps/web/AGENTS.md',
    '| ID | Rule | Enforced-by | Traces to |\n|---|---|---|---|\n| WEB-D1 | design surface | judgment | RT-1 |\n| WEB-D2 | human frame | judgment | RT-1 |\n| WEB-D3 | fidelity approval | judgment | RT-1 |\n'
  );
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const index = JSON.parse(readFileSync(join(root, 'docs/core/truth-index.json'), 'utf8'));
  assert.deepEqual(
    index.targets.filter((target) => target.kind === 'rule').map((target) => target.id),
    ['WEB-D1', 'WEB-D2', 'WEB-D3']
  );
});

test('T5 checker reports a rule row with empty traces as an orphan distinct from dangling', () => {
  const root = fixture();
  write(
    root,
    'AGENTS.md',
    '| ID | Rule | Enforced-by | Traces to |\n|---|---|---|---|\n| R-2 | orphan rule | judgment |  |\n'
  );
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const result = run('check-truth-envelope.mjs', ['--root', root]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /rule-without-trace R-2/u);
  assert.doesNotMatch(result.stdout, /dangling rule-trace target/u);
});

test('T6 generated-file check uses the implementation repository cwd from any caller cwd', () => {
  const result = spawnSync(
    process.execPath,
    [join(repoRoot, 'scripts/generate-truth-index.mjs'), '--check'],
    { cwd: tmpdir(), encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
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

// Authority census controls. Owners of the expected values: root AGENTS.md section DM (only the
// Intent, Rules, Core and Contract families hold authority; Reference and Generated documents hold
// none; DM-8 for `legacy:`), R-4 (a README may state local workflow), and the ENG-AUTHORITY-CENSUS-1205
// constraints C1-C4 (one lstat reader, real owners only, advisory census, no false negative).
function censusRoot(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'authority-census-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) write(root, path, `${text}\n`);
  return root;
}

const OWNER_HOMES = {
  'docs/product-vision.md': '# Product Vision', // DM Intent
  'docs/roles/builder.md': '# Builder', // DM Rules
  'docs/core/storage.md': '# Storage', // DM Core
  'docs/core/lifecycle-contract.json': '{}', // DM Contract
  'tests/stories/keep.story.md': '# Story', // DM Contract
};

function claimsByPath(root) {
  return findUnregisteredAuthorityClaims(root)
    .map(({ path, kind }) => `${path} ${kind}`)
    .sort();
}

test('census: each claim kind without an owner is reported and an owner in each authority family registers it', (t) => {
  const root = censusRoot(t, {
    ...OWNER_HOMES,
    'apps/must/README.md': 'Storage MUST keep every admitted receipt.',
    'apps/owns/README.md': 'The receipt journal owns Workspace recovery.',
    'apps/truth/README.md': 'The receipt table is the source of truth for Workspace writes.',
    'apps/rule/README.md': 'Receipts follow DA-2 when they change.',
    'apps/intent/README.md':
      'Storage MUST keep every admitted receipt ([vision](../../docs/product-vision.md)).',
    'apps/rules/README.md':
      'The receipt journal owns Workspace recovery (`docs/roles/builder.md`).',
    'apps/core/README.md':
      'The receipt table is the source of truth (`docs/core/storage.md#receipts`).',
    'apps/contract/README.md':
      'Receipts follow DA-2 (`docs/core/lifecycle-contract.json`, `tests/stories/keep.story.md`).',
    // C2: a target is normalized before it is classified, so an alias of a real owner registers.
    'apps/alias/README.md': 'Storage MUST keep every admitted receipt (`docs//core/./storage.md`).',
  });
  // C2 + DM: the first kind found names the claim; only the four uncited sentences remain.
  assert.deepEqual(claimsByPath(root), [
    'apps/must/README.md must',
    'apps/owns/README.md owns',
    'apps/rule/README.md rule-id',
    'apps/truth/README.md source-of-truth',
  ]);
});

test('census: R-4 local workflow stays out, local-looking product claims stay in', (t) => {
  const root = censusRoot(t, {
    'apps/green/README.md':
      'Before you run the local tests, you MUST run `pnpm install` in this directory.',
    'apps/green/AGENTS.md':
      '| ID | Rule | Enforced-by | Traces to |\n|---|---|---|---|\n| LOC-1 | Test files in this directory MUST use lowercase names. | judgment | D-P6 |',
    // C3: each sentence mentions local setup, yet states a product rule or an effect beyond the directory.
    'apps/serving/README.md':
      'For local setup in this directory, you MUST run `pnpm install` so that Core admits every Workspace writer.',
    'apps/effect/README.md':
      'You MUST run `node scripts/rotate-keys.mjs` from this directory for local tests.',
    'apps/writer/README.md': 'Locally, this package MUST be the only writer of membership records.',
    'apps/wrapped/README.md':
      'To run the local tests in this directory you must\nkeep every Workspace receipt in Core storage.',
  });
  assert.deepEqual(claimsByPath(root), [
    'apps/effect/README.md must',
    'apps/serving/README.md must',
    'apps/wrapped/README.md must',
    'apps/writer/README.md must',
  ]);
});

test('census: a legacy citation registers only inside the DM-8 archive and a symlinked owner never registers', (t) => {
  const root = censusRoot(t, {
    'docs/core/storage.md': '# Storage',
    'docs/specs/kept.md': '# Archived spec',
    'apps/archived/README.md': 'Storage MUST keep receipts (`legacy:docs/specs/kept.md:12`).',
    'apps/absent/README.md': 'Storage MUST keep receipts (`legacy:docs/specs/absent.md`).',
    'apps/live-path/README.md': 'Storage MUST keep receipts (legacy:docs/core/storage.md).',
    'apps/linked/README.md': 'Storage MUST keep receipts (`docs/core/linked.md`).',
  });
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('add', 'docs/specs/kept.md');
  git('tag', 'legacy-docs-20261205', git('write-tree')); // DM-8 archive tag
  rmSync(join(root, 'docs/specs'), { recursive: true });
  symlinkSync('storage.md', join(root, 'docs/core/linked.md'));
  // DM-8: only an archived file resolves; C1: a symlink is not a regular file, so it is no owner.
  assert.deepEqual(claimsByPath(root), [
    'apps/absent/README.md must',
    'apps/linked/README.md must',
    'apps/live-path/README.md must',
  ]);
});

test('census: the public checker stays green and reports the census count as advisory', () => {
  const root = fixture();
  write(root, 'apps/core/README.md', 'Storage MUST keep every admitted receipt.\n');
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const result = run('check-truth-envelope.mjs', ['--root', root]);
  // C4: the census is advisory while the live count is above 30.
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).advisory.authorityClaims, { total: 1, must: 1 });
});
