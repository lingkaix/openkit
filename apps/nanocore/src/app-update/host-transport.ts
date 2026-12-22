import { spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { sep } from 'node:path';

import type { AppUpdateStatusResponse } from '@openkit/app-api-schemas';
import type { OpenKitAppUpdateConfig } from '@openkit/config-schema';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  APP_UPDATE_RECEIPT_LIMIT_BYTES,
  type AppUpdateHostCommand,
  encodeAppUpdateHostCommand,
  parseAppUpdateHostOutput,
} from './host-request.js';

/** Result of one helper invocation. */
export type AppUpdateHostResult =
  | { readonly ok: true; readonly status: AppUpdateStatusResponse }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** Process-independent host helper transport. */
export interface AppUpdateHostTransport {
  /** A fixed transport is configured. A receipt router reports the current prepare target. */
  readonly configured?: boolean;
  /** Sends one closed helper command and returns the host observation. */
  invoke(command: AppUpdateHostCommand): Promise<AppUpdateHostResult>;
}

const SSH_TIMEOUT_MS = 20_000;

/** Minimal child-process surface used by the SSH helper invoke. */
export interface AppUpdateHostChild {
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
}

/**
 * Builds the fixed SSH argument vector for the configured App-update identity.
 *
 * @param config Admitted App-update SSH configuration.
 * @returns Argument vector with no remote command or shell interpolation.
 */
export function buildAppUpdateSshArgs(config: OpenKitAppUpdateConfig): string[] {
  return [
    '-F',
    '/dev/null',
    '-o',
    'BatchMode=yes',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${config.knownHostsFile}`,
    '-o',
    `IdentityFile=${config.identityFile}`,
    '-o',
    'ForwardAgent=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'RequestTTY=no',
    '-p',
    String(config.port),
    '--',
    `${config.user}@${config.host}`,
  ];
}

/**
 * Rejects App-update identity files that are missing, linked, or inside Data Root.
 *
 * @param path Candidate absolute identity or known-hosts path.
 * @param dataRoot NanoCore data root, when configured.
 */
export function assertAppUpdateSecretPath(path: string, dataRoot: string | null): void {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new Error('App-update SSH identity must be a regular file.');
  }

  if (!dataRoot) {
    return;
  }

  const candidate = realpathSync(path);
  const root = realpathSync(dataRoot);
  if (candidate === root || candidate.startsWith(`${root}${sep}`)) {
    throw new Error('App-update SSH identity must stay outside Data Root.');
  }
}

/**
 * Asynchronous request-time check rejecting App-update identity files that are missing, linked, or
 * inside Data Root without blocking the serving thread on synchronous filesystem work.
 */
export async function assertAppUpdateSecretPathAsync(
  path: string,
  dataRoot: string | null
): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new Error('App-update SSH identity must be a regular file.');
  }

  if (!dataRoot) {
    return;
  }

  const [candidate, root] = await Promise.all([realpath(path), realpath(dataRoot)]);
  if (candidate === root || candidate.startsWith(`${root}${sep}`)) {
    throw new Error('App-update SSH identity must stay outside Data Root.');
  }
}

/**
 * Reads one helper process with a bounded stdout cap and closed stdin error handling.
 *
 * @param child Spawned SSH or test double.
 * @param stdin Closed helper command bytes.
 * @param options Optional deadline override for tests.
 * @returns Host observation or coded failure.
 */
export function invokeAppUpdateHostChild(
  child: AppUpdateHostChild,
  stdin: Buffer,
  options?: { readonly timeoutMs?: number }
): Promise<AppUpdateHostResult> {
  return new Promise<AppUpdateHostResult>((resolveResult) => {
    const stdout: Buffer[] = [];
    let received = 0;
    let settled = false;
    const finish = (result: AppUpdateHostResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      resolveResult(result);
    };
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      finish({
        ok: false,
        code: 'app_update_unavailable',
        message: 'App-update host helper did not answer before the deadline.',
      });
    }, options?.timeoutMs ?? SSH_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      received += chunk.byteLength;
      if (received > APP_UPDATE_RECEIPT_LIMIT_BYTES) {
        stdout.length = 0;
        child.kill('SIGKILL');
        finish({
          ok: false,
          code: 'app_update_recovery_required',
          message: 'App-update host output exceeds the 64 KiB receipt limit.',
        });
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.resume();
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE') {
        return;
      }
      finish({
        ok: false,
        code: 'app_update_unavailable',
        message: 'App-update host helper input failed.',
      });
    });
    child.on('error', () =>
      finish({
        ok: false,
        code: 'app_update_unavailable',
        message: 'App-update host helper could not start.',
      })
    );
    child.on('close', (exitCode, signal) => {
      if (settled) {
        return;
      }
      const output = Buffer.concat(stdout);
      if (output.byteLength === 0) {
        if (exitCode !== 0) {
          // Raw stderr can contain host paths and secrets. Retain only process facts.
          console.warn('App-update host helper exited before its observation.', {
            code: 'app_update_helper_exit_before_envelope',
            exitCode,
            signal: signal ?? null,
          });
        }
        finish({
          ok: false,
          code: 'app_update_unavailable',
          message: 'App-update host helper returned no observation.',
        });
        return;
      }
      finish(parseAppUpdateHostOutput(output));
    });
    child.stdin?.end(stdin);
  });
}

/**
 * Asynchronously classifies a missing, linked, or in-tree App-update identity without exposing the path.
 *
 * @param path Candidate absolute identity or known-hosts path.
 * @param dataRoot NanoCore data root, when configured.
 * @returns Coded unavailable result, or null when the path is a regular file outside Data Root.
 */
async function classifyAppUpdateSecretPathAsync(
  path: string,
  dataRoot: string | null
): Promise<AppUpdateHostResult | null> {
  try {
    await assertAppUpdateSecretPathAsync(path, dataRoot);
    return null;
  } catch (cause) {
    try {
      logRedactedErrorCause('replaced_error', cause);
    } catch {
      // A cause log cannot replace the fixed result.
    }
    return {
      ok: false,
      code: 'app_update_unavailable',
      message: 'App-update SSH identity is not a usable regular file.',
    };
  }
}

function normalizeReceiptRequestId(requestId: string): string {
  return requestId.toLowerCase();
}

/**
 * A request ID identifies a receipt at one host. Capture the target before prepare awaits
 * SSH; a later start or status never follows a configuration edit to another host.
 */
export function createAppUpdateReceiptTransport(
  current: () => OpenKitAppUpdateConfig | undefined,
  connect: (config: OpenKitAppUpdateConfig) => AppUpdateHostTransport
): AppUpdateHostTransport {
  const boot = current();
  const prepared = new Map<string, AppUpdateHostTransport>();
  return {
    get configured() {
      return current() !== undefined;
    },
    async invoke(command) {
      const config = command.op === 'prepare' ? current() : boot;
      const owner =
        command.op === 'prepare'
          ? undefined
          : prepared.get(normalizeReceiptRequestId(command.requestId));
      const transport = owner ?? (config && connect(config));
      if (!transport)
        return {
          ok: false,
          code: 'app_update_unconfigured',
          message: 'App update is not configured.',
        };
      const result = await transport.invoke(command);
      if (command.op === 'prepare' && result.ok) {
        const id = normalizeReceiptRequestId(result.status.requestId);
        if (prepared.has(id))
          return {
            ok: false,
            code: 'app_update_recovery_required',
            message: 'App-update receipt identity is already in use. Inspect the host.',
          };
        prepared.set(id, transport);
      }
      return result;
    },
  };
}

/**
 * Creates the production SSH transport bound to one admitted App-update identity.
 *
 * Missing, linked, or in-tree identity files keep Core serving and classify helper
 * invokes as unavailable. They do not throw from app construction.
 *
 * @param config Admitted SSH configuration.
 * @param dataRoot NanoCore data root used to reject in-tree keys.
 * @returns Host transport.
 */
export function createSshAppUpdateHostTransport(
  config: OpenKitAppUpdateConfig,
  dataRoot: string | null
): AppUpdateHostTransport {
  const args = buildAppUpdateSshArgs(config);

  return {
    invoke: async (command) => {
      const identityError =
        (await classifyAppUpdateSecretPathAsync(config.identityFile, dataRoot)) ??
        (await classifyAppUpdateSecretPathAsync(config.knownHostsFile, dataRoot));
      if (identityError) {
        return identityError;
      }
      const stdin = encodeAppUpdateHostCommand(command);
      return await invokeAppUpdateHostChild(
        spawn('ssh', args, {
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
        stdin
      );
    },
  };
}
