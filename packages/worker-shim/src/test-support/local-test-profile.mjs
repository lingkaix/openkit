import { existsSync, mkdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let hooksInstalled = false;
async function loadProcessSupervisor() {
  try {
    const [supervisor, deadline] = await Promise.all([
      import('../process-supervisor.js'),
      import('../lifecycle-deadline.js'),
    ]);
    return { ...supervisor, ...deadline };
  } catch (error) {
    if (hooksInstalled || error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    hooksInstalled = true;
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier.endsWith('.js') && specifier.startsWith('.') && context.parentURL) {
          const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
          if (existsSync(candidate)) return { url: candidate.href, shortCircuit: true };
        }
        return next(specifier, context);
      },
    });
    const [supervisor, deadline] = await Promise.all([
      import('../process-supervisor.ts'),
      import('../lifecycle-deadline.ts'),
    ]);
    return { ...supervisor, ...deadline };
  }
}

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
export async function prepareIsolatedEnvironment(baseEnv = process.env) {
  const { cleanupOwnedDirectory, createOwnedDirectory } = await loadProcessSupervisor();
  const preferredTmp = baseEnv.TMPDIR || baseEnv.TMP || baseEnv.TEMP || tmpdir();
  const owned = await createOwnedDirectory({
    parentDir: preferredTmp,
    prefix: 'openkit-worker-shim-local-',
  });
  const root = owned.path;
  const home = join(root, 'home');
  const xdgConfig = join(root, 'xdg', 'config');
  const xdgData = join(root, 'xdg', 'data');
  const xdgState = join(root, 'xdg', 'state');
  const xdgCache = join(root, 'xdg', 'cache');
  const isolatedTmp = join(root, 'tmp');
  for (const directory of [home, xdgConfig, xdgData, xdgState, xdgCache, isolatedTmp]) {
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
  env.TMPDIR = isolatedTmp;
  env.TMP = isolatedTmp;
  env.TEMP = isolatedTmp;
  env.GIT_CEILING_DIRECTORIES = owned.realParent;
  env.VITEST_MAX_WORKERS = '1';
  return {
    root,
    owned,
    env,
    cleanup(stopProved = true) {
      return cleanupOwnedDirectory(owned, { stopProved });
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
  const { LifecycleDeadline, startSupervisedProcess } = await loadProcessSupervisor();
  const startedAt = Date.now();
  const isolated = await prepareIsolatedEnvironment(baseEnv);
  const vitestArgs = buildVitestArgs(args);
  let outputTail = '';
  const appendOutput = (chunk) => {
    const text = chunk.toString('utf8');
    outputTail += text;
    if (outputTail.length > OUTPUT_TAIL_MAX_BYTES) {
      outputTail = outputTail.slice(-OUTPUT_TAIL_MAX_BYTES);
    }
  };
  let proc = null;
  let stopProved = false;
  let forwardedSignal = false;
  const forwardSignal = () => {
    if (forwardedSignal || !proc) return;
    forwardedSignal = true;
    void proc.stop({ termGraceMs: leakGraceMs });
  };
  const onSigInt = () => forwardSignal();
  const onSigTerm = () => forwardSignal();
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    proc = await startSupervisedProcess({
      command: process.execPath,
      args: [vitestCliPath, ...vitestArgs],
      cwd,
      env: isolated.env,
      stdio: 'ignore-stdin',
    });

    proc.stdout.on('data', (chunk) => {
      appendOutput(chunk);
      if (streamOutput) process.stdout.write(chunk);
    });
    proc.stderr.on('data', (chunk) => {
      appendOutput(chunk);
      if (streamOutput) process.stderr.write(chunk);
    });

    const { code, signal } = await proc.unexpectedExit;
    const settled = await proc.waitForNaturalExit(
      new LifecycleDeadline(Math.max(1, leakSettleMs), 0)
    );
    let leakedProcesses = [];
    if (settled.stopProved) {
      stopProved = true;
    } else {
      leakedProcesses =
        settled.survivorPids.length > 0
          ? settled.survivorPids.map(String)
          : [settled.reason ?? 'unproved'];
      const reaped = await proc.stop({
        deadline: new LifecycleDeadline(leakGraceMs + 1_000, leakGraceMs + 1_000),
        termGraceMs: leakGraceMs,
      });
      stopProved = reaped.stopProved;
    }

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
    if (proc && !stopProved) {
      const emergency = await proc
        .stop({
          deadline: new LifecycleDeadline(leakGraceMs + 1_000, leakGraceMs + 1_000),
          termGraceMs: leakGraceMs,
        })
        .catch(() => ({ stopProved: false }));
      stopProved = emergency.stopProved;
    }
    await isolated.cleanup(stopProved);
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
