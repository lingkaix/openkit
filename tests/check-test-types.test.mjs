import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-test-types.mjs', import.meta.url));
const unbound = 'export const a: number = missing;\n';

/** Runs the check on one package with one test file. */
function check(text, { config = { include: ['*.ts'] }, compiler } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'check-test-types-'));
  try {
    const directory = join(root, 'packages/one');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'tsconfig.test.json'),
      JSON.stringify({ compilerOptions: { strict: true, types: [] }, ...config })
    );
    writeFileSync(join(directory, 'one.test.ts'), text);
    const args = [script, '--root', root];
    if (compiler) {
      writeFileSync(join(root, 'compiler'), compiler, { mode: 0o755 });
      args.push('--compiler', join(root, 'compiler'));
    }
    const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8' });
    return { status, stdout, stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a test file without a type error passes', () => {
  const result = check('export const a: number = 1;\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /test types: 0 error\(s\) in 1 packages/);
});

test('any type error fails with its place and error code', () => {
  const result = check(unbound);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\/one: 1 type error\(s\) in test files/);
  assert.match(
    result.stderr,
    /packages\/one\/one\.test\.ts:1:\d+ TS2304 Cannot find name 'missing'/
  );
});

test('a compile that checks nothing fails', () => {
  for (const config of [{ include: ['none/*.ts'] }, { files: [] }]) {
    const result = check(unbound, { config });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /the compile did not complete/);
  }
});

test('a compiler that dies after its first errors fails', () => {
  const line = "one.test.ts(1,25): error TS2304: Cannot find name 'missing'.";
  for (const status of [0, 1, 137]) {
    const compiler = `#!/bin/sh\necho "${line}"\nexit ${status}\n`;
    const result = check(unbound, { compiler });
    assert.equal(result.status, 1, `exit ${status}`);
    assert.match(result.stderr, /the compile did not complete/);
  }
});

/** Runs the check on two packages where one strict compile sees into the other package's files. */
function checkTwoProjects() {
  const root = mkdtempSync(join(tmpdir(), 'check-test-types-two-'));
  try {
    for (const [name, exactOptional] of [
      ['one', true],
      ['two', false],
    ]) {
      const directory = join(root, 'packages', name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, 'tsconfig.test.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            types: [],
            exactOptionalPropertyTypes: exactOptional,
            rootDir: '../..',
            module: 'nodenext',
            moduleResolution: 'nodenext',
          },
          include: ['*.ts'],
        })
      );
    }
    writeFileSync(
      join(root, 'packages/two/fixture.test.ts'),
      'export const fixture: { a?: number } = { a: undefined };\n'
    );
    writeFileSync(
      join(root, 'packages/one/one.test.ts'),
      "import { fixture } from '../two/fixture.test.js';\nexport const seen = fixture;\n"
    );
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, '--root', root], {
      encoding: 'utf8',
    });
    return { status, stdout, stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('an error only the stricter compile of another package sees fails under that compile', () => {
  const result = checkTwoProjects();
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const lines = result.stderr.split('\n').filter((line) => line.includes('TS2375'));
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], /packages\/two\/fixture\.test\.ts:1:\d+ TS2375/);
  assert.match(
    result.stderr,
    /packages\/one: 1 type error\(s\) in test files\n\s+packages\/two\/fixture\.test\.ts:1/
  );
  assert.doesNotMatch(result.stderr, /packages\/two: \d+ type error/);
});

test('two errors of one code on one line stay two', () => {
  const result = check('export const a: number = "wrong"; export const b: string = true;\n');
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.split('\n').filter((line) => line.includes('TS2322'));
  assert.equal(lines.length, 2, result.stderr);
  assert.notEqual(lines[0], lines[1]);
  assert.match(lines[0], /one\.test\.ts:1:\d+ TS2322/);
  assert.match(lines[1], /one\.test\.ts:1:\d+ TS2322/);
});

// docs/toolchain.md, test types. A project can compile successfully while omitting a test.
test('test membership follows project references and rejects a partly excluded suite', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'check-test-membership-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'packages/one');
  mkdirSync(dir, { recursive: true });
  const put = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
  put('package.json', { scripts: { typecheck: 'tsc -b' } });
  put('tsconfig.test.json', { include: ['*.test.ts'] });
  put('tsconfig.json', { files: [], references: [{ path: './tsconfig.browser.json' }] });
  put('tsconfig.browser.json', { include: ['*.spec.tsx'] });
  writeFileSync(join(dir, 'one.test.ts'), 'export {};');
  writeFileSync(join(dir, 'two.spec.tsx'), 'export {};');
  const run = () => spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
  const admitted = run();
  assert.equal(admitted.status, 0, admitted.stderr);
  writeFileSync(join(dir, 'outside.test.tsx'), unbound);
  const omitted = run();
  assert.equal(omitted.status, 1, omitted.stderr);
  assert.match(omitted.stderr, /packages\/one\/outside.test.tsx.*not included/);
  assert.doesNotMatch(omitted.stderr, /two.spec.tsx/);
  put('package.json', { scripts: { typecheck: 'tsc -p tsconfig.json --noEmit' } });
  writeFileSync(join(dir, 'two.spec.tsx'), unbound);
  const plain = run();
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /two.spec.tsx.*not included/);
});
