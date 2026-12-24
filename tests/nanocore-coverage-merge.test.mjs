import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const cwd = path.resolve('apps/nanocore');

/** Runs Vitest with the real NanoCore configuration, as CI does: in one checkout and without its caches. */
function vitest(reports, args) {
  const env = { ...process.env, VITEST_MAX_WORKERS: '1' };
  delete env.NODE_TEST_CONTEXT;
  // `--coverage` clears the coverage options before it, so it comes first.
  const flags = ['--fsModuleCache=false', '--cache=false', '--coverage', '--reporter=tap-flat'];
  for (const metric of ['lines', 'functions', 'branches', 'statements'])
    flags.push(`--coverage.thresholds.${metric}=0`);
  const cli = path.join(cwd, 'node_modules/vitest/vitest.mjs');
  const directory = `--coverage.reportsDirectory=${reports}`;
  const result = spawnSync(process.execPath, [cli, ...flags, directory, ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

test('the NanoCore coverage merge works in the checkout of its shards, and a lost report never shortens the list of sources', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'nanocore-coverage-merge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const blob = path.join(root, 'blobs/part-1.json');
  const reports = path.join(root, 'coverage');
  vitest(reports, [
    'run',
    'src/bounded-read-text.test.ts',
    '--coverage.reporter=json',
    '--reporter=blob',
    `--outputFile.blob=${blob}`,
  ]);
  const merged = () => {
    vitest(reports, [`--merge-reports=${path.dirname(blob)}`, '--coverage.reporter=json-summary']);
    const summary = JSON.parse(readFileSync(path.join(reports, 'coverage-summary.json'), 'utf8'));
    return {
      files: Object.keys(summary).length,
      source: summary[path.join(cwd, 'src/bounded-read-text.ts')],
    };
  };
  const complete = merged();
  assert(complete.source.lines.covered > 0);

  // The blob is a table whose first row points to its parts; the fourth part is the coverage.
  const table = JSON.parse(readFileSync(blob, 'utf8'));
  table[Number(table[0][3])] = {};
  writeFileSync(blob, JSON.stringify(table));
  const lost = merged();
  assert.equal(lost.files, complete.files);
  assert.equal(lost.source.lines.covered, 0);
  assert(lost.source.lines.total > 0, 'a loaded source without a report still counts');
});
