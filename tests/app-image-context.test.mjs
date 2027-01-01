import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript6';

// The repository uses exclusion globs only. A match on a directory excludes its entire subtree.
function imageContext(files) {
  const patterns = readFileSync('.dockerignore', 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  assert.ok(!patterns.some((pattern) => pattern.startsWith('!')), 'Unexpected Docker re-inclusion');
  const kept = new Map([['.', true]]);
  function includes(path) {
    if (!kept.has(path)) {
      kept.set(
        path,
        includes(posix.dirname(path)) && !patterns.some((glob) => posix.matchesGlob(path, glob))
      );
    }
    return kept.get(path);
  }
  return new Set(files.filter(includes));
}

test('every local import compiled by the Web build is in the App image context', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const tracked = new Set(files);
  const context = imageContext(files);
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler };
  const host = { ...ts.sys, fileExists: (path) => tracked.has(path) };
  const missing = [];
  // tsconfig.app includes all of src, even modules unreachable from the Vite entry point.
  for (const file of context) {
    if (!file.startsWith('apps/web/src/') || !/\.[cm]?[jt]sx?$/.test(file)) continue;
    const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
    for (const { fileName } of importedFiles) {
      if (!fileName.startsWith('.')) continue;
      const { resolvedModule } = ts.resolveModuleName(fileName, file, options, host);
      const target = resolvedModule?.resolvedFileName ?? posix.join(posix.dirname(file), fileName);
      if (tracked.has(target) && !context.has(target)) missing.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(missing, []);
});
