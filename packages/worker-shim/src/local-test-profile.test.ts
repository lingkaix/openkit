// openkit-test-platform: posix

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_JSON = join(PACKAGE_ROOT, 'package.json');
const PROFILE_SCRIPT = join(PACKAGE_ROOT, 'src', 'test-support', 'local-test-profile.mjs');

const cleanupRoots: string[] = [];

afterEach(() => {
  for (const root of cleanupRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createPoisonedAmbientHome(): {
  readonly root: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
} {
  const root = mkdtempSync(join(tmpdir(), 'worker-shim-ambient-home-'));
  cleanupRoots.push(root);
  const home = join(root, 'home');
  for (const dir of [
    join(home, '.config', 'opencode'),
    join(home, '.codex'),
    join(home, '.pi', 'agent'),
    join(home, '.dsh'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(home, '.config', 'opencode', 'opencode.json'), '{broken-ambient-opencode');
  writeFileSync(join(home, '.codex', 'config.toml'), 'model_provider = "broken-ambient"');
  writeFileSync(join(home, '.pi', 'agent', 'settings.json'), '{broken-ambient-pi');
  writeFileSync(join(home, '.dsh', 'settings.json'), '{broken-ambient-dsh');
  return {
    root,
    home,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_CACHE_HOME: join(home, '.cache'),
      CODEX_HOME: join(home, '.codex'),
      CODEX_SQLITE_HOME: join(home, '.codex'),
      CODEX_ROLLOUT_TRACE_ROOT: join(home, '.codex'),
      OPENCODE_CONFIG: join(home, '.config', 'opencode', 'opencode.json'),
      OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
      OPENCODE_CONFIG_CONTENT: '{broken}',
      OPENCODE_DB: join(home, 'ambient.db'),
      OPENCODE_TEST_HOME: home,
      OPENKIT_OPENCODE_CONFIG: '{broken}',
      PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
      DSH_HOME: join(home, '.dsh'),
      DSH_PERMISSION_MODE: 'bypass',
      VITEST_MAX_WORKERS: '8',
    },
  };
}

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

describe('worker-shim isolated local test profile (#139)', () => {
  it('declares test:local in package.json while preserving authoritative test and test:coverage scripts', () => {
    const manifest = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(manifest.scripts?.test).toBe('vitest run --reporter=tap-flat');
    expect(manifest.scripts?.['test:coverage']).toBe('vitest run --coverage');
    expect(manifest.scripts?.['test:local']).toBe('node ./src/test-support/local-test-profile.mjs');
    expect(existsSync(PROFILE_SCRIPT)).toBe(true);
  });

  it('isolates ambient HOME/XDG/adapter env, bounds Vitest concurrency, and removes its disposable root', async () => {
    const profile = await import('./test-support/local-test-profile.mjs');
    const ambient = createPoisonedAmbientHome();
    const observedPath = join(ambient.root, 'observed.json');
    const fakeVitest = join(ambient.root, 'fake-vitest.mjs');
    writeFileSync(
      fakeVitest,
      [
        `import { writeFileSync } from 'node:fs';`,
        `writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({`,
        `  argv: process.argv.slice(2),`,
        `  env: {`,
        `    HOME: process.env.HOME ?? null,`,
        `    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,`,
        `    XDG_DATA_HOME: process.env.XDG_DATA_HOME ?? null,`,
        `    XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? null,`,
        `    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,`,
        `    CODEX_HOME: process.env.CODEX_HOME ?? null,`,
        `    CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME ?? null,`,
        `    CODEX_ROLLOUT_TRACE_ROOT: process.env.CODEX_ROLLOUT_TRACE_ROOT ?? null,`,
        `    OPENCODE_CONFIG: process.env.OPENCODE_CONFIG ?? null,`,
        `    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR ?? null,`,
        `    OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,`,
        `    OPENCODE_DB: process.env.OPENCODE_DB ?? null,`,
        `    OPENCODE_TEST_HOME: process.env.OPENCODE_TEST_HOME ?? null,`,
        `    OPENKIT_OPENCODE_CONFIG: process.env.OPENKIT_OPENCODE_CONFIG ?? null,`,
        `    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR ?? null,`,
        `    DSH_HOME: process.env.DSH_HOME ?? null,`,
        `    DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE ?? null,`,
        `    VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS ?? null,`,
        `  }`,
        `}));`,
      ].join('\n')
    );

    const result = await profile.runLocalTestProfile({
      args: ['--', 'src/adapters/opencode-native.test.ts'],
      baseEnv: ambient.env,
      cwd: PACKAGE_ROOT,
      vitestCliPath: fakeVitest,
    });

    expect(result.exitCode).toBe(0);
    expect(result.classification).toBe('ok');
    expect(result.leakedProcesses).toEqual([]);
    const observed = JSON.parse(readFileSync(observedPath, 'utf8')) as {
      argv: string[];
      env: Record<string, string | null>;
    };
    expect(observed.argv).toEqual([
      'run',
      '--maxWorkers=1',
      '--no-file-parallelism',
      '--retry=0',
      '--reporter=tap-flat',
      'src/adapters/opencode-native.test.ts',
    ]);
    expect(observed.env.HOME).toBeTruthy();
    expect(observed.env.HOME).not.toBe(ambient.home);
    expect(observed.env.XDG_CONFIG_HOME).not.toBe(ambient.env.XDG_CONFIG_HOME);
    expect(observed.env.VITEST_MAX_WORKERS).toBe('1');
    for (const key of [
      'CODEX_HOME',
      'CODEX_SQLITE_HOME',
      'CODEX_ROLLOUT_TRACE_ROOT',
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_DB',
      'OPENCODE_TEST_HOME',
      'OPENKIT_OPENCODE_CONFIG',
      'PI_CODING_AGENT_DIR',
      'DSH_HOME',
      'DSH_PERMISSION_MODE',
    ]) {
      expect(observed.env[key], key).toBeNull();
    }
    expect(existsSync(observed.env.HOME!)).toBe(false);
  });

  it('detects and terminates leaked child processes in its process group and fails as setup_or_resource', async () => {
    const profile = await import('./test-support/local-test-profile.mjs');
    const ambient = createPoisonedAmbientHome();
    const pidFile = join(ambient.root, 'leaked.pid');
    const leakyVitest = join(ambient.root, 'leaky-vitest.mjs');
    writeFileSync(
      leakyVitest,
      [
        `import { spawn } from 'node:child_process';`,
        `import { writeFileSync } from 'node:fs';`,
        `const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));`,
        `sleeper.unref();`,
        `process.exit(0);`,
      ].join('\n')
    );

    const result = await profile.runLocalTestProfile({
      args: [],
      baseEnv: ambient.env,
      cwd: PACKAGE_ROOT,
      leakGraceMs: 500,
      leakSettleMs: 100,
      vitestCliPath: leakyVitest,
    });

    const leakedPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(leakedPid).toBeGreaterThan(0);
    expect(result.exitCode).toBe(1);
    expect(result.classification).toBe('setup_or_resource');
    expect(result.reason).toBe('leaked_child_processes');
    expect(result.leakedProcesses.length).toBeGreaterThan(0);
    expect(processIsGone(leakedPid)).toBe(true);
  });

  it('W1 detects and reaps reparented setpgid grandchildren in the test session', async () => {
    const profile = await import('./test-support/local-test-profile.mjs');
    const ambient = createPoisonedAmbientHome();
    const survivorFile = join(ambient.root, 'reparented-setpgid.json');
    const grandchildScript = [
      `const fs = require('node:fs');`,
      `const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');`,
      `const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/);`,
      `fs.writeFileSync(${JSON.stringify(survivorFile)}, JSON.stringify({ pid: process.pid, startTimeTicks: fields[19] }));`,
      `setInterval(() => {}, 1000);`,
    ].join(' ');
    const bashCmd = `set -m; exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(grandchildScript)} >/dev/null 2>&1 </dev/null &`;
    const leakyVitest = join(ambient.root, 'reparented-leaky-vitest.mjs');
    writeFileSync(
      leakyVitest,
      [
        `import { spawn } from 'node:child_process';`,
        `import { existsSync } from 'node:fs';`,
        `import { setTimeout as delay } from 'node:timers/promises';`,
        `spawn('bash', ['-c', ${JSON.stringify(bashCmd)}], { stdio: 'ignore' });`,
        `for (let i = 0; i < 60 && !existsSync(${JSON.stringify(survivorFile)}); i++) await delay(25);`,
        `process.exit(0);`,
      ].join('\n')
    );

    let recorded: { pid: number; startTimeTicks: string } | null = null;
    try {
      const result = await profile.runLocalTestProfile({
        args: [],
        baseEnv: ambient.env,
        cwd: PACKAGE_ROOT,
        leakGraceMs: 400,
        leakSettleMs: 100,
        vitestCliPath: leakyVitest,
      });
      recorded = JSON.parse(readFileSync(survivorFile, 'utf8')) as {
        pid: number;
        startTimeTicks: string;
      };
      expect(recorded.pid).toBeGreaterThan(0);
      expect(result.exitCode).toBe(1);
      expect(result.classification).toBe('setup_or_resource');
      expect(result.reason).toBe('leaked_child_processes');
      expect(result.leakedProcesses.length).toBeGreaterThan(0);
      expect(processIsGone(recorded.pid)).toBe(true);
    } finally {
      if (recorded && !processIsGone(recorded.pid)) {
        try {
          const stat = readFileSync(`/proc/${recorded.pid}/stat`, 'utf8');
          const fields = stat
            .slice(stat.lastIndexOf(')') + 2)
            .trim()
            .split(/\s+/u);
          if (fields[19] === recorded.startTimeTicks) {
            process.kill(recorded.pid, 'SIGKILL');
          }
        } catch {
          // Already exited.
        }
      }
    }
  });

  it('W8 escapes a Git-worktree TMPDIR and sets GIT_CEILING_DIRECTORIES so native Git discovery sees no checkout', async () => {
    const profile = await import('./test-support/local-test-profile.mjs');
    const ambient = createPoisonedAmbientHome();
    const fakeCheckout = join(ambient.root, 'fake-checkout');
    mkdirSync(join(fakeCheckout, '.git', 'objects'), { recursive: true });
    mkdirSync(join(fakeCheckout, '.git', 'refs'), { recursive: true });
    writeFileSync(join(fakeCheckout, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const nestedTmp = join(fakeCheckout, 'tmp');
    mkdirSync(nestedTmp, { recursive: true });

    const observedPath = join(ambient.root, 'git-discovery.json');
    const probeVitest = join(ambient.root, 'git-probe-vitest.mjs');
    writeFileSync(
      probeVitest,
      [
        `import { spawnSync } from 'node:child_process';`,
        `import { writeFileSync } from 'node:fs';`,
        `const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {`,
        `  cwd: process.env.HOME,`,
        `  encoding: 'utf8',`,
        `  env: process.env,`,
        `});`,
        `writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({`,
        `  home: process.env.HOME ?? null,`,
        `  ceiling: process.env.GIT_CEILING_DIRECTORIES ?? null,`,
        `  gitStatus: probe.status,`,
        `  gitStdout: (probe.stdout ?? '').trim(),`,
        `}));`,
      ].join('\n')
    );

    const result = await profile.runLocalTestProfile({
      args: [],
      baseEnv: {
        ...ambient.env,
        TMPDIR: nestedTmp,
        TMP: nestedTmp,
        TEMP: nestedTmp,
      },
      cwd: PACKAGE_ROOT,
      vitestCliPath: probeVitest,
    });

    expect(result.exitCode).toBe(0);
    const observed = JSON.parse(readFileSync(observedPath, 'utf8')) as {
      home: string | null;
      ceiling: string | null;
      gitStatus: number | null;
      gitStdout: string;
    };
    expect(observed.home).toBeTruthy();
    expect(observed.home!.startsWith(`${fakeCheckout}/`)).toBe(false);
    expect(observed.ceiling).toBeTruthy();
    expect(observed.gitStatus).not.toBe(0);
    expect(observed.gitStdout).not.toBe('true');
  });

  it('distinguishes timeout/resource failures from protocol assertion failures', async () => {
    const profile = await import('./test-support/local-test-profile.mjs');
    expect(
      profile.classifyLocalProfileFailure({
        exitCode: 1,
        signal: null,
        leakedProcesses: [],
        output: 'Error: Test timed out in 60000ms.',
      })
    ).toEqual({ classification: 'setup_or_resource', reason: 'timeout_or_contention' });

    expect(
      profile.classifyLocalProfileFailure({
        exitCode: 1,
        signal: null,
        leakedProcesses: [],
        output: 'Error: Cannot find module @openkit/worker-protocol (ERR_MODULE_NOT_FOUND)',
      })
    ).toEqual({ classification: 'setup_or_resource', reason: 'environment_or_setup' });

    expect(
      profile.classifyLocalProfileFailure({
        exitCode: 1,
        signal: null,
        leakedProcesses: [],
        output: 'AssertionError: expected "failed" to be "completed"',
      })
    ).toEqual({ classification: 'protocol_or_contract', reason: 'test_assertion_failed' });

    for (const mixedOutput of [
      'AssertionError: expected "spawn ENOENT" to match /EACCES/',
      'AssertionError: expected status to be failed\ntimed out waiting for terminal',
      'FAIL src/adapters/opencode-native.test.ts\nError: ENOENT: no such file',
      'TAP version 13\n1..1\nnot ok 1 - src/adapters/codex.test.ts > fails closed\n  message: ETIMEDOUT',
      'TAP version 13\n1..1\nnot ok 1 - src/adapters/codex.test.ts > refuses unreadable config\n  message: EACCES: permission denied',
    ]) {
      expect(
        profile.classifyLocalProfileFailure({
          exitCode: 1,
          signal: null,
          leakedProcesses: [],
          output: mixedOutput,
        }),
        mixedOutput
      ).toEqual({ classification: 'protocol_or_contract', reason: 'test_assertion_failed' });
    }

    expect(
      profile.classifyLocalProfileFailure({
        exitCode: 1,
        signal: null,
        leakedProcesses: ['9999 node'],
        output: 'AssertionError: expected status to be failed',
      })
    ).toEqual({ classification: 'protocol_or_contract', reason: 'test_assertion_failed' });

    expect(
      profile.classifyLocalProfileFailure({
        exitCode: 0,
        signal: null,
        leakedProcesses: ['9999 node'],
        output: '',
      })
    ).toEqual({ classification: 'setup_or_resource', reason: 'leaked_child_processes' });
  });

  it('runs the OpenCode provider-collision and cold-restart cases cleanly under poisoned ambient HOME', () => {
    const ambient = createPoisonedAmbientHome();
    const run = spawnSync(
      process.execPath,
      [
        PROFILE_SCRIPT,
        'src/adapters/opencode-native.test.ts',
        '-t',
        'overlays a native provider collision|preserves native credentials across a cold restart',
      ],
      {
        cwd: PACKAGE_ROOT,
        env: ambient.env,
        encoding: 'utf8',
        timeout: 120_000,
      }
    );
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stderr).toContain(
      '[worker-shim:test:local] status=pass classification=ok reason=passed leakedChildren=0'
    );
  }, 120_000);
});
