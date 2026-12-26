import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { namedTests, testTitles } from '../scripts/check-named-core-tests.mjs';

const script = fileURLToPath(new URL('../scripts/check-named-core-tests.mjs', import.meta.url));

function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function check(files) {
  const root = mkdtempSync(join(tmpdir(), 'check-named-core-tests-'));
  try {
    write(root, 'docs/core/vault.md', '# Vault\n');
    for (const [path, text] of Object.entries(files)) write(root, path, text);
    return spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a named case that exists passes, including an it.each title', () => {
  const result = check({
    'docs/core/storage.md':
      '- A store MUST stay. (`A-STO-1`; tier 1; enforced by: `apps/nanocore/src/storage/one.test.ts` case "keeps the store", `packages/protocol/src/two.test.ts` case "holds %s", review)\n',
    'apps/nanocore/src/storage/one.test.ts': "it('keeps the store', () => {});\n",
    'packages/protocol/src/two.test.ts': "it.each(['a'])('holds %s', () => {});\n",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /every named test case exists/);
});

test('a missing case name fails and names the Core line', () => {
  const result = check({
    'docs/core/storage.md':
      '- A store MUST stay. (`A-STO-1`; tier 1; enforced by: `apps/nanocore/src/storage/one.test.ts` case "old name", review)\n',
    'apps/nanocore/src/storage/one.test.ts': "it('keeps the store', () => {});\n",
  });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /docs\/core\/storage\.md:1 A-STO-1: missing test case apps\/nanocore\/src\/storage\/one\.test\.ts "old name"/
  );
});

test('a missing test file fails', () => {
  const result = check({
    'docs/core/storage.md':
      '- A store MUST stay. (`A-STO-1`; tier 1; enforced by: `apps/nanocore/src/storage/gone.test.ts` case "keeps the store", review)\n',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing test file apps\/nanocore\/src\/storage\/gone\.test\.ts/);
});

test('a commented-out case does not count as a named test', () => {
  const result = check({
    'docs/core/storage.md':
      '- A store MUST stay. (`A-STO-1`; tier 1; enforced by: `apps/nanocore/src/storage/one.test.ts` case "keeps the store", review)\n',
    'apps/nanocore/src/storage/one.test.ts':
      "// it('keeps the store', () => {});\nit('other case', () => {});\n",
  });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /missing test case apps\/nanocore\/src\/storage\/one\.test\.ts "keeps the store"/
  );
});

test('a describe group title does not count as a named test', () => {
  const result = check({
    'docs/core/storage.md':
      '- A store MUST stay. (`A-STO-1`; tier 1; enforced by: `apps/web/e2e/names-routes-search.spec.ts` case "old routes redirect", review)\n',
    'apps/web/e2e/names-routes-search.spec.ts':
      "test.describe('old routes redirect', () => {\n  test('/chat/:w/:t opens the Thread route as a Chat', async () => {});\n});\n",
  });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /missing test case apps\/web\/e2e\/names-routes-search\.spec\.ts "old routes redirect"/
  );
});

test('namedTests reads quoted cases after each test path', () => {
  assert.deepEqual(
    namedTests(
      '`apps/nanocore/src/a.test.ts` cases "one" and "two", packages/config-schema/src/b.test.ts "three", review'
    ),
    [
      { path: 'apps/nanocore/src/a.test.ts', cases: ['one', 'two'] },
      { path: 'packages/config-schema/src/b.test.ts', cases: ['three'] },
    ]
  );
});

test('testTitles reads it, test and it.each', () => {
  const titles = testTitles(
    [
      "it('plain', () => {});",
      'test("node", () => {});',
      "it.each(['x'])(",
      "  'holds %s',",
      '  () => {}',
      ');',
      "it.each<[string]>([['x']])('typed %s', () => {});",
      'it(`keeps ${' + 'name} as written`, () => {});',
      '',
    ].join('\n')
  );
  assert.deepEqual([...titles].sort(), [
    'holds %s',
    'keeps ${' + 'name} as written',
    'node',
    'plain',
    'typed %s',
  ]);
});

test('testTitles ignores comments, strings and non-test calls', () => {
  const titles = testTitles(
    "// it('retired', () => {});\nconst note = \"it('retired', () => {})\";\n/yes/.test('retired');\ntest.describe('old routes redirect', () => {});\n"
  );
  assert.deepEqual([...titles], []);
});
