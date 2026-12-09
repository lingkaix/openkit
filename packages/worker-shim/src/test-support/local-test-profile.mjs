import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_VITEST_CLI = join(PACKAGE_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const OUTPUT_TAIL_MAX_BYTES = 64 * 1024;

/** Ambient runtime-configuration variables scrubbed so developer homes cannot leak into tests. */
export const SCRUBBED_AMBIENT_ENV_KEYS = Object.freeze([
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
  'VITEST_MAX_WORKERS',
]);

/** Build the isolated environment and disposable home layout for one local profile run. */
export function prepareIsolatedEnvironment(baseEnv = process.env) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-worker-shim-local-'));
  const identity = lstatSync(root);
  const home = join(root, 'home');
  const xdgConfig = join(root, 'xdg', 'config');
  const xdgData = join(root, 'xdg', 'data');
  const xdgState = join(root, 'xdg', 'state');
  const xdgCache = join(root, 'xdg', 'cache');
  for (const directory of [home, xdgConfig, xdgData, xdgState, xdgCache]) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
  }
  const env = { ...baseEnv };
  for (const key of SCRUBBED_AMBIENT_ENV_KEYS) {
    delete env[key];
  }
  env.HOME = home;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_DATA_HOME = xdgData;
  env.XDG_STATE_HOME = xdgState;
  env.XDG_CACHE_HOME = xdgCache;
  env.VITEST_MAX_WORKERS = '1';
  return {
    root,
    env,
    cleanup() {
      const current = lstatSync(root, { throwIfNoEntry: false });
      if (current?.isDirectory() && current.dev === identity.dev && current.ino === identity.ino) {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

/** Build Vitest arguments with bounded concurrency and tap-flat reporting. */
export function buildVitestArgs(rawArgs = []) {
  const passthrough = rawArgs[0] === '--' ? rawArgs.slice(1) : [...rawArgs];
  return [
    'run',
    '--maxWorkers=1',
    '--no-file-parallelism',
    '--retry=0',
    '--reporter=tap-flat',
    ...passthrough,
  ];
}

const TEST_FAILURE_MARKER = /\bAssertionError\b|^\s*FAIL\s+|^\s*not ok\b/mu;

/** Classify a local profile outcome into ok, setup/resource contention, or protocol/contract failure. */
export function classifyLocalProfileFailure({ exitCode, signal, leakedProcesses, output = '' }) {
  if (exitCode === 0 && signal === null) {
    if (leakedProcesses.length > 0) {
      return { classification: 'setup_or_resource', reason: 'leaked_child_processes' };
    }
    return { classification: 'ok', reason: 'passed' };
  }
  if (signal !== null) {
    return { classification: 'setup_or_resource', reason: 'terminated_by_signal' };
  }
  if (TEST_FAILURE_MARKER.test(output)) {
    return { classification: 'protocol_or_contract', reason: 'test_assertion_failed' };
  }
  if (leakedProcesses.length > 0) {
    return { classification: 'setup_or_resource', reason: 'leaked_child_processes' };
  }
  if (/Test timed out in|Hook timed out in|\bETIMEDOUT\b|timed out waiting for/iu.test(output)) {
    return { classification: 'setup_or_resource', reason: 'timeout_or_contention' };
  }
  if (
    /ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package|\bENOENT\b|\bEACCES\b|\bEADDRINUSE\b|\bEMFILE\b|\bENOMEM\b|\bENOSPC\b/u.test(
      output
    )
  ) {
    return { classification: 'setup_or_resource', reason: 'environment_or_setup' };
  }
  return { classification: 'protocol_or_contract', reason: 'test_assertion_failed' };
}

function processGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function listProcessGroupMembers(pgid) {
  const probe = spawnSync('ps', ['-o', 'pid=,comm=', '-g', String(pgid)], {
    encoding: 'utf8',
    timeout: 2_000,
  });
  if (probe.error || probe.status !== 0) return [String(pgid)];
  const lines = (probe.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines : [String(pgid)];
}

async function waitUntilProcessGroupGone(pgid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processGroupAlive(pgid)) return true;
    await delay(25);
  }
  return !processGroupAlive(pgid);
}

async function detectAndCleanLeakedGroup(pgid, { settleMs = 250, graceMs = 2_000 } = {}) {
  if (process.platform === 'win32' || !pgid) return [];
  if (await waitUntilProcessGroupGone(pgid, settleMs)) return [];
  const leaked = listProcessGroupMembers(pgid);
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch (error) {
    if (error?.code === 'ESRCH') return leaked;
  }
  if (!(await waitUntilProcessGroupGone(pgid, graceMs))) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error;
    }
    await waitUntilProcessGroupGone(pgid, 1_000);
  }
  return leaked;
}

/** Run worker-shim tests under the isolated, bounded-concurrency local profile. */
export async function runLocalTestProfile({
  args = [],
  baseEnv = process.env,
  cwd = PACKAGE_ROOT,
  vitestCliPath = DEFAULT_VITEST_CLI,
  streamOutput = false,
  leakSettleMs = 250,
  leakGraceMs = 2_000,
} = {}) {
  const startedAt = Date.now();
  const isolated = prepareIsolatedEnvironment(baseEnv);
  const vitestArgs = buildVitestArgs(args);
  let outputTail = '';
  const appendOutput = (chunk) => {
    const text = chunk.toString('utf8');
    outputTail += text;
    if (outputTail.length > OUTPUT_TAIL_MAX_BYTES) {
      outputTail = outputTail.slice(-OUTPUT_TAIL_MAX_BYTES);
    }
  };
  let pgid = null;
  let forwardedSignal = false;
  const forwardSignal = (signal) => {
    if (forwardedSignal || !pgid || process.platform === 'win32') return;
    forwardedSignal = true;
    try {
      process.kill(-pgid, signal);
    } catch {
      // Group already exited.
    }
  };
  const onSigInt = () => forwardSignal('SIGINT');
  const onSigTerm = () => forwardSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    const child = spawn(process.execPath, [vitestCliPath, ...vitestArgs], {
      cwd,
      env: isolated.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    pgid = child.pid ?? null;

    child.stdout.on('data', (chunk) => {
      appendOutput(chunk);
      if (streamOutput) process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      appendOutput(chunk);
      if (streamOutput) process.stderr.write(chunk);
    });

    const { code, signal } = await new Promise((resolveExit, rejectExit) => {
      child.once('error', rejectExit);
      child.once('exit', (exitCode, exitSignal) =>
        resolveExit({ code: exitCode, signal: exitSignal })
      );
    });

    const leakedProcesses = await detectAndCleanLeakedGroup(pgid, {
      settleMs: leakSettleMs,
      graceMs: leakGraceMs,
    });
    const { classification, reason } = classifyLocalProfileFailure({
      exitCode: code,
      signal,
      leakedProcesses,
      output: outputTail,
    });
    const exitCode = leakedProcesses.length > 0 ? 1 : (code ?? 1);
    const durationMs = Date.now() - startedAt;
    return {
      classification,
      durationMs,
      exitCode,
      leakedProcesses,
      reason,
      signal,
    };
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    isolated.cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await runLocalTestProfile({
    args: process.argv.slice(2),
    streamOutput: true,
  });
  const status = result.exitCode === 0 ? 'pass' : 'fail';
  const leakDetail =
    result.leakedProcesses.length > 0 ? ` leaked=[${result.leakedProcesses.join('; ')}]` : '';
  process.stderr.write(
    `[worker-shim:test:local] status=${status} classification=${result.classification} reason=${result.reason} leakedChildren=${result.leakedProcesses.length} durationMs=${result.durationMs}${leakDetail}\n`
  );
  process.exitCode = result.exitCode;
}
