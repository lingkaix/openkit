import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-test-types.mjs', import.meta.url));
const unbound = 'export const a: number = missing;\n';
const mismatch = "export const b: number = 'text';\n";

/** Runs the check on one package with one test file, with the known errors of that package. */
function check(
  text,
  baseline = {},
  { options = [], config = { include: ['*.ts'] }, compiler } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'check-test-types-'));
  try {
    const directory = join(root, 'packages/one');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'tsconfig.test.json'),
      JSON.stringify({ compilerOptions: { strict: true, types: [] }, ...config })
    );
    writeFileSync(join(directory, 'one.test.ts'), text);
    const list = join(root, 'baseline.json');
    writeFileSync(list, JSON.stringify(baseline));
    const args = [script, '--root', root, '--baseline', list, ...options];
    if (compiler) {
      writeFileSync(join(root, 'compiler'), compiler, { mode: 0o755 });
      args.push('--compiler', join(root, 'compiler'));
    }
    const { status, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8' });
    return { status, stderr, baseline: JSON.parse(readFileSync(list, 'utf8')) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a test file without a type error passes', () => {
  const result = check('export const a: number = 1;\n');
  assert.equal(result.status, 0, result.stderr);
});

test('a new type error fails with its place', () => {
  const result = check(unbound);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\/one: 1 errors TS2304 in test files \(at most 0\)/);
  assert.match(result.stderr, /packages\/one\/one\.test\.ts:1 Cannot find name 'missing'/);
});

test('a known error passes, and its room goes to no error of another kind', () => {
  const known = { 'packages/one': { TS2304: 1 } };
  assert.equal(check(unbound, known).status, 0);
  assert.match(check(mismatch, known).stderr, /1 errors TS2322 in test files \(at most 0\)/);
});

test('--update removes a repaired error and never adds one', () => {
  const known = { 'packages/one': { TS2304: 2 } };
  const update = { options: ['--update'] };
  assert.deepEqual(check(unbound, known, update).baseline, { 'packages/one': { TS2304: 1 } });
  assert.deepEqual(check(mismatch, known, update).baseline, known);
});

test('a compile that checks nothing fails, whatever is known', () => {
  for (const config of [{ include: ['none/*.ts'] }, { files: [] }]) {
    const result = check(unbound, { 'packages/one': { TS18002: 1, TS18003: 1 } }, { config });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /the compile did not complete/);
  }
});

test('a compiler that dies after its first errors fails, and lowers no count', () => {
  const known = { 'packages/one': { TS2304: 2 } };
  const line = "one.test.ts(1,25): error TS2304: Cannot find name 'missing'.";
  for (const status of [0, 2, 137]) {
    const compiler = `#!/bin/sh\necho "${line}"\nexit ${status}\n`;
    const result = check(unbound, known, { options: ['--update'], compiler });
    assert.equal(result.status, 1, `exit ${status}`);
    assert.match(result.stderr, /the compile did not complete/);
    assert.deepEqual(result.baseline, known);
  }
});
