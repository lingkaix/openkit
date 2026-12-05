import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(
  new URL('../scripts/generate-ci-nanocore-timings.mjs', import.meta.url)
);

function line(job, ordinal, file, name, ms) {
  return `${job}\tRun shard\t2026-12-05T05:00:00.0000000Z ok ${ordinal} - ${file} > ${name} # time=${ms}ms`;
}

test('rebuilds sorted per-file millisecond timings from shard TAP duration fields', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nanocore-timings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = path.join(directory, 'ci-123.log');
  const output = path.join(directory, 'timings.json');
  writeFileSync(
    log,
    [
      'L0-L2 coverage (nanocore)\tMerge\t2026-12-05T05:00:00.0000000Z ok 1 - src/ignored.test.ts > merged copy # time=999ms',
      line('L0-L2 shard (nanocore-1)', 1, 'src/zeta.test.ts', 'first', '200.50'),
      line('L0-L2 shard (nanocore-1)', 2, 'src/zeta.test.ts', 'second', '100.50'),
      line('L0-L2 shard (nanocore-1)', 3, 'src/alpha.test.ts', 'whole', '299.00'),
      line('L0-L2 shard (nanocore-1)', 4, 'src/alpha.test.ts', 'fraction one', '0.01'),
      line('L0-L2 shard (nanocore-1)', 5, 'src/alpha.test.ts', 'fraction two', '0.03'),
      line('L0-L2 shard (nanocore-1)', 6, 'src/alpha.test.ts', 'fraction three', '0.46'),
      line('L0-L2 shard (nanocore-2)', 1, 'src/beta.test.ts', 'case', '50.40'),
      '',
    ].join('\n')
  );

  const result = spawnSync(process.execPath, [script, '123', log, output], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const serialized = readFileSync(output, 'utf8');
  assert.deepEqual(serialized.split('\n').slice(0, 3), [
    '{',
    '  "sourceRuns": [123],',
    '  "fallbackMs": 300,',
  ]);
  const timings = JSON.parse(serialized);
  assert.deepEqual(timings, {
    sourceRuns: [123],
    fallbackMs: 300,
    files: {
      'src/alpha.test.ts': 300,
      'src/beta.test.ts': 50,
      'src/zeta.test.ts': 301,
    },
  });
  assert.deepEqual(Object.keys(timings.files), [
    'src/alpha.test.ts',
    'src/beta.test.ts',
    'src/zeta.test.ts',
  ]);

  const duplicateLog = path.join(directory, 'duplicate.log');
  writeFileSync(
    duplicateLog,
    [
      line('L0-L2 shard (nanocore-1)', 1, 'src/alpha.test.ts', 'case', '1'),
      line('L0-L2 shard (nanocore-2)', 1, 'src/alpha.test.ts', 'case', '2'),
      '',
    ].join('\n')
  );
  const duplicate = spawnSync(process.execPath, [script, '123', duplicateLog, output], {
    encoding: 'utf8',
  });
  assert.ifError(duplicate.error);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /multiple shards/u);
});
