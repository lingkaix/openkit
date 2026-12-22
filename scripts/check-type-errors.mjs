#!/usr/bin/env node
/**
 * Refuses a push that adds type errors to NanoCore while its migration still has some.
 *
 * `type-errors-baseline.json` holds the count of each file. The total may only fall; `--update`
 * records a lower one. At zero errors the ordinary typecheck replaces this script and its baseline.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const file = join(import.meta.dirname, 'type-errors-baseline.json');
const run = spawnSync(
  process.execPath,
  [join(root, 'node_modules/typescript/bin/tsc'), '-p', '.', '--noEmit', '--pretty', 'false'],
  { cwd: join(root, 'apps/nanocore'), encoding: 'utf8', maxBuffer: 1 << 28 }
);
const errors = run.stdout.split('\n').filter((line) => /\): error TS\d+: /.test(line));
if (run.error || (run.status !== 0 && errors.length === 0)) {
  console.error(`The type check did not run: ${run.error?.message ?? run.stdout}${run.stderr}`);
  process.exit(1);
}

const counts = {};
for (const line of errors) {
  const path = line.slice(0, line.indexOf('('));
  counts[path] = (counts[path] ?? 0) + 1;
}
const before = JSON.parse(readFileSync(file, 'utf8'));
const total = (all) => Object.values(all).reduce((sum, count) => sum + count, 0);
const [was, now] = [total(before), total(counts)];

if (now > was) {
  const grown = Object.keys(counts).filter((path) => counts[path] > (before[path] ?? 0));
  console.error(
    errors.filter((line) => grown.includes(line.slice(0, line.indexOf('(')))).join('\n')
  );
  console.error(`type errors: ${now}, baseline ${was}. A push may not add one.`);
  process.exit(1);
}
if (process.argv.includes('--update') && now < was) {
  const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`);
}
console.log(`type errors: ${now} (baseline ${was})`);
