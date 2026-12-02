#!/usr/bin/env node
/** Shrink-only ratchet for NanoCore test setup writes to owned SQLite tables. */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { countTestSqlWrites } from './lib/storage-fitness-oracles.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const baseline = new URL('./test-sql-write-baseline.json', import.meta.url);
const refresh = 'node scripts/validate-test-sql-writes.mjs --refresh-shrink';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--refresh-shrink')) {
  console.error('Usage: node scripts/validate-test-sql-writes.mjs [--refresh-shrink]');
  process.exit(2);
}

const limits = JSON.parse(readFileSync(baseline, 'utf8'));
if (
  !limits ||
  typeof limits !== 'object' ||
  Array.isArray(limits) ||
  Object.entries(limits).some(
    ([file, count]) =>
      !file.startsWith('apps/nanocore/') || !Number.isSafeInteger(count) || count < 1
  )
) {
  throw Error('Invalid NanoCore test SQL write baseline');
}

const counts = countTestSqlWrites(root);
const growth = Object.entries(counts).filter(([file, count]) => count > (limits[file] ?? 0));
const lower = Object.keys(limits).filter((file) => (counts[file] ?? 0) < limits[file]);

for (const [file, count] of growth) {
  console.error(
    `${file}: ${count} unlabeled raw SQL writes exceed the allowance of ${limits[file] ?? 0}`
  );
}
if (growth.length > 0) {
  process.exitCode = 1;
} else if (args.length > 0 && lower.length > 0) {
  writeFileSync(baseline, `${JSON.stringify(counts, null, 2)}\n`);
  console.log(`Lowered test SQL allowances in ${lower.length} files.`);
}

if (lower.length > 0 && (args.length === 0 || growth.length > 0)) {
  console.log(`Test SQL allowances fell in ${lower.length} files. Run ${refresh}`);
}
if (growth.length === 0) {
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  console.log(`Test SQL writes: PASS (${total} in ${Object.keys(counts).length} files)`);
}
