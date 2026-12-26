import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-storage-path.mjs', import.meta.url));
const write = (table) => `export const write = (tx) => tx.run(\`UPDATE ${table} SET a = ?\`, 1);\n`;

/** Runs the check on a tree of NanoCore source files, with the known violations of that tree. */
function check(files, baseline = {}, ...options) {
  const root = mkdtempSync(join(tmpdir(), 'check-storage-path-'));
  try {
    const all = { 'baseline.json': JSON.stringify(baseline) };
    for (const [file, text] of Object.entries(files)) all[`apps/nanocore/src/${file}`] = text;
    for (const [file, text] of Object.entries(all)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    const list = join(root, 'baseline.json');
    const args = [script, '--root', root, '--baseline', list, ...options];
    const { status, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8' });
    return { status, stderr, baseline: JSON.parse(readFileSync(list, 'utf8')) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('one file may write a table in several places, and another file another table', () => {
  const result = check({ 'auth/a.ts': write('users').repeat(2), 'auth/b.ts': write('goals') });
  assert.equal(result.status, 0, result.stderr);
});

test('a second file that writes a table fails, and both files are named', () => {
  const result = check({ 'auth/a.ts': write('users'), 'workspace/b.ts': write('users') });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /table users: several-writers 2 \(at most 0\), at auth\/a\.ts:1, workspace\/b\.ts:1:/
  );
});

test('a known second writer passes, and its entry goes away with it', () => {
  const known = { 'table users': { 'several-writers': 2 } };
  const files = { 'auth/a.ts': write('users'), 'workspace/b.ts': write('users') };
  assert.equal(check(files, known).status, 0);
  const repaired = check({ 'auth/a.ts': write('users') }, known, '--update');
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.baseline, {});
});

test('a missing owner path fails when owner paths are verified', () => {
  const result = check({ 'auth/a.ts': 'export const ok = 1;\n' }, {}, '--check-owners');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing owner path for native-database/);
});

test('a baseline file path that does not exist fails, and --update removes it', () => {
  const stale = { 'storage/moved-away.ts': { 'native-database': 1 } };
  const files = { 'auth/a.ts': 'export const ok = 1;\n' };
  const red = check(files, stale);
  assert.equal(red.status, 1);
  assert.match(
    red.stderr,
    /apps\/nanocore\/src\/storage\/moved-away\.ts: baseline path does not exist/
  );
  const updated = check(files, stale, '--update');
  assert.equal(updated.status, 0, updated.stderr);
  assert.deepEqual(updated.baseline, {});
});
