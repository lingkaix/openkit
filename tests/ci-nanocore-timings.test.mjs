import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { refreshTimings } from '../scripts/refresh-ci-nanocore-timings.mjs';

function writeCurrentFiles(root, files) {
  for (const file of files) {
    const path = join(root, 'apps/nanocore', file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
}

function reportFile(runDirectory, shard) {
  return join(runDirectory, `nanocore-${shard}`, 'nanocore', `nanocore-${shard}-execution.report`);
}

function writeReport(runDirectory, shard, rows, success = true) {
  const file = reportFile(runDirectory, shard);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ success, testResults: rows }));
}

function writeRun(runDirectory, rowsByShard) {
  for (let shard = 1; shard <= 9; shard++)
    writeReport(runDirectory, shard, rowsByShard[shard] ?? []);
}

function row(file, startTime, endTime) {
  return {
    name: `/runner/openkit/apps/nanocore/${file}`,
    status: 'passed',
    startTime,
    endTime,
    assertionResults: [],
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-ci-timings-'));
  writeCurrentFiles(root, [
    'src/a.test.ts',
    'src/b.test.ts',
    'src/c.test.ts',
    'src/new-unmeasured.test.ts',
  ]);
  return root;
}

test('refresh medians original-owner file durations and drops stale or unmeasured paths', () => {
  const root = fixture();
  try {
    for (const run of [101, 102]) mkdirSync(join(root, String(run)));
    writeRun(join(root, '101'), {
      1: [row('src/a.test.ts', 1000, 2000), row('src/b.test.ts', 1000, 3000)],
      2: [row('src/c.test.ts', 1000, 9000), row('src/deleted.test.ts', 1000, 1500)],
    });
    writeRun(join(root, '102'), {
      1: [row('src/a.test.ts', 1000, 4000), row('src/b.test.ts', 1000, 5000)],
      2: [row('src/c.test.ts', 1000, 3000)],
    });
    const output = join(root, 'timings.json');
    const result = refreshTimings([join(root, '101'), join(root, '102')], { root, output });
    assert.deepEqual(result.data, {
      sourceRuns: [101, 102],
      fallbackMs: 3000,
      files: {
        'src/a.test.ts': 2000,
        'src/b.test.ts': 3000,
        'src/c.test.ts': 5000,
      },
    });
    const text = readFileSync(output, 'utf8');
    assert.deepEqual(JSON.parse(text), result.data);
    assert.match(text, /^ {2}"sourceRuns": \[101, 102\],$/mu);
    assert.equal(text.endsWith('\n'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refresh CLI writes the selected output and rejects incomplete invocation', () => {
  const root = fixture();
  try {
    for (const run of [201, 202]) {
      mkdirSync(join(root, String(run)));
      writeRun(join(root, String(run)), {
        1: [row('src/a.test.ts', 0, 1000)],
        2: [row('src/b.test.ts', 0, 2000)],
      });
    }
    const output = join(root, 'selected.json');
    const success = spawnSync(
      process.execPath,
      [
        join(process.cwd(), 'scripts/refresh-ci-nanocore-timings.mjs'),
        '--output',
        output,
        join(root, '201'),
        join(root, '202'),
      ],
      { cwd: root, encoding: 'utf8' }
    );
    assert.equal(success.status, 0, success.stderr);
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')).sourceRuns, [201, 202]);
    const incomplete = spawnSync(
      process.execPath,
      [join(process.cwd(), 'scripts/refresh-ci-nanocore-timings.mjs'), join(root, '201')],
      { cwd: root, encoding: 'utf8' }
    );
    assert.equal(incomplete.status, 1);
    assert.match(incomplete.stderr, /two or three run directories/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refresh refuses duplicate, failed, missing, or nonnumeric source evidence', () => {
  const root = fixture();
  try {
    mkdirSync(join(root, '301'));
    writeRun(join(root, '301'), {
      1: [row('src/a.test.ts', 0, 1000)],
      2: [row('src/a.test.ts', 0, 1000)],
    });
    mkdirSync(join(root, '302'));
    writeRun(join(root, '302'), {
      1: [row('src/a.test.ts', 0, 1000)],
      2: [row('src/b.test.ts', 0, 1000)],
    });
    assert.throws(
      () => refreshTimings([join(root, '301'), join(root, '302')], { root }),
      /exactly once/
    );

    writeReport(join(root, '301'), 2, [row('src/b.test.ts', 0, 1000)], false);
    assert.throws(
      () => refreshTimings([join(root, '301'), join(root, '302')], { root }),
      /successful/
    );

    writeReport(join(root, '301'), 2, [row('src/b.test.ts', 0, 1000)]);
    writeReport(join(root, '301'), 3, [row('src/c.test.ts', 0, 1000)]);
    rmSync(reportFile(join(root, '301'), 2));
    assert.throws(
      () => refreshTimings([join(root, '301'), join(root, '302')], { root }),
      /complete contiguous/
    );

    writeReport(join(root, '301'), 2, [row('src/b.test.ts', 0, 1000)]);
    rmSync(reportFile(join(root, '301'), 9));
    assert.throws(
      () => refreshTimings([join(root, '301'), join(root, '302')], { root }),
      /complete contiguous/
    );

    mkdirSync(join(root, 'named-run'));
    assert.throws(
      () => refreshTimings([join(root, 'named-run'), join(root, '302')], { root }),
      /numeric run id/
    );
    assert.throws(() => refreshTimings([join(root, '302')], { root }), /two or three/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
