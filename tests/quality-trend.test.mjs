import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const script = fileURLToPath(new URL('../scripts/quality-trend.mjs', import.meta.url));
const { parse: parseYaml } = createRequire(join(repoRoot, 'package.json'))('yaml');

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

test('collectStaticQuality counts structure signals (d5 LCOM4>1, d6 summed), dead exports, and file sizes', async () => {
  const overProd = `${'export const a = 1;\n'.repeat(3005)}`;
  const overTest = `${'// line\n'.repeat(3010)}`;
  const files = {
    'docs/core/module-map.json': `${JSON.stringify({ version: 3, bridgeFiles: [] })}\n`,
    'apps/nanocore/src/index.ts': [
      "import { a } from './big.js';",
      "import { Cohesive, Split, doubleSearch } from './signals.js';",
      'export function boot(s: { listItems(): number[] }) { return [a, new Cohesive(), new Split(), doubleSearch(s)]; }',
      '',
    ].join('\n'),
    'apps/nanocore/src/signals.ts': [
      'export class Cohesive {',
      '  x = 1;',
      '  getA() { return this.x; }',
      '  getB() { return this.getA() + 1; }',
      '}',
      'export class Split {',
      '  a = 1;',
      '  b = 2;',
      '  getA() { return this.a; }',
      '  getB() { return this.b; }',
      '}',
      'export function doubleSearch(s: { listItems(): number[] }) {',
      '  const first = s.listItems().find((v) => v === 1);',
      '  const second = s.listItems().find((v) => v === 2);',
      '  return [first, second];',
      '}',
      '',
    ].join('\n'),
    'apps/nanocore/src/big.ts': overProd,
    'apps/nanocore/src/dead.ts': 'export function unusedExport() { return 2; }\n',
    'apps/nanocore/src/large.test.ts': overTest,
    'tests/small.test.mjs': 'export const ok = true;\n',
    'target/ignored.test.mjs': 'export const ignored = true;\n',
    'build/ignored.spec.ts': 'export const ignored = true;\n',
  };
  await withTempDir(files, async (root) => {
    const metrics = await collectStaticQuality(root);
    assert.equal(metrics.d4, 0);
    assert.equal(metrics.d5, 1);
    assert.equal(metrics.d6, 2);
    assert.equal(metrics.d7, 0);
    assert.equal(metrics.deadExports, 1);
    assert.equal(Object.hasOwn(metrics, 'deadFns'), false);
    assert.equal(Object.hasOwn(metrics, 'd5Split'), false);
    assert.equal(metrics.prodOver3000, 1);
    assert.equal(metrics.testFiles, 2);
    assert.equal(metrics.testOver3000, 1);
    assert.equal(metrics.testExcessLines, 10);
  });
});

test('unparseable production or consumer script code fails closed and names the file', async () => {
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
  await withTempDir(
    {
      'docs/core/module-map.json': `${JSON.stringify({ version: 3, bridgeFiles: [] })}\n`,
      'apps/nanocore/src/ok.ts': 'export const ok = 1;\n',
      'scripts/broken-consumer.mjs': 'import { ok from "../apps/nanocore/src/ok.js";\n',
    },
    async (root) => {
      await assert.rejects(() => collectStaticQuality(root), /scripts\/broken-consumer\.mjs/);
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
    assert.equal(readCoverageTables(join(emptyDir, 'missing-dir')), null);
  });

  // Unknown started-process count text is recorded distinctly from null.
  const unknownProc = parseCoverageMarkdown(
    coverageTable(
      '@openkit/nanocore',
      [
        ['lines', 80, 80, 100],
        ['functions', 85, 17, 20],
        ['branches', 70, 70, 100],
        ['statements', 75, 75, 100],
      ],
      'Started processes: no counts were given, so it is unknown how many reports are lost.'
    ),
    'unknown.coverage.md'
  );
  assert.equal(unknownProc[0].processes, 'unknown');
});

test('readCoverageTables fails closed naming the file on malformed, unreadable, or duplicate tables', () => {
  withTempDir({ 'not-a-dir': 'plain file\n' }, (dir) => {
    assert.throws(() => readCoverageTables(join(dir, 'not-a-dir')), /not-a-dir/);
  });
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
        /^quality-trend: d4=0 d5=0 d6=0 d7=0 dead_exports=1 prod_lines=1 prod_over3000=0 test_files=1 test_lines=1 test_over3000=0\(\+0\) cov_lines=n\/a cov_fns=n\/a cov_branches=n\/a cov_stmts=n\/a loop_p99=n\/a loop_p999=n\/a loop_late_p99=n\/a loop_late_p999=n\/a\n$/u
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

      // Existing but unreadable latency log (EISDIR) fails closed naming the file with no n/a output.
      rmSync(join(artifactsDir, 'quality', 'latency.log'));
      mkdirSync(join(artifactsDir, 'quality', 'latency.log'));
      const unreadableLatency = spawnSync(
        process.execPath,
        [standaloneScript, '--from', artifactsDir],
        { cwd: artifactsDir, encoding: 'utf8' }
      );
      assert.equal(unreadableLatency.status, 1);
      assert.match(unreadableLatency.stderr, /latency\.log/);
      assert.equal(unreadableLatency.stdout, '');

      // Corrupt coverage table fails closed and names the file.
      rmSync(join(artifactsDir, 'quality', 'latency.log'), { recursive: true, force: true });
      writeFileSync(join(artifactsDir, 'web-execution.report.coverage.md'), 'not a table\n');
      const badCov = spawnSync(process.execPath, [standaloneScript, '--from', artifactsDir], {
        cwd: artifactsDir,
        encoding: 'utf8',
      });
      assert.equal(badCov.status, 1);
      assert.match(badCov.stderr, /web-execution\.report\.coverage\.md/);

      // Existing but unreadable static.json (EISDIR) fails closed naming the file.
      rmSync(join(artifactsDir, 'web-execution.report.coverage.md'));
      rmSync(staticOut);
      mkdirSync(staticOut);
      const unreadableStatic = spawnSync(
        process.execPath,
        [standaloneScript, '--from', artifactsDir],
        { cwd: artifactsDir, encoding: 'utf8' }
      );
      assert.equal(unreadableStatic.status, 1);
      assert.match(unreadableStatic.stderr, /static\.json/);
      assert.equal(unreadableStatic.stdout, '');

      // Corrupt static.json fails closed and names the file.
      rmSync(staticOut, { recursive: true, force: true });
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

test('CI workflow wires non-blocking quality trend steps and preserves latency failure under bash pipefail', () => {
  const workflow = parseYaml(readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));

  // pr-check: separate non-blocking trend step with timeout and !cancelled().
  const prTrend = workflow.jobs['pr-check'].steps.find(
    (s) => s.name === 'Report quality trend (non-blocking)'
  );
  assert.ok(prTrend);
  assert.equal(prTrend.if, '!cancelled()');
  assert.equal(prTrend['continue-on-error'], true);
  assert.ok(Number.isInteger(prTrend['timeout-minutes']) && prTrend['timeout-minutes'] > 0);
  assert.match(prTrend.run, /node scripts\/quality-trend\.mjs/u);

  // l0-l2-shards: writes static.json into temp/ci-shards/quality/ (never top-level *.json),
  // without repeating a recursive chown over the workspace.
  const shardTrend = workflow.jobs['l0-l2-shards'].steps.find(
    (s) => s.name === 'Collect static quality trend (advisory)'
  );
  assert.ok(shardTrend);
  assert.equal(shardTrend['continue-on-error'], true);
  assert.ok(Number.isInteger(shardTrend['timeout-minutes']) && shardTrend['timeout-minutes'] > 0);
  assert.equal(shardTrend.if, "steps.reuse.outputs.reused != 'true'");
  assert.doesNotMatch(shardTrend.run, /chown/u);
  assert.match(
    shardTrend.run,
    /node scripts\/quality-trend\.mjs --static-out temp\/ci-shards\/quality\/static\.json/u
  );

  // l0-l2-latency: shell: bash + pipefail + non-blocking artifact upload.
  const measure = workflow.jobs['l0-l2-latency'].steps.find(
    (s) => s.name === 'Measure the nanoCoreLatencyFiles serially'
  );
  assert.ok(measure);
  assert.equal(measure.shell, 'bash');
  assert.match(measure.run, /set -o pipefail/u);
  assert.match(
    measure.run,
    /node scripts\/ci-l0-l2\.mjs --latency \| tee temp\/ci-latency\/latency\.log/u
  );

  const uploadLatency = workflow.jobs['l0-l2-latency'].steps.find(
    (s) => s.name === 'Retain latency trend observation'
  );
  assert.ok(uploadLatency);
  assert.equal(uploadLatency['continue-on-error'], true);
  assert.ok(
    Number.isInteger(uploadLatency['timeout-minutes']) && uploadLatency['timeout-minutes'] > 0
  );
  assert.equal(uploadLatency.with['if-no-files-found'], 'ignore');
  assert.equal(uploadLatency.with.path, 'temp/ci-latency/latency.log');

  // l0-l2: non-blocking latency download + bare-Node trend report.
  const dlLatency = workflow.jobs['l0-l2'].steps.find(
    (s) => s.name === 'Download latency trend observation'
  );
  assert.ok(dlLatency);
  assert.equal(dlLatency['continue-on-error'], true);
  assert.ok(Number.isInteger(dlLatency['timeout-minutes']) && dlLatency['timeout-minutes'] > 0);
  assert.equal(dlLatency.with.name, uploadLatency.with.name);
  assert.equal(dlLatency.with.path, 'temp/ci-latency');

  const joinTrend = workflow.jobs['l0-l2'].steps.find(
    (s) => s.name === 'Report quality trend (non-blocking)'
  );
  assert.ok(joinTrend);
  assert.equal(joinTrend['continue-on-error'], true);
  assert.ok(Number.isInteger(joinTrend['timeout-minutes']) && joinTrend['timeout-minutes'] > 0);
  assert.match(
    joinTrend.run,
    /node scripts\/quality-trend\.mjs --from temp\/ci-shards --latency-log temp\/ci-latency\/latency\.log --summary "\$\{GITHUB_STEP_SUMMARY\}"/u
  );

  // Execute the exact latency step script under bash (matching GitHub Actions shell: bash)
  // to prove that a failing --latency test still fails the gating step behind `| tee`.
  withTempDir({}, (work) => {
    const bin = join(work, 'bin');
    const home = join(work, 'home');
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(bin, 'chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(
      join(bin, 'runuser'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *--latency*)',
        '    printf "%s\\n" "$FAKE_LATENCY_LINE"',
        '    exit "$FAKE_LATENCY_STATUS"',
        '    ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const baseEnv = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_WORKSPACE: work,
      HOME: home,
      GITHUB_SHA: 'a'.repeat(40),
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'l0-l2-latency',
    };

    // Failing latency test MUST exit non-zero even though `tee` succeeds.
    const failed = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-eo', 'pipefail', '-c', measure.run],
      {
        cwd: work,
        env: { ...baseEnv, FAKE_LATENCY_LINE: 'latency test failed', FAKE_LATENCY_STATUS: '42' },
        encoding: 'utf8',
      }
    );
    assert.equal(failed.status, 42);
    assert.match(
      readFileSync(join(work, 'temp/ci-latency/latency.log'), 'utf8'),
      /latency test failed/
    );

    // Passing latency test captures the Core line cleanly for readLatencyLog.
    const sampleLine =
      'main-loop-stays-free load=0.10 0.10 0.10 duration_ms=1300.0 budget_lateness=5/10ms core samples=1283 raw_p99=4.624ms raw_p99.9=8.774ms raw_max=12.943ms lateness_p99=3.624ms lateness_p99.9=7.774ms lateness_max=11.943ms over1ms=12 causes=none empty samples=1283 raw_p99=1.071ms raw_p99.9=1.078ms raw_max=1.150ms lateness_p99=0.071ms lateness_p99.9=0.078ms lateness_max=0.150ms over1ms=0 causes=none miss=none';
    const passed = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-eo', 'pipefail', '-c', measure.run],
      {
        cwd: work,
        env: { ...baseEnv, FAKE_LATENCY_LINE: sampleLine, FAKE_LATENCY_STATUS: '0' },
        encoding: 'utf8',
      }
    );
    assert.equal(passed.status, 0, passed.stderr);
    const parsed = readLatencyLog(join(work, 'temp/ci-latency/latency.log'));
    assert.equal(parsed.rawP99Ms, 4.624);
    assert.equal(parsed.latenessP999Ms, 7.774);
  });
});
