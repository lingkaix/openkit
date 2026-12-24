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
  write(
    root,
    'docs/core/story-acceptance.json',
    readFileSync(join(repoRoot, 'docs/core/story-acceptance.json'), 'utf8')
  );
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

test('generated truth-index Markdown tracks convergence-inventory.json and fails --check when stale', () => {
  const root = fixture();
  write(
    root,
    'docs/core/convergence-inventory.json',
    JSON.stringify(
      {
        concepts: [
          {
            id: 'sample_concept',
            atomicObject: 'A1',
            ownerModule: 'M2',
            spec: { heading: 'Sample', path: 'docs/core/vault.md', lineStart: 1, lineEnd: 1 },
            schemaTypes: [
              {
                kind: 'typescript-schema',
                symbol: 'sampleSchema',
                path: 'apps/core/contract.test.ts',
                lineStart: 1,
                lineEnd: 1,
              },
            ],
            tests: [],
          },
        ],
        duplicates: [
          {
            id: 'duplicate-sample',
            summary: 'Sample duplicate.',
            places: [{ label: 'Vault', path: 'docs/core/vault.md', lineStart: 1, lineEnd: 1 }],
          },
        ],
        stale: [],
        orphans: [],
      },
      null,
      2
    )
  );
  const generated = run('generate-truth-index.mjs', ['--root', root]);
  assert.equal(generated.status, 0, generated.stderr);
  const markdown = readFileSync(join(root, 'docs/core/truth-index.md'), 'utf8');
  assert.match(markdown, /\| `duplicates` \| 1 \|/u);
  assert.match(markdown, /\| `stale` \| 0 \|/u);
  assert.match(markdown, /\| `conceptsWithoutTest` \| 1 \|/u);
  assert.match(markdown, /\| `sample_concept` \| A1 \| M2 \|/u);
  assert.match(
    markdown,
    /- `duplicate-sample` — Sample duplicate\. Places: Vault `docs\/core\/vault\.md:1`\./u
  );
  assert.equal(run('generate-truth-index.mjs', ['--root', root, '--check']).status, 0);

  writeFileSync(join(root, 'docs/core/truth-index.md'), '# stale\n');
  const stale = run('generate-truth-index.mjs', ['--root', root, '--check']);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /docs\/core\/truth-index\.md is not current/u);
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

test('a Story cites an exact Core promise, and a missing promise or one that is only mentioned fails', () => {
  const root = fixture();
  write(
    root,
    'docs/core/vault.md',
    '# Vault\n\nThe form is `` (`A-VLT-2`; tier 1; enforced by: review) ``.\n\n- A secret MUST stay in Core. (`A-VLT-1`; tier 1; enforced by: review)\n- Nobody cites this one. (`A-VLT-3`; tier 2; enforced by: review)\n'
  );
  write(root, 'tests/stories/fixture-story.story.md', story(['C-W9', 'A-VLT-1']));
  const accepted = run('validate-story-schema.mjs', ['--root', root]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const green = run('check-truth-envelope.mjs', ['--root', root]);
  assert.equal(green.status, 0, green.stdout + green.stderr);
  const index = JSON.parse(readFileSync(join(root, 'docs/core/truth-index.json'), 'utf8'));
  assert.deepEqual(
    index.targets.filter((target) => target.kind === 'promise'),
    [{ id: 'A-VLT-1', kind: 'promise', source: 'docs/core/vault.md', projection: true }]
  );
  for (const missing of ['A-VLT-2', 'A-VLT-9']) {
    write(root, 'tests/stories/fixture-story.story.md', story(['C-W9', missing]));
    const rejected = run('validate-story-schema.mjs', ['--root', root]);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, new RegExp(`unknown owning ID: ${missing}`, 'u'));
    const envelope = run('check-truth-envelope.mjs', ['--root', root]);
    assert.equal(envelope.status, 1);
    assert.match(envelope.stdout, new RegExp(`unknown owning ID: ${missing}`, 'u'));
  }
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
  assert.equal(run('generate-truth-index.mjs', ['--root', root]).status, 0);
  const generated = JSON.parse(readFileSync(join(root, 'docs/core/truth-index.json'), 'utf8'));
  assert.ok(
    generated.gaps.some(
      (entry) =>
        entry.kind === 'legacy-citation' &&
        entry.id === 'legacy:docs/specs/20260529-l6_story_acceptance.md'
    )
  );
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

test('census: local workflow and local-looking product claims are both reported', (t) => {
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
  // Ruling CENSUS-SYNTAX S3: no locality exemption; S2(b): the LOC-1 row is its own home.
  assert.deepEqual(claimsByPath(root), [
    'apps/effect/README.md must',
    'apps/green/README.md must',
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
  // DM-8: only an archived file resolves; C1: a symlink is not a regular file, so it is no owner,
  // and the census reports it as an unsupported entry.
  assert.deepEqual(claimsByPath(root), [
    'apps/absent/README.md must',
    'apps/linked/README.md must',
    'apps/live-path/README.md must',
    'docs/core/linked.md unsupported',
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

test('census fix r1: linked truth sources of every reader end in a structured unsupported result, unread', (t) => {
  const root = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'truth-outside-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  // Each linked target lies outside the repository and carries a marker that would surface if read.
  writeFileSync(join(outside, 'doctrine.md'), '# Doctrine\n\n**D-P999** outside principle\n');
  writeFileSync(join(outside, 'source.ts'), 'it("[C-OUTSIDE] witness", () => {});\n');
  writeFileSync(join(outside, 'story.story.md'), story(['C-OUTSIDE']));
  rmSync(join(root, 'docs/engineering-doctrine.md'));
  symlinkSync(join(outside, 'doctrine.md'), join(root, 'docs/engineering-doctrine.md'));
  symlinkSync(join(outside, 'source.ts'), join(root, 'apps/linked.ts'));
  symlinkSync(join(outside, 'story.story.md'), join(root, 'tests/stories/linked.story.md'));
  const result = run('check-truth-envelope.mjs', ['--root', root]);
  // C1/C4: the public envelope completes with structured output and never reads a linked target.
  const output = JSON.parse(result.stdout);
  assert.equal(result.status, 1);
  assert.deepEqual(
    output.diagnostics
      .filter(({ class: kind }) => kind === 'unsupported')
      .map(({ message }) => message.split(':')[0])
      .sort(),
    ['apps/linked.ts', 'docs/engineering-doctrine.md', 'tests/stories/linked.story.md']
  );
  assert.doesNotMatch(result.stdout, /D-P999|C-OUTSIDE/u);
});

test('census fix r1: only a citation that names the owner of the claim registers it', (t) => {
  const root = censusRoot(t, {
    'AGENTS.md':
      '| ID | Rule | Enforced-by | Traces to |\n|---|---|---|---|\n| DA-2 | Retained data extends additively. | judgment | D-P4 |',
    'docs/core/storage.md': '# Storage',
    // Ruling CENSUS-SYNTAX S2: an owner phrase is prose and never registers.
    'apps/defined/README.md': 'Storage MUST keep receipts as defined in `docs/core/storage.md`.',
    // S2(b): a rule-ID link to the home that defines it registers.
    'apps/rule-link/README.md': 'Receipts MUST follow [DA-2](../../AGENTS.md) when they change.',
    'apps/disclaimed/README.md':
      'Storage MUST rotate keys, which is not owned by [Storage](../../docs/core/storage.md).',
    // S2(a): a sentence-final parenthetical of citations registers whatever the prose says.
    'apps/contrast/README.md':
      'Storage MUST drop receipts after a day, unlike (`docs/core/storage.md`).',
    'apps/incidental/README.md':
      'Core MUST keep receipts the way [storage](../../docs/core/storage.md) keeps sessions.',
    // S2(b): a rule-ID link registers only at the home that defines that rule ID.
    'apps/wrong-home/README.md': 'Receipts MUST follow [DA-3](../../AGENTS.md) when they change.',
  });
  assert.deepEqual(claimsByPath(root), [
    'apps/defined/README.md must',
    'apps/disclaimed/README.md must',
    'apps/incidental/README.md must',
    'apps/wrong-home/README.md must',
  ]);
});

test('census fix r1: local vocabulary never hides a normative sentence', (t) => {
  const root = censusRoot(t, {
    'apps/confined/README.md':
      'Test files in this directory MUST only use files in this directory.',
    'apps/no-use/README.md': 'This package MUST NOT use files from this directory for local tests.',
    // Ruling CENSUS-SYNTAX S3: a local tooling instruction with MUST NOT is reported too.
    'apps/tooling/README.md': 'You MUST NOT run `pnpm build` from this directory.',
  });
  assert.deepEqual(claimsByPath(root), [
    'apps/confined/README.md must',
    'apps/no-use/README.md must',
    'apps/tooling/README.md must',
  ]);
});

// Ruling CENSUS-SYNTAX controls (S1 envelope boundary, S2 two registration forms, S3 no locality).
test('census syntax S1: enumeration, parse and acceptance-table failures end in structured JSON', (t) => {
  const cases = [
    [
      'docs/roles',
      (root) => {
        rmSync(join(root, 'docs/roles'), { recursive: true });
        write(root, 'docs/roles', 'not a directory\n');
      },
      'unsupported',
    ],
    [
      'docs/core/lifecycle-contract.json',
      (root) => {
        write(root, 'docs/core/lifecycle-contract.json', '{ "transitions": [\n');
      },
      'parse',
    ],
    [
      'docs/core/story-acceptance.json',
      (root) => {
        rmSync(join(root, 'docs/core/story-acceptance.json'));
        mkdirSync(join(root, 'docs/core/story-acceptance.json'));
      },
      'unsupported',
    ],
  ];
  for (const [path, breakIt, diagnosticClass] of cases) {
    const root = fixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    breakIt(root);
    const result = run('check-truth-envelope.mjs', ['--root', root]);
    // S1: the envelope prints its JSON and names the failing path with a class.
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.ok(
      output.diagnostics.some((d) => d.path === path && d.class === diagnosticClass),
      `${path}: ${result.stdout}`
    );
  }
});

test('census syntax S2: only an owner parenthetical or a rule-ID home link registers a claim', (t) => {
  const root = censusRoot(t, {
    'AGENTS.md':
      '| ID | Rule | Enforced-by | Traces to |\n|---|---|---|---|\n| DA-2 | Retained data extends additively. | judgment | D-P4 |',
    'docs/core/storage.md': '# Storage',
    'apps/web/AGENTS.md':
      '| ID | Rule | Enforced-by | Traces to |\n|---|---|---|---|\n| WEB-D9 | Components MUST use bridge tokens. | judgment | D-P6 |',
    // S2(a) and S2(b) register.
    'apps/paren/README.md':
      'Storage MUST keep receipts ([Storage](../../docs/core/storage.md); `AGENTS.md`).',
    'apps/rule-link/README.md': 'Retained data MUST follow [DA-2](../../AGENTS.md).',
    // Every other form stays in the census.
    'apps/see/README.md': 'Storage MUST keep receipts; see [Storage](../../docs/core/storage.md).',
    'apps/inline/README.md': 'The [Storage](../../docs/core/storage.md) layer MUST keep receipts.',
    'apps/specified/README.md':
      'Storage MUST keep receipts as specified in [Storage](../../docs/core/storage.md).',
    'apps/not-governed/README.md':
      'Storage MUST keep receipts, not governed by [Storage](../../docs/core/storage.md).',
    'apps/extra-words/README.md': 'Storage MUST keep receipts (see `docs/core/storage.md`).',
    'apps/mid-sentence/README.md':
      'Storage MUST keep receipts (`docs/core/storage.md`) for every Workspace.',
  });
  assert.deepEqual(claimsByPath(root), [
    'apps/extra-words/README.md must',
    'apps/inline/README.md must',
    'apps/mid-sentence/README.md must',
    'apps/not-governed/README.md must',
    'apps/see/README.md must',
    'apps/specified/README.md must',
  ]);
});

test('census syntax S3: a local instruction with MUST and a mixed local and product sentence are reported', (t) => {
  const root = censusRoot(t, {
    'apps/local/README.md': 'You MUST run `pnpm test` in this directory.',
    'apps/mixed/README.md':
      'You MUST run `pnpm test` in this directory, and this package MUST NOT run files from this directory.',
    'apps/plain/README.md': 'Run `pnpm test` in this directory.',
  });
  // S3: no locality exemption; a plain imperative without a normative keyword is no claim.
  assert.deepEqual(claimsByPath(root), ['apps/local/README.md must', 'apps/mixed/README.md must']);
});
