import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { findUnregisteredAuthorityClaims } from '../scripts/lib/truth-model.mjs';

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
