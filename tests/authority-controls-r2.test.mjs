// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkTruthModel, findUnregisteredAuthorityClaims } from '../scripts/lib/truth-model.mjs';

function withFixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'authority-controls-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  return {
    parent,
    root,
    write(path, text) {
      const absolute = join(root, path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, text + '\n');
    },
  };
}

test('public envelope excludes linked rule files from the truth registry', (t) => {
  const { parent, root, write } = withFixture(t);
  write('package.json', '{"scripts":{}}');
  write('AGENTS.md', '# Root rules');
  write('docs/roles/README.md', '# Roles');
  write('docs/product-vision.md', '# Product Vision');
  write('docs/engineering-doctrine.md', '# Doctrine');
  write('docs/core/lifecycle-contract.json', '{}');
  mkdirSync(join(root, 'apps/demo'), { recursive: true });
  const syntheticRules = join(parent, 'outside-rules.md');
  writeFileSync(
    syntheticRules,
    '| ID | Rule | Enforced-by | Traces to |\n|---|---|---|---|\n| X-731 | Synthetic fixture rule | judgment | D-P731 |\n'
  );
  symlinkSync(syntheticRules, join(root, 'apps/demo/AGENTS.md'));

  const scan = checkTruthModel(root);
  assert.ok(
    scan.authorityClaims.some(
      ({ path, kind }) => path === 'apps/demo/AGENTS.md' && kind === 'unsupported'
    )
  );
  const outsideRuleRegistered = scan.model.targets.some(({ id }) => id === 'X-731');
  const outsideRuleReported = scan.diagnostics.some(({ message }) => message.includes('D-P731'));
  console.log({ outsideRuleRegistered, outsideRuleReported });
  assert.equal(outsideRuleRegistered || outsideRuleReported, false);
});

test('only an actual authority home clears an explicit claim', (t) => {
  const { root, write } = withFixture(t);
  write('docs/core/storage.md', '# Storage\n\nCore keeps admitted bytes.');
  write('docs/core/truth-index.json', '{}');
  write('packages/protocol/README.md', '# Reference guide');
  write('apps/valid/README.md', 'Core MUST keep admitted bytes (`docs/core/storage.md`).');
  write('apps/missing/README.md', 'Core MUST keep admitted bytes (`docs/core/missing.md`).');
  write(
    'apps/generated/README.md',
    'Core MUST keep admitted bytes (`docs/core/truth-index.json`).'
  );
  write(
    'apps/reference/README.md',
    'Core MUST keep admitted bytes (`packages/protocol/README.md`).'
  );
  write('apps/archived/README.md', 'Core MUST keep admitted bytes (legacy:).');
  const actual = findUnregisteredAuthorityClaims(root)
    .filter(({ kind }) => kind === 'must')
    .map(({ path }) => path)
    .sort();
  assert.deepEqual(actual, [
    'apps/archived/README.md',
    'apps/generated/README.md',
    'apps/missing/README.md',
    'apps/reference/README.md',
  ]);
});

test('file-local workflow exemption does not hide explicit product authority', (t) => {
  const { root, write } = withFixture(t);
  write('README.md', 'You MUST run `node --test` for this package.');
  write('apps/command-word/README.md', 'Storage MUST retain the exact `git` commit identity.');
  write('apps/hyphenated-id/README.md', 'Storage MUST reject an invalid `node-id`.');
  write('apps/inline-owner/README.md', 'The `ReceiptPublisher` owns access to all Workspaces.');
  write(
    'apps/local/AGENTS.md',
    [
      '| ID | Rule | Enforced-by | Traces to |',
      '|---|---|---|---|',
      '| WEB-D1 | Files in this directory MUST use lowercase names. | judgment | D-P6 |',
      '| WEB-D2 | All applications MUST preserve membership records. | judgment | D-P6 |',
    ].join('\n')
  );
  const actual = findUnregisteredAuthorityClaims(root)
    .map(({ path }) => path)
    .sort();
  // Ruling CENSUS-SYNTAX: S3 reports the local instruction in README.md; S2(b) registers the
  // WEB-D1 and WEB-D2 defining rows in their own home (TA-7 disposition in the unit ledger).
  assert.deepEqual(actual, [
    'README.md',
    'apps/command-word/README.md',
    'apps/hyphenated-id/README.md',
    'apps/inline-owner/README.md',
  ]);
});
