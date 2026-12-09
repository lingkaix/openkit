// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { findUnregisteredAuthorityClaims } from '../scripts/lib/truth-model.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const envelopeCli = join(repoRoot, 'scripts/check-truth-envelope.mjs');
const storyAcceptance = readFileSync(join(repoRoot, 'docs/core/story-acceptance.json'), 'utf8');
const ruleTableHeader = '| ID | Rule | Enforced-by | Traces to |\n|---|---|---|---|\n';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'authority-r3-controls-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text + '\n');
  };
  return { root, write };
}

test('DM allows links to a real Core owner and keeps non-authority homes visible', (t) => {
  const { root, write } = fixture(t);
  write('docs/core/storage.md', '# Storage\n\nCore retains admitted records.');
  write('docs/core/truth-index.md', '# Generated truth index');
  write('tests/stories/README.md', '# Story workflow reference');
  for (const [name, cited] of [
    ['valid', 'docs/core/storage.md'],
    ['generated-alias', 'docs/core//truth-index.md'],
    ['story-guide', 'tests/stories/README.md'],
    ['invalid-archive', 'legacy:package.json'],
  ]) {
    write(`apps/${name}/README.md`, `Core MUST retain admitted records (\`${cited}\`).`);
  }
  const actual = findUnregisteredAuthorityClaims(root)
    .map(({ path }) => path)
    .sort();
  assert.deepEqual(actual, [
    'apps/generated-alias/README.md',
    'apps/invalid-archive/README.md',
    'apps/story-guide/README.md',
  ]);
});

test('R-4 leaves product ownership and serving preconditions in the census', (t) => {
  const { root, write } = fixture(t);
  write(
    'apps/ownership/README.md',
    'This package owns deployment-wide admission and all Workspace recovery.'
  );
  write(
    'apps/file-mention/README.md',
    'Core MUST deny User reads from this file unless the requested Workspace is admitted.'
  );
  write(
    'apps/runtime-command/README.md',
    'NanoCore MUST run `node reconcile.mjs` before admitting any Workspace writer.'
  );
  write(
    'apps/local-setup/README.md',
    'To run the local tests, you MUST run `pnpm test` from this directory.'
  );
  const actual = findUnregisteredAuthorityClaims(root)
    .map(({ path }) => path)
    .sort();
  // Ruling CENSUS-SYNTAX S3: the local setup instruction is reported too (TA-7 disposition).
  assert.deepEqual(actual, [
    'apps/file-mention/README.md',
    'apps/local-setup/README.md',
    'apps/ownership/README.md',
    'apps/runtime-command/README.md',
  ]);
});

function envelopeFixture(t) {
  const { root, write } = fixture(t);
  write('package.json', '{}');
  write(
    'AGENTS.md',
    `# Root rules\n\n${ruleTableHeader}| DA-2 | Keep records. | judgment | PREM |\n| CRC-1 | Keep records. | judgment | PREM |`
  );
  write('docs/roles/README.md', '# Roles');
  write('docs/product-vision.md', '# Product Vision');
  write('docs/engineering-doctrine.md', '# Engineering Doctrine');
  write('docs/core/lifecycle-contract.json', '{}');
  write('docs/core/story-acceptance.json', storyAcceptance);
  return { root, write };
}

function runEnvelopeDiagnostic(root, path, kind) {
  const child = spawnSync(process.execPath, [envelopeCli, '--root', root], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  const result = JSON.parse(child.stdout);
  const found = result.diagnostics.find(
    (entry) => entry.path === path && (!kind || entry.class === kind)
  );
  assert.ok(found?.class && found.message, JSON.stringify(result.diagnostics));
  return found;
}

test('S1 guard: unreadable regular generated index', (t) => {
  const { root, write } = envelopeFixture(t);
  write('docs/core/truth-index.json', '{}');
  chmodSync(join(root, 'docs/core/truth-index.json'), 0o000);
  runEnvelopeDiagnostic(root, 'docs/core/truth-index.json');
});

test('S1 guard: malformed Story YAML names its repository path as a field', (t) => {
  const { root, write } = envelopeFixture(t);
  const path = 'tests/stories/control/broken.story.md';
  write(path, '---\nid: [\n---\n');
  runEnvelopeDiagnostic(root, path);
});

test('S2: link-shaped code, image syntax, and escaped link stay reported', (t) => {
  const { root, write } = envelopeFixture(t);
  const cases = {
    'actual-link': 'Storage MUST retain records [DA-2](../AGENTS.md).',
    code: 'Storage MUST retain records `[DA-2](../AGENTS.md)`.',
    image: 'Storage MUST retain records ![DA-2](../AGENTS.md).',
    'escaped-link': 'Storage MUST retain records \\[DA-2](../AGENTS.md).',
  };
  for (const [name, claim] of Object.entries(cases)) write(`manual/${name}.md`, claim);
  const claims = findUnregisteredAuthorityClaims(root).filter((entry) =>
    entry.path.startsWith('manual/')
  );
  assert.deepEqual(
    claims.map(({ path }) => path),
    ['manual/code.md', 'manual/escaped-link.md', 'manual/image.md']
  );
});

test('S3: an owner citation for a lowercase-start sentence does not clear the previous sentence', (t) => {
  const { root, write } = envelopeFixture(t);
  write(
    'manual/sentences.md',
    'Storage MUST retain records. workspace.create MUST assign the notebook owner (`AGENTS.md`).'
  );
  const claims = findUnregisteredAuthorityClaims(root).filter((entry) =>
    entry.path.startsWith('manual/')
  );
  assert.deepEqual(
    claims.map(({ claim }) => claim),
    ['Storage MUST retain records.']
  );
});

test('S3: a rule identifier in the rule collection is reported without a citation', (t) => {
  const { root, write } = envelopeFixture(t);
  write('manual/rule-id.md', 'See CRC-1.');
  const claims = findUnregisteredAuthorityClaims(root).filter(
    (entry) => entry.path === 'manual/rule-id.md'
  );
  assert.deepEqual(
    claims.map(({ claim }) => claim),
    ['See CRC-1.']
  );
});
