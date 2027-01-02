import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix, relative, sep } from 'node:path';
import { test } from 'node:test';

// The repository uses exclusion globs only. A match on a directory excludes its entire subtree.
function imageContext() {
  const patterns = readFileSync('.dockerignore', 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  assert.ok(!patterns.some((pattern) => pattern.startsWith('!')), 'Unexpected Docker re-inclusion');
  const kept = new Map([['.', true]]);
  return function includes(path) {
    if (!kept.has(path)) {
      kept.set(
        path,
        includes(posix.dirname(path)) && !patterns.some((glob) => posix.matchesGlob(path, glob))
      );
    }
    return kept.get(path);
  };
}

function webFiles(project) {
  const output = execFileSync(
    process.execPath,
    ['node_modules/typescript/bin/tsc', '-p', `apps/web/${project}`, '--listFilesOnly'],
    { encoding: 'utf8' }
  );
  // The builder installs dependencies and builds workspace packages before compiling Web.
  return output
    .trim()
    .split(/\r?\n/)
    .map((file) => relative('.', file).split(sep).join('/'))
    .filter((file) => !/(^|\/)(node_modules|dist)\//.test(file));
}

test('every local import compiled by the Web build is in the App image context', () => {
  const includes = imageContext();
  const { references } = JSON.parse(readFileSync('apps/web/tsconfig.json', 'utf8'));
  const missing = references
    .flatMap(({ path }) => webFiles(path))
    .filter((file) => !includes(file));
  assert.deepEqual(missing, []);
});
