// openkit-test-platform: posix
// Reviewer controls from the census compare review, kept as regression tests with the subject-side
// assertions only. Owners of the expected values: C1/C4 (one confined reader, structured unsupported
// result), C2 with root AGENTS.md section DM (only a citation of the real owner registers a claim),
// and C3 with R-4 (only local development or setup workflow is exempt).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkTruthModel, findUnregisteredAuthorityClaims } from '../scripts/lib/truth-model.mjs';

function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'census-compare-probe-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  function write(path, text) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${text}\n`);
  }
  return { parent, root, write };
}

test('linked source entries leave a structured unsupported result', (t) => {
  const { parent, root, write } = fixture(t);
  write('package.json', '{}');
  write('AGENTS.md', '# Rules');
  write('docs/roles/README.md', '# Roles');
  write('docs/product-vision.md', '# Product Vision');
  write('docs/engineering-doctrine.md', '# Doctrine');
  write('docs/core/lifecycle-contract.json', '{}');
  mkdirSync(join(root, 'apps/demo'), { recursive: true });
  writeFileSync(join(parent, 'outside.ts'), '// synthetic fixture only\n');
  symlinkSync(join(parent, 'outside.ts'), join(root, 'apps/demo/synthetic.ts'));
  const subject = checkTruthModel(root);
  assert.ok(
    subject.authorityClaims.some(
      (c) => c.kind === 'unsupported' && c.path === 'apps/demo/synthetic.ts'
    )
  );
});

test('a sentence that explicitly denies the cited owner stays unregistered', (t) => {
  const { root, write } = fixture(t);
  write('docs/core/storage.md', '# Storage\n\nStorage governs retained writes.');
  write(
    'apps/positive/README.md',
    'Storage MUST preserve retained writes ([Storage owner](../../docs/core/storage.md)).'
  );
  write(
    'apps/negative/README.md',
    'Storage MUST accept revoked writes, whose owner is not [Storage](../../docs/core/storage.md).'
  );
  const actual = findUnregisteredAuthorityClaims(root).map((c) => c.path);
  assert.deepEqual(actual, ['apps/negative/README.md']);
});

test('R-4 preserves three product rules, including runtime restrictions with local words', (t) => {
  const { root, write } = fixture(t);
  write(
    'apps/runtime-read/README.md',
    '# Runtime file authorization\n\nThis package MUST use only files in this directory.'
  );
  write(
    'apps/runtime-run/README.md',
    '# Runtime execution policy\n\nThis package MUST NOT run files from this directory.'
  );
  write(
    'apps/runtime-start/README.md',
    '# Serving admission\n\nLocally, you MUST run `node --test` before Core opens the serving route.'
  );
  write(
    'apps/setup/README.md',
    '# Local setup\n\nFor local setup, you MUST run `pnpm install` in this directory.'
  );
  const actual = findUnregisteredAuthorityClaims(root)
    .map((c) => c.path)
    .sort();
  // Ruling CENSUS-SYNTAX S3: the local setup instruction is reported too (TA-7 disposition).
  assert.deepEqual(actual, [
    'apps/runtime-read/README.md',
    'apps/runtime-run/README.md',
    'apps/runtime-start/README.md',
    'apps/setup/README.md',
  ]);
});
