import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectStaticQuality,
  formatTrendLine,
  parseCoverageMarkdown,
  readCoverageTables,
  readLatencyLog,
  readStaticQuality,
} from '../scripts/quality-trend.mjs';

const script = fileURLToPath(new URL('../scripts/quality-trend.mjs', import.meta.url));

function withTempDir(files, run) {
  const root = mkdtempSync(join(tmpdir(), 'quality-trend-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  try {
    const result = run(root);
    if (result && typeof result.then === 'function') {
      return result.finally(cleanup);
    }
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function coverageTable(pkg, rows, note = '') {
  return [
    '| Package | Measure | Coverage | Covered | Threshold | Result |',
    '|---|---|---|---|---|---|',
    ...rows.map(
      ([metric, pct, covered, total]) =>
        `| ${pkg} | ${metric} | ${pct} % | ${covered} of ${total} | none | not missed |`
    ),
    '',
    ...(note ? [note, ''] : []),
  ].join('\n');
}

test('collectStaticQuality counts structure signals, dead code candidates, and file sizes', async () => {
  const overProd = `${'export const a = 1;\n'.repeat(3005)}`;
  const overTest = `${'// line\n'.repeat(3010)}`;
  const files = {
    'docs/core/module-map.json': `${JSON.stringify({ version: 3, bridgeFiles: [] })}\n`,
    'apps/nanocore/src/index.ts': [
      "import { a } from './big.js';",
      'export function boot() { return a; }',
      '',
    ].join('\n'),
    'apps/nanocore/src/big.ts': overProd,
    'apps/nanocore/src/dead.ts': [
      'function unusedLocal() { return 1; }',
      'export function unusedExport() { return 2; }',
      '',
    ].join('\n'),
    'apps/nanocore/src/large.test.ts': overTest,
    'tests/small.test.mjs': 'export const ok = true;\n',
  };
  await withTempDir(files, async (root) => {
    const metrics = await collectStaticQuality(root);
    assert.equal(metrics.d4, 0);
    assert.equal(metrics.d5, 0);
    assert.equal(metrics.d6, 0);
    assert.equal(metrics.d7, 0);
    assert.equal(metrics.deadExports, 1);
    assert.equal(metrics.deadFns, 1);
    assert.equal(metrics.prodFiles, 3);
    assert.equal(metrics.prodOver3000, 1);
    assert.equal(metrics.prodExcessLines, 5);
    assert.equal(metrics.testFiles, 2);
    assert.equal(metrics.testOver3000, 1);
    assert.equal(metrics.testExcessLines, 10);
    assert.equal(metrics.nanoCoreTestOver3000, 1);
    assert.equal(metrics.nanoCoreTestExcessLines, 10);
  });
});

test('unparseable production code fails closed and names the file', async () => {
  await withTempDir(
    {
      'docs/core/module-map.json': `${JSON.stringify({ version: 3, bridgeFiles: [] })}\n`,
      'apps/nanocore/src/broken.ts': 'export function nope( { return 1;\n',
    },
    async (root) => {
      await assert.rejects(() => collectStaticQuality(root), /apps\/nanocore\/src\/broken\.ts/);
      const run = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
      assert.equal(run.status, 1);
      assert.match(run.stderr, /apps\/nanocore\/src\/broken\.ts/);
    }
  );
});

test('readCoverageTables aggregates covered/all from merged and whole tables and ignores partitions', () => {
  const files = {
    'nanocore/nanocore-1-execution.report.coverage.md': coverageTable('@openkit/nanocore', [
      ['lines', 10, 1, 10],
      ['functions', 10, 1, 10],
      ['branches', 10, 1, 10],
      ['statements', 10, 1, 10],
    ]),
    'nanocore/nanocore-merged-execution.report.coverage.md': coverageTable(
      '@openkit/nanocore',
      [
        ['lines', 80, 80, 100],
        ['functions', 85, 17, 20],
        ['branches', 70, 70, 100],
        ['statements', 75, 75, 100],
      ],
      'Started processes: 100 counted, 5 left out because a case killed them, 2 with a lost report, so the coverage is too low.'
    ),
    'web-execution.report.coverage.md': coverageTable('@openkit/web', [
      ['lines', 90, 90, 100],
      ['functions', 95, 19, 20],
      ['branches', 80, 80, 100],
      ['statements', 85, 85, 100],
    ]),
  };
  withTempDir(files, (dir) => {
    const cov = readCoverageTables(dir);
    assert.ok(cov);
    assert.equal(cov.packages.length, 2);
    assert.equal(cov.overall.lines.covered, 170);
    assert.equal(cov.overall.lines.total, 200);
    assert.equal(cov.overall.lines.pct, 85);
    assert.equal(cov.overall.functions.pct, 90);
    assert.equal(cov.overall.branches.pct, 75);
    assert.equal(cov.overall.statements.pct, 80);
    const nano = cov.packages.find((pkg) => pkg.name === '@openkit/nanocore');
    assert.deepEqual(nano.processes, { counted: 100, killed: 5, lost: 2 });
  });

  withTempDir({}, (emptyDir) => {
    assert.equal(readCoverageTables(emptyDir), null);
  });
});

test('readCoverageTables fails closed naming the file on malformed or duplicate tables', () => {
  withTempDir(
    {
      'bad-execution.report.coverage.md': '| Package | Measure |\n|---|---|\nno rows here\n',
    },
    (dir) => {
      assert.throws(() => readCoverageTables(dir), /bad-execution\.report\.coverage\.md/);
    }
  );
  withTempDir(
    {
      'incomplete-execution.report.coverage.md': coverageTable('@openkit/web', [
        ['lines', 90, 90, 100],
        ['functions', 95, 19, 20],
      ]),
    },
    (dir) => {
      assert.throws(() => readCoverageTables(dir), /incomplete-execution\.report\.coverage\.md/);
    }
  );
  withTempDir(
    {
      'a-execution.report.coverage.md': coverageTable('@openkit/web', [
        ['lines', 90, 90, 100],
        ['functions', 95, 19, 20],
        ['branches', 80, 80, 100],
        ['statements', 85, 85, 100],
      ]),
      'b-execution.report.coverage.md': coverageTable('@openkit/web', [
        ['lines', 90, 90, 100],
        ['functions', 95, 19, 20],
        ['branches', 80, 80, 100],
        ['statements', 85, 85, 100],
      ]),
    },
    (dir) => {
      assert.throws(() => readCoverageTables(dir), /duplicate coverage table for @openkit\/web/);
    }
  );
  assert.throws(
    () =>
      parseCoverageMarkdown(
        coverageTable('@openkit/web', [
          ['lines', 100, 101, 100],
          ['functions', 90, 9, 10],
          ['branches', 90, 9, 10],
          ['statements', 90, 9, 10],
        ]),
        'invalid.coverage.md'
      ),
    /invalid\.coverage\.md/
  );
});

test('readLatencyLog reads Core latency (not empty), returns null when absent, and fails on corrupt log', () => {
  const sample = [
    '\x1b[36mrevision=abc\x1b[0m',
    'main-loop-stays-free load=1.00 1.00 1.00 duration_ms=1500.0 empty samples=1600 raw_p99=1.050ms raw_p99.9=1.080ms raw_max=1.200ms lateness_p99=0.050ms lateness_p99.9=0.080ms lateness_max=0.200ms over1ms=0 causes=none core samples=1280 raw_p99=4.624ms raw_p99.9=8.774ms raw_max=12.943ms lateness_p99=3.624ms lateness_p99.9=7.774ms lateness_max=11.943ms over1ms=18 causes=PROMISE:8.197 miss=none',
    '',
  ].join('\n');
  withTempDir({ 'latency.log': sample }, (dir) => {
    const parsed = readLatencyLog(join(dir, 'latency.log'));
    assert.deepEqual(parsed, {
      samples: 1280,
      rawP99Ms: 4.624,
      rawP999Ms: 8.774,
      rawMaxMs: 12.943,
      latenessP99Ms: 3.624,
      latenessP999Ms: 7.774,
      latenessMaxMs: 11.943,
    });
    assert.equal(readLatencyLog(join(dir, 'missing.log')), null);
  });

  withTempDir(
    {
      'only-empty.log':
        'main-loop-stays-free load=1.00 empty samples=100 raw_p99=1.000ms raw_p99.9=1.000ms raw_max=1.000ms lateness_p99=0.000ms lateness_p99.9=0.000ms lateness_max=0.000ms\n',
      'zero-samples.log':
        'main-loop-stays-free load=1.00 core samples=0 raw_p99=0.000ms raw_p99.9=0.000ms raw_max=0.000ms lateness_p99=0.000ms lateness_p99.9=0.000ms lateness_max=0.000ms\n',
    },
    (dir) => {
      assert.throws(() => readLatencyLog(join(dir, 'only-empty.log')), /only-empty\.log/);
      assert.throws(() => readLatencyLog(join(dir, 'zero-samples.log')), /zero-samples\.log/);
    }
  );
});

test('CLI --static-out and --from format one stable trend line, append summary, and fail closed on bad inputs', () => {
  const repoFiles = {
    'docs/core/module-map.json': `${JSON.stringify({ version: 3, bridgeFiles: [] })}\n`,
    'apps/nanocore/src/a.ts': 'export function unused() { return 1; }\n',
    'tests/a.test.mjs': 'export const x = 1;\n',
  };
  withTempDir(repoFiles, (repoRoot) => {
    withTempDir({}, (artifactsDir) => {
      const staticOut = join(artifactsDir, 'quality', 'static.json');
      const emit = spawnSync(
        process.execPath,
        [script, '--root', repoRoot, '--static-out', staticOut],
        { encoding: 'utf8' }
      );
      assert.equal(emit.status, 0, emit.stderr);
      const staticMetrics = readStaticQuality(staticOut);
      assert.equal(staticMetrics.deadExports, 1);

      // Copy quality-trend.mjs alone into the temp dir (no node_modules, no check-structure.mjs)
      // to prove --from runs in the bare CI join job without installed dependencies.
      const standaloneScript = join(artifactsDir, 'quality-trend.mjs');
      writeFileSync(standaloneScript, readFileSync(script, 'utf8'));

      // Absent coverage and latency produce n/a with exit 0.
      const absentRun = spawnSync(process.execPath, [standaloneScript, '--from', artifactsDir], {
        cwd: artifactsDir,
        encoding: 'utf8',
      });
      assert.equal(absentRun.status, 0, absentRun.stderr);
      assert.equal(
        absentRun.stdout.trim(),
        formatTrendLine({ staticMetrics, coverage: null, latency: null })
      );
      assert.match(
        absentRun.stdout,
        /^quality-trend: d4=0 d5=0 d6=0 d7=0 dead_exports=1 dead_fns=0 prod_lines=1 prod_over3000=0 test_files=1 test_lines=1 test_over3000=0\(\+0\) cov_lines=n\/a cov_fns=n\/a cov_branches=n\/a cov_stmts=n\/a loop_p99=n\/a loop_p999=n\/a loop_late_p99=n\/a loop_late_p999=n\/a\n$/u
      );

      // Present coverage and latency populate exact values and write summary.
      writeFileSync(
        join(artifactsDir, 'web-execution.report.coverage.md'),
        coverageTable('@openkit/web', [
          ['lines', 80, 80, 100],
          ['functions', 85, 17, 20],
          ['branches', 70, 70, 100],
          ['statements', 75, 75, 100],
        ])
      );
      writeFileSync(
        join(artifactsDir, 'quality', 'latency.log'),
        'main-loop-stays-free load=1.00 core samples=500 raw_p99=4.624ms raw_p99.9=8.774ms raw_max=10.000ms lateness_p99=3.624ms lateness_p99.9=7.774ms lateness_max=9.000ms over1ms=2 causes=none empty samples=500 raw_p99=1.050ms raw_p99.9=1.080ms raw_max=1.100ms lateness_p99=0.050ms lateness_p99.9=0.080ms lateness_max=0.100ms over1ms=0 causes=none miss=none\n'
      );
      const summaryFile = join(artifactsDir, 'summary.md');
      const fullRun = spawnSync(
        process.execPath,
        [standaloneScript, '--from', artifactsDir, '--summary', summaryFile],
        { cwd: artifactsDir, encoding: 'utf8' }
      );
      assert.equal(fullRun.status, 0, fullRun.stderr);
      assert.match(
        fullRun.stdout,
        /cov_lines=80\.00% cov_fns=85\.00% cov_branches=70\.00% cov_stmts=75\.00% loop_p99=4\.62ms loop_p999=8\.77ms loop_late_p99=3\.62ms loop_late_p999=7\.77ms/u
      );
      assert.match(readFileSync(summaryFile, 'utf8'), /quality-trend: d4=0/);

      // Corrupt latency log fails closed and names the file.
      writeFileSync(join(artifactsDir, 'quality', 'latency.log'), 'corrupt log without core\n');
      const badLatency = spawnSync(process.execPath, [standaloneScript, '--from', artifactsDir], {
        cwd: artifactsDir,
        encoding: 'utf8',
      });
      assert.equal(badLatency.status, 1);
      assert.match(badLatency.stderr, /latency\.log/);

      // Corrupt coverage table fails closed and names the file.
      rmSync(join(artifactsDir, 'quality', 'latency.log'));
      writeFileSync(join(artifactsDir, 'web-execution.report.coverage.md'), 'not a table\n');
      const badCov = spawnSync(process.execPath, [standaloneScript, '--from', artifactsDir], {
        cwd: artifactsDir,
        encoding: 'utf8',
      });
      assert.equal(badCov.status, 1);
      assert.match(badCov.stderr, /web-execution\.report\.coverage\.md/);

      // Corrupt static.json fails closed and names the file.
      writeFileSync(staticOut, '{not-json');
      const badStatic = spawnSync(process.execPath, [standaloneScript, '--from', artifactsDir], {
        cwd: artifactsDir,
        encoding: 'utf8',
      });
      assert.equal(badStatic.status, 1);
      assert.match(badStatic.stderr, /static\.json/);

      // Missing static.json fails closed and names the file.
      rmSync(staticOut);
      const missingStatic = spawnSync(
        process.execPath,
        [standaloneScript, '--from', artifactsDir],
        { cwd: artifactsDir, encoding: 'utf8' }
      );
      assert.equal(missingStatic.status, 1);
      assert.match(missingStatic.stderr, /static\.json/);
    });
  });
});
