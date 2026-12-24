import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  WORKER_CONTRACT_V2,
  WORKER_LIVE_STEER_FEATURE,
  type WorkerLiveReport,
  type WorkerLiveReportAdapter,
  WorkerLiveReportEmissionSchema,
  WorkerReportNativeVersionSchema,
} from '@openkit/worker-protocol';
import type { WorkerShimEnvironment } from './turn.js';

const execFileAsync = promisify(execFile);

/**
 * A program that gives no answer counts as missing, and Core then refuses the Worker for good. A busy Host
 * can start a program slowly, so the limit only ends one that hangs. Core bounds the whole start.
 */
const PROBE_TIMEOUT_MS = 60_000;
const PROBE_MAX_BUFFER = 4_096;

/** Bounded executable probe contract injected for unit tests or default OS execution. */
export interface WorkerAdapterVersionProber {
  /** Runs one fixed binary with fixed arguments and returns trimmed stdout, or null if absent/failed. */
  probeVersion(
    command: string,
    args: readonly string[],
    env: Record<string, string>
  ): Promise<string | null>;
  /** Checks whether a required companion executable is present and runnable on PATH. */
  hasExecutable(command: string, env: Record<string, string>): Promise<boolean>;
}

function buildProbeEnvironment(environment?: WorkerShimEnvironment): Record<string, string> {
  const source = environment ?? process.env;
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP']) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  if (!env.PATH) env.PATH = '/usr/local/bin:/usr/bin:/bin';
  return env;
}

async function defaultHasExecutable(
  command: string,
  env: Record<string, string>
): Promise<boolean> {
  if (command.includes('/')) {
    try {
      await access(command, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const searchDirs = (env.PATH ?? '').split(':').filter((entry) => entry.length > 0);
  for (const dir of searchDirs) {
    try {
      await access(path.join(dir, command), constants.X_OK);
      return true;
    } catch {
      // Continue searching PATH entries.
    }
  }
  return false;
}

async function defaultProbeVersion(
  command: string,
  args: readonly string[],
  env: Record<string, string>
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(command, [...args], {
      env,
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
      windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

const DEFAULT_PROBER: WorkerAdapterVersionProber = {
  probeVersion: defaultProbeVersion,
  hasExecutable: defaultHasExecutable,
};

function normalizeNativeVersion(raw: string | null, prefixPattern?: RegExp): string | null {
  if (!raw) return null;
  const firstLine = raw.split(/\r?\n/u, 1)[0]?.trim() ?? '';
  const stripped = prefixPattern ? firstLine.replace(prefixPattern, '') : firstLine;
  const candidate = stripped.trim();
  const parsed = WorkerReportNativeVersionSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Probes the installed native binaries for the registered Worker adapters and returns the
 * bounded Worker contract v2 live report emitted on every full harness poll.
 */
export async function discoverWorkerLiveReport(
  options: {
    readonly environment?: WorkerShimEnvironment | undefined;
    readonly prober?: WorkerAdapterVersionProber | undefined;
  } = {}
): Promise<WorkerLiveReport> {
  const prober = options.prober ?? DEFAULT_PROBER;
  const env = buildProbeEnvironment(options.environment);
  const adapters: WorkerLiveReportAdapter[] = [];

  const codexVersion = normalizeNativeVersion(
    await prober.probeVersion('codex', ['--version'], env),
    /^codex(?:-cli)?\s+v?/u
  );
  if (codexVersion) {
    adapters.push({
      kind: 'codex',
      nativeVersion: codexVersion,
      features: [WORKER_LIVE_STEER_FEATURE],
    });
  }

  const opencodeVersion = normalizeNativeVersion(
    await prober.probeVersion('opencode', ['--version'], {
      ...env,
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
    }),
    /^opencode\s+v?/u
  );
  if (opencodeVersion) {
    adapters.push({
      kind: 'opencode',
      nativeVersion: opencodeVersion,
      features: [],
    });
  }

  if (await prober.hasExecutable('openkit-pi-runtime-host', env)) {
    const piVersion = normalizeNativeVersion(
      await prober.probeVersion('pi', ['--version'], {
        ...env,
        PI_OFFLINE: '1',
        PI_SKIP_VERSION_CHECK: '1',
        PI_TELEMETRY: '0',
      }),
      /^pi\s+v?/u
    );
    if (piVersion) {
      adapters.push({
        kind: 'pi',
        nativeVersion: piVersion,
        features: [WORKER_LIVE_STEER_FEATURE],
      });
    }
  }

  return WorkerLiveReportEmissionSchema.parse({
    contract: WORKER_CONTRACT_V2,
    adapters,
  });
}
