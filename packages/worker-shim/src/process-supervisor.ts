/**
 * Single package-internal owner for child-process supervision and owned-directory cleanup.
 *
 * Anchors:
 * - docs/core/fault-tolerance.md (One owner/deadline per operation; Release By Proof)
 * - docs/core/sandbox.md (Unproved Worker stop drains and recycles the Sandbox incarnation)
 * - docs/core/runtime-model.md (Converge on desired state; report evidence; adopt no predecessor)
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { type Duplex, PassThrough, type Readable, type Writable } from 'node:stream';
import {
  createPrivateTree,
  makePrivateTreeDirectory,
  movePrivateTree,
  removePrivateTree,
} from '@openkit/storage';
import type { WorkerResidentTurn } from './adapter-registry.js';
import {
  createLifecycleDeadline,
  LIFECYCLE_DEFAULTS,
  type LifecycleDeadline,
  SYSTEM_WORKER_CLOCK,
  type WorkerClock,
} from './lifecycle-deadline.js';

/** Closed failure classification for child launches that never started a live process. */
export type ProcessSpawnFailureKind =
  | 'aborted'
  | 'cwd_invalid'
  | 'executable_missing'
  | 'permission_denied'
  | 'resource_exhausted'
  | 'spawn_failed'
  | 'unsupported_platform';

/** Error thrown when a child launch fails before a supervised process starts. */
export class ProcessSpawnError extends Error {
  readonly neverStarted = true as const;
  readonly kind: ProcessSpawnFailureKind;
  readonly code?: string | undefined;

  constructor(kind: ProcessSpawnFailureKind, message: string, code?: string | undefined) {
    super(message);
    this.name = 'ProcessSpawnError';
    this.kind = kind;
    this.code = code;
  }
}

/** Specification for launching one supervised child process tree. */
export interface SupervisedProcessSpec {
  /** A dedicated native host requires proof for the entire binding, including daemons. */
  readonly bindingHost?: boolean;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly stdio?: 'pipes' | 'ignore-stdin' | 'ignore-stdin-with-fd3' | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Existing deadline consumed when `signal` starts cleanup; omission keeps the independent stop default. */
  readonly signalStopDeadline?: LifecycleDeadline | undefined;
  /** Adapter-owned signal escalation window used when `signal` starts cleanup. */
  readonly signalStopTermGraceMs?: number | undefined;
  readonly clock?: WorkerClock | undefined;
  readonly onExit?:
    | ((info: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void)
    | undefined;
  readonly spawnOverride?:
    | ((
        command: string,
        args: readonly string[],
        options: { readonly cwd?: string | undefined; readonly env: NodeJS.ProcessEnv }
      ) => ChildProcess)
    | undefined;
}

/** Bounded stop options for one supervised process tree. */
export interface ProcessStopOptions {
  readonly deadline?: LifecycleDeadline | undefined;
  readonly graceful?: ((workBudgetMs: number) => Promise<void> | void) | undefined;
  readonly termGraceMs?: number | undefined;
}

/** Outcome of stopping or passively awaiting exit of a supervised process tree. */
export interface ProcessStopResult {
  readonly stopProved: boolean;
  readonly reason?:
    | 'descendants_alive'
    | 'join_timeout'
    | 'pipes_undrained'
    | 'proc_unavailable'
    | 'root_alive'
    | 'signal_failed'
    | undefined;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly gracefulExit: boolean;
  readonly forcedKill: boolean;
  readonly pipesDrained: boolean;
  readonly survivorPids: readonly number[];
}

/** Handle to a running or terminated supervised child process tree. */
export interface SupervisedProcess {
  readonly pid: number;
  readonly stdin: Writable | null;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly channel: Duplex | null;
  readonly unexpectedExit: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  state(): 'absent' | 'running' | 'stopping' | 'unknown';
  waitForNaturalExit(deadline: LifecycleDeadline): Promise<ProcessStopResult>;
  stop(options?: ProcessStopOptions): Promise<ProcessStopResult>;
}

/** Pinned `(dev, ino, uid)` identity of a directory owned by a Turn, probe, or profile run. */
export interface OwnedDirectory {
  readonly path: string;
  readonly realParent: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly uid: bigint;
}

/** Result of quiescent owned-directory cleanup or Vitest-teardown quarantine. */
export type OwnedDirectoryCleanupResult =
  | { readonly cleaned: true; readonly status: 'cleaned' | 'already_absent'; readonly path: string }
  | {
      readonly cleaned: false;
      readonly status:
        | 'quarantined'
        | 'retained_unproved'
        | 'refused_identity_mismatch'
        | 'refused_mount_boundary';
      readonly path: string;
    };

interface ProcStatRecord {
  readonly pid: number;
  readonly state: string;
  readonly ppid: number;
  readonly pgrp: number;
  readonly session: number;
  readonly startTimeTicks: string;
  readonly startTicksBig: bigint;
}

interface PinnedRootIdentity {
  readonly pid: number;
  readonly startTimeTicks: string;
  readonly startTicksBig: bigint;
  readonly isSessionLeader: boolean;
}

type CensusOutcome =
  | {
      readonly ok: true;
      readonly wrapped: boolean;
      readonly members: readonly ProcStatRecord[];
    }
  | {
      readonly ok: false;
    };

const exactPathDirectories = new WeakSet<OwnedDirectory>();

function parseProcStat(pid: number, raw: string): ProcStatRecord | null {
  const closeParen = raw.lastIndexOf(')');
  if (closeParen < 0 || closeParen + 2 >= raw.length) return null;
  const fields = raw
    .slice(closeParen + 2)
    .trim()
    .split(/\s+/u);
  if (fields.length < 20) return null;
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const session = Number(fields[3]);
  const startTimeTicks = fields[19];
  if (
    !state ||
    !startTimeTicks ||
    !Number.isInteger(ppid) ||
    !Number.isInteger(pgrp) ||
    !Number.isInteger(session) ||
    !/^\d+$/u.test(startTimeTicks)
  ) {
    return null;
  }
  return {
    pid,
    state,
    ppid,
    pgrp,
    session,
    startTimeTicks,
    startTicksBig: BigInt(startTimeTicks),
  };
}

function readProcStat(
  pid: number
):
  | { readonly kind: 'ok'; readonly stat: ProcStatRecord }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unavailable' } {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const parsed = parseProcStat(pid, text);
    return parsed ? { kind: 'ok', stat: parsed } : { kind: 'unavailable' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return { kind: 'absent' };
    return { kind: 'unavailable' };
  }
}

// A non-binding census proves absence only when the procfs view cannot hide
// possible members. hidepid=invisible/2 or ptraceable/4 omit tasks from
// enumeration entirely, so no scan can certify closure, and an
// undeterminable view fails closed the same way. hidepid=noaccess/1 stays
// admissible: its entries still enumerate and unreadable stats already fail
// the scan. The check runs per census because mount options can change.
function procfsCanHideMembers(): boolean {
  let text: string;
  try {
    text = readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    return true;
  }
  let sawProcMount = false;
  for (const line of text.split('\n')) {
    if (!line) continue;
    const dash = line.indexOf(' - ');
    if (dash < 0) continue;
    const fields = line.slice(0, dash).split(' ');
    const post = line.slice(dash + 3).split(' ');
    if (fields[4] !== '/proc' || post[0] !== 'proc') continue;
    sawProcMount = true;
    const optionSets = [...(fields[5] ?? '').split(','), ...(post[2] ?? '').split(',')];
    for (const option of optionSets) {
      if (!option.startsWith('hidepid=')) continue;
      const value = option.slice('hidepid='.length);
      if (value === '0' || value === 'off' || value === '1' || value === 'noaccess') continue;
      return true;
    }
  }
  return !sawProcMount;
}

function isDeadTaskState(state: string): boolean {
  return state === 'Z' || state === 'X' || state === 'x';
}

function isProcessGoneError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ESRCH'
  );
}

function mapSpawnError(command: string, error: unknown): ProcessSpawnError {
  if (error instanceof ProcessSpawnError) return error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'ENOENT') {
    return new ProcessSpawnError(
      'executable_missing',
      `Executable not found (${command}): ${message}`,
      code
    );
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new ProcessSpawnError(
      'permission_denied',
      `Permission denied spawning ${command}: ${message}`,
      code
    );
  }
  if (code === 'EAGAIN' || code === 'EMFILE' || code === 'ENFILE' || code === 'ENOMEM') {
    return new ProcessSpawnError(
      'resource_exhausted',
      `Resource exhausted spawning ${command}: ${message}`,
      code
    );
  }
  return new ProcessSpawnError('spawn_failed', `Failed to spawn ${command}: ${message}`, code);
}

function sleepOnClock(clock: WorkerClock, ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  if (clock !== SYSTEM_WORKER_CLOCK) {
    return clock.sleep(ms, signal).catch(() => undefined);
  }
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function raceWithClock<T>(
  clock: WorkerClock,
  pending: Promise<T>,
  budgetMs: number
): Promise<{ readonly settled: true; readonly value: T } | { readonly settled: false }> {
  if (budgetMs <= 0) {
    return Promise.race([
      pending.then((value) => ({ settled: true as const, value })),
      Promise.resolve({ settled: false as const }),
    ]);
  }
  const abort = new AbortController();
  try {
    return await Promise.race([
      pending.then((value) => ({ settled: true as const, value })),
      sleepOnClock(clock, budgetMs, abort.signal).then(() => ({ settled: false as const })),
    ]);
  } finally {
    abort.abort();
  }
}

function destroyStreamSafely(
  stream: { destroy?: (() => void) | undefined } | null | undefined
): void {
  if (!stream || typeof stream.destroy !== 'function') return;
  try {
    stream.destroy();
  } catch {
    // Ignore teardown errors on already-closed streams.
  }
}

// One single-threaded Linux subreaper per dedicated host. The private socket
// carries the native PID and, only after ECHILD, the native wait status. It
// is not among the descriptors passed to the runtime. The Worker's Python
// runs isolated from the Workspace, user site packages and PYTHON* settings.
const BINDING_REAPER = String.raw`
import ctypes, errno, os, signal, subprocess, sys

fd = int(sys.argv[1])
def report(value):
    os.write(fd, (str(value) + '\n').encode())

PR_SET_CHILD_SUBREAPER = 36
prctl = getattr(ctypes.CDLL(None), 'prctl', None)
if not prctl or prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
    report('no-prctl')
    os._exit(1)
children_path = '/proc/thread-self/children'
try:
    with open(children_path) as children:
        children.read()
except OSError:
    report('no-children')
    os._exit(1)
signal.signal(signal.SIGCHLD, signal.SIG_DFL)
try:
    host = subprocess.Popen(sys.argv[2:], start_new_session=True, pass_fds=tuple(range(3, fd)))
except OSError as error:
    report(errno.errorcode.get(error.errno, 'EIO'))
    os._exit(1)
for stream in range(fd):
    os.close(stream)

# Never let group escalation kill the reaper. Only the parent sends these
# requests; block them before publishing readiness and consume synchronously.
events = {signal.SIGCHLD, signal.SIGTERM, signal.SIGUSR2}
signal.pthread_sigmask(signal.SIG_BLOCK, events)
self_pid = os.getpid()
report(host.pid)
status = None
WALL = 0x40000000  # include clone children regardless of exit signal

def direct_children():
    try:
        with open(children_path) as children:
            return [int(child) for child in children.read().split() if child.isdigit()]
    except OSError:
        return []

def signal_pid(target_pid, sig):
    if target_pid <= 1 or target_pid == self_pid:
        return
    try:
        os.kill(target_pid, sig)
    except (ProcessLookupError, PermissionError, OSError):
        pass

try:
    while True:
        try:
            pid, result = os.waitpid(-1, os.WNOHANG | WALL)
        except ChildProcessError:
            if status is None:
                os._exit(1)
            code = os.waitstatus_to_exitcode(status)
            report(code if code >= 0 else signal.Signals(-code).name)
            # The shim must receive the proof before it observes our exit.
            os._exit(0 if os.read(fd, 1) == b'1' else 1)
        if pid:
            if pid == host.pid:
                status = result
            continue
        if status is None:
            event = signal.sigwait(events)
            if event != signal.SIGCHLD:
                # OpenShell seccomp rejects negative-PID process-group kills with EPERM.
                # Signal direct children individually; no other thread reaps them, so PIDs
                # cannot be recycled between read and kill. Non-direct descendants are
                # reparented to this subreaper once host exits and are killed below.
                target_sig = signal.SIGTERM if event == signal.SIGTERM else signal.SIGKILL
                signal_pid(host.pid, target_sig)
                for child in direct_children():
                    if child != host.pid:
                        signal_pid(child, target_sig)
            continue

        # The list can omit children during concurrent exit. It is a work list,
        # never proof. No other thread reaps, so no PID can be recycled between
        # this read and the signal. Orphaned grandchildren become direct children.
        for child in direct_children():
            signal_pid(child, signal.SIGKILL)
        signal.sigtimedwait(events, 0.01)
except BaseException:
    # Never fake a custody report or exit 0 on an unexpected error; the Shim sees
    # non-zero exit without proof and marks the stop unproved.
    os._exit(1)
`;

type BindingCustody = {
  pid: number;
  result?: { code: number | null; signal: NodeJS.Signals | null };
};

function bindingPython(): string {
  // Never resolve the custody owner on the runtime's configurable PATH.
  for (const path of ['/usr/local/bin/python3', '/usr/bin/python3']) {
    if (existsSync(path)) return path;
  }
  throw new ProcessSpawnError(
    'unsupported_platform',
    'Binding custody requires python3 at /usr/local/bin/python3 or /usr/bin/python3.'
  );
}

function superviseBinding(child: ChildProcess, fd: number, command: string) {
  const custody: BindingCustody = { pid: -1 };
  const ready = new Promise<void>((resolve, reject) => {
    const channel = child.stdio[fd] as Duplex;
    const reports = createInterface({ input: channel });
    const failed = (error: Error) => reject(mapSpawnError('binding custody python3', error));
    child.once('error', failed);
    reports.on('error', () => channel.destroy());
    reports.on('close', () => {
      child.off('error', failed);
      if (custody.pid < 0)
        reject(
          new Error('Binding custody launch failed: requires Linux prctl and python3 with ctypes.')
        );
    });
    reports.on('line', (line) => {
      if (custody.pid < 0) {
        if (!/^\d+$/u.test(line)) {
          if (line === 'no-prctl' || line === 'no-children') {
            const missing =
              line === 'no-prctl'
                ? 'Linux prctl(PR_SET_CHILD_SUBREAPER)'
                : 'readable /proc/thread-self/children';
            reject(
              new ProcessSpawnError('unsupported_platform', `Binding custody requires ${missing}.`)
            );
          } else {
            reject(mapSpawnError(command, { code: line }));
          }
          return;
        }
        custody.pid = Number(line);
        resolve();
      } else {
        if (/^SIG[A-Z0-9]+$/u.test(line)) {
          custody.result = { code: null, signal: line as NodeJS.Signals };
        } else if (/^\d+$/u.test(line) && Number(line) <= 255) {
          custody.result = { code: Number(line), signal: null };
        }
        channel.end(custody.result ? '1' : '0');
      }
    });
  });
  return { custody, ready };
}

/** Starts a dedicated binding under its own reaper, or pins a utility's POSIX session. */
export async function startSupervisedProcess(
  spec: SupervisedProcessSpec
): Promise<SupervisedProcess> {
  if (spec.signal?.aborted) {
    throw new ProcessSpawnError('aborted', 'Process launch was aborted before spawn.');
  }
  if (!spec.spawnOverride) {
    if (process.platform !== 'linux') {
      throw new ProcessSpawnError(
        'unsupported_platform',
        `Process supervision requires Linux /proc; binding custody requires Linux prctl and python3 (got ${process.platform}).`
      );
    }
    const selfStat = readProcStat(process.pid);
    if (selfStat.kind !== 'ok') {
      throw new ProcessSpawnError('unsupported_platform', 'Linux /proc/<pid>/stat is unavailable.');
    }
  }
  if (spec.cwd !== undefined) {
    try {
      const cwdStats = await stat(spec.cwd);
      if (!cwdStats.isDirectory()) {
        throw new ProcessSpawnError(
          'cwd_invalid',
          `Working directory is not a directory: ${spec.cwd}`,
          'ENOTDIR'
        );
      }
    } catch (error) {
      if (error instanceof ProcessSpawnError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      throw new ProcessSpawnError(
        'cwd_invalid',
        `Working directory is unavailable (${spec.cwd}): ${error instanceof Error ? error.message : String(error)}`,
        code
      );
    }
  }
  if (spec.signal?.aborted) {
    throw new ProcessSpawnError('aborted', 'Process launch was aborted before spawn.');
  }

  const clock = spec.clock ?? SYSTEM_WORKER_CLOCK;
  const stdioMode = spec.stdio ?? 'pipes';
  const stdioConfig: ('pipe' | 'ignore')[] =
    stdioMode === 'pipes'
      ? ['pipe', 'pipe', 'pipe']
      : stdioMode === 'ignore-stdin'
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', 'pipe', 'pipe', 'pipe'];

  // An injected peer supplies its own ChildProcess, not a native host launch.
  const binding = spec.bindingHost && !spec.spawnOverride;
  const reaperFd = stdioConfig.length;
  const executable = binding ? bindingPython() : spec.command;
  let child: ChildProcess;
  try {
    child = spec.spawnOverride
      ? spec.spawnOverride(spec.command, spec.args, { cwd: spec.cwd, env: spec.env })
      : spawn(
          executable,
          binding
            ? ['-I', '-S', '-c', BINDING_REAPER, String(reaperFd), spec.command, ...spec.args]
            : [...spec.args],
          {
            ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
            env: spec.env,
            detached: true,
            shell: false,
            stdio: binding ? [...stdioConfig, 'pipe'] : stdioConfig,
          }
        );
  } catch (error) {
    throw mapSpawnError(executable, error);
  }

  const reaper = binding && child.pid ? superviseBinding(child, reaperFd, spec.command) : undefined;

  // Synchronously pin `(pid, startTimeTicks, pgrp, session)` before yielding to libuv SIGCHLD.
  let pinnedRoot: PinnedRootIdentity | null = null;
  const knownMembers = new Map<number, string>();
  if (!reaper && typeof child.pid === 'number' && child.pid > 0) {
    const initial = readProcStat(child.pid);
    if (initial.kind === 'ok') {
      pinnedRoot = {
        pid: child.pid,
        startTimeTicks: initial.stat.startTimeTicks,
        startTicksBig: initial.stat.startTicksBig,
        isSessionLeader:
          initial.stat.pid === initial.stat.pgrp && initial.stat.pid === initial.stat.session,
      };
      knownMembers.set(child.pid, initial.stat.startTimeTicks);
    }
  }

  const isRealChildProcess = 'spawnfile' in child;
  const getStdin = (): Writable | null => (child.stdin as Writable | null | undefined) ?? null;
  const stdout = (child.stdout as Readable | null | undefined) ?? new PassThrough();
  const stderr = (child.stderr as Readable | null | undefined) ?? new PassThrough();
  const rawChannel = Array.isArray(child.stdio) ? child.stdio[3] : null;
  const channel =
    stdioMode === 'ignore-stdin-with-fd3' &&
    rawChannel !== null &&
    rawChannel !== undefined &&
    typeof rawChannel !== 'number'
      ? (rawChannel as Duplex)
      : null;

  const isRealReadable = (stream: unknown): stream is Readable =>
    typeof stream === 'object' &&
    stream !== null &&
    typeof (stream as Readable).readableEnded === 'boolean';

  let stdoutEnded = isRealReadable(stdout) ? stdout.readableEnded : !child.stdout;
  let stderrEnded = isRealReadable(stderr) ? stderr.readableEnded : !child.stderr;
  let channelEnded =
    channel === null ? true : isRealReadable(channel) ? channel.readableEnded : false;
  let pipeFailure = false;
  let destroyedUndrainedPipes = false;
  let rootExited = child.exitCode !== null || child.signalCode !== null;
  let exitCode: number | null = child.exitCode;
  let exitSignal: NodeJS.Signals | null = child.signalCode;
  let intentionalWaitEntered = false;
  let spawned = !isRealChildProcess;
  let currentState: 'absent' | 'running' | 'stopping' | 'unknown' = rootExited
    ? 'absent'
    : 'running';

  let resolvePipesEnded!: () => void;
  const pipesEndedPromise = new Promise<void>((resolve) => {
    resolvePipesEnded = resolve;
  });
  const isPipeReleased = (stream: unknown, ended: boolean): boolean =>
    ended || (isRealReadable(stream) && stream.destroyed);

  const allPipesReleased = (): boolean =>
    !destroyedUndrainedPipes &&
    isPipeReleased(stdout, stdoutEnded) &&
    isPipeReleased(stderr, stderrEnded) &&
    (channel === null || isPipeReleased(channel, channelEnded));

  const checkPipesComplete = () => {
    if (allPipesReleased()) {
      resolvePipesEnded();
    }
  };
  checkPipesComplete();

  let resolveExitPromise!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExitPromise = resolve;
  });
  if (rootExited) resolveExitPromise();

  let resolveUnexpectedExit!: (value: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }) => void;
  const unexpectedExit = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolve) => {
    resolveUnexpectedExit = resolve;
  });

  const snapshotSessionClosure = (): CensusOutcome => {
    // Only the reaper can attest binding absence. A quiet /proc session or
    // an unexpected reaper exit cannot substitute for its ECHILD report.
    if (reaper && rootExited && exitCode === null && exitSignal === null) {
      return { ok: false };
    }
    // The visibility gate precedes every census result, including the
    // empty-success return: a leader invisible since spawn leaves pinnedRoot
    // null, and a restricted procfs can report ENOENT for a hidden task.
    // Synthetic peers and the binding reaper keep their own proofs.
    if (!reaper && isRealChildProcess && procfsCanHideMembers()) {
      return { ok: false };
    }
    if (!pinnedRoot) {
      return { ok: true, wrapped: false, members: [] };
    }
    const rootNow = readProcStat(pinnedRoot.pid);
    if (rootNow.kind === 'unavailable') return { ok: false };
    if (rootNow.kind === 'ok' && rootNow.stat.startTimeTicks !== pinnedRoot.startTimeTicks) {
      knownMembers.clear();
      return { ok: true, wrapped: true, members: [] };
    }

    let entries: string[];
    try {
      entries = readdirSync('/proc');
    } catch {
      return { ok: false };
    }

    // An unreadable stat is not evidence of absence: the task may be a live
    // descendant that cannot be classified. Any enumerated pid left
    // unclassified — pinned root, verified member, or first observation —
    // makes the scan incomplete, and the failed census precedes any
    // knownMembers pruning so the next scan keeps its identity knowledge.
    const statsByPid = new Map<number, ProcStatRecord>();
    let scanIncomplete = false;
    for (const entry of entries) {
      if (!/^\d+$/u.test(entry)) continue;
      const numericPid = Number(entry);
      if (!Number.isSafeInteger(numericPid) || numericPid <= 0) continue;
      const read = readProcStat(numericPid);
      if (read.kind === 'ok') {
        statsByPid.set(numericPid, read.stat);
      } else if (read.kind === 'unavailable') {
        scanIncomplete = true;
      }
    }
    if (scanIncomplete) return { ok: false };

    // Verify every seed's `(pid, startTimeTicks)` BEFORE walking its children (BENCH-139 r3 / W2).
    const verifiedSeeds = new Map<number, ProcStatRecord>();
    for (const [seedPid, seedTicks] of [...knownMembers.entries()]) {
      const current = statsByPid.get(seedPid);
      if (!current || current.startTimeTicks !== seedTicks) {
        knownMembers.delete(seedPid);
        continue;
      }
      verifiedSeeds.set(seedPid, current);
    }

    for (const candidate of statsByPid.values()) {
      if (
        pinnedRoot.isSessionLeader &&
        (candidate.session === pinnedRoot.pid || candidate.pgrp === pinnedRoot.pid) &&
        candidate.startTicksBig >= pinnedRoot.startTicksBig
      ) {
        verifiedSeeds.set(candidate.pid, candidate);
      }
    }

    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const candidate of statsByPid.values()) {
        if (verifiedSeeds.has(candidate.pid)) continue;
        const parentSeed = verifiedSeeds.get(candidate.ppid);
        if (parentSeed && candidate.startTicksBig >= parentSeed.startTicksBig) {
          verifiedSeeds.set(candidate.pid, candidate);
          expanded = true;
        }
      }
    }

    const liveMembers: ProcStatRecord[] = [];
    for (const member of verifiedSeeds.values()) {
      if (isDeadTaskState(member.state)) {
        knownMembers.delete(member.pid);
        continue;
      }
      knownMembers.set(member.pid, member.startTimeTicks);
      liveMembers.push(member);
    }
    return { ok: true, wrapped: false, members: liveMembers };
  };

  const allPipesDrained = (): boolean => stdoutEnded && stderrEnded && channelEnded && !pipeFailure;

  const updatePostExitState = () => {
    if (intentionalWaitEntered || !rootExited) return;
    if (!isRealChildProcess) {
      currentState = 'absent';
      return;
    }
    const census = snapshotSessionClosure();
    if (census.ok && census.members.length === 0 && allPipesReleased()) {
      currentState = 'absent';
    }
  };

  const attachStreamTracking = () => {
    stdout.once('end', () => {
      stdoutEnded = true;
      checkPipesComplete();
      updatePostExitState();
    });
    stdout.once('close', () => {
      checkPipesComplete();
      updatePostExitState();
    });
    stdout.on('error', () => {
      pipeFailure = true;
      checkPipesComplete();
    });
    stderr.once('end', () => {
      stderrEnded = true;
      checkPipesComplete();
      updatePostExitState();
    });
    stderr.once('close', () => {
      checkPipesComplete();
      updatePostExitState();
    });
    stderr.on('error', () => {
      pipeFailure = true;
      checkPipesComplete();
    });
    if (channel) {
      channel.once('end', () => {
        channelEnded = true;
        checkPipesComplete();
        updatePostExitState();
      });
      channel.once('close', () => {
        checkPipesComplete();
        updatePostExitState();
      });
      channel.on('error', () => {
        pipeFailure = true;
        checkPipesComplete();
      });
    }
    child.once('close', () => {
      checkPipesComplete();
      updatePostExitState();
    });
  };

  let exitNotified = false;
  const notifyExitOnce = () => {
    if (exitNotified) return;
    exitNotified = true;
    spec.onExit?.({ code: exitCode, signal: exitSignal });
  };

  const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (rootExited) return;
    rootExited = true;
    if (reaper) {
      // Never publish the helper's exit as the native host's exit.
      const result = code === 0 ? reaper.custody.result : undefined;
      exitCode = result?.code ?? null;
      exitSignal = result?.signal ?? null;
      if (!result) currentState = 'unknown';
    } else {
      exitCode = code ?? child.exitCode;
      exitSignal = signal ?? child.signalCode;
    }
    resolveExitPromise();
    if (!intentionalWaitEntered) {
      if (!isRealChildProcess) {
        currentState = 'absent';
      } else {
        const census = snapshotSessionClosure();
        currentState =
          census.ok && census.members.length === 0 && allPipesReleased() ? 'absent' : 'unknown';
      }
      resolveUnexpectedExit({ code: exitCode, signal: exitSignal });
    }
    notifyExitOnce();
  };
  if (rootExited) {
    notifyExitOnce();
  } else {
    child.once('exit', onChildExit);
  }

  const syncChildExitFields = () => {
    if (!rootExited && (child.exitCode !== null || child.signalCode !== null)) {
      onChildExit(child.exitCode, child.signalCode);
    }
  };

  const waitRootExitSlice = async (sliceMs: number): Promise<void> => {
    syncChildExitFields();
    if (rootExited || sliceMs <= 0) return;
    await raceWithClock(clock, exitPromise, sliceMs);
    syncChildExitFields();
  };

  child.on('error', () => {
    if (spawned && !rootExited && currentState !== 'absent') {
      currentState = 'unknown';
    }
  });

  const isPendingSpawn =
    isRealChildProcess &&
    !rootExited &&
    ((child as ChildProcess & { readonly pending?: boolean }).pending === true ||
      typeof child.pid !== 'number' ||
      child.pid <= 0);

  if (reaper) {
    await reaper.ready;
    spawned = true;
  } else if (isPendingSpawn) {
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      const onSpawn = () => {
        cleanupListeners();
        spawned = true;
        resolveSpawn();
      };
      const onError = (error: Error) => {
        cleanupListeners();
        rejectSpawn(mapSpawnError(executable, error));
      };
      const onEarlyExit = () => {
        cleanupListeners();
        spawned = true;
        resolveSpawn();
      };
      const cleanupListeners = () => {
        child.off('spawn', onSpawn);
        child.off('error', onError);
        child.off('exit', onEarlyExit);
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
      child.once('exit', onEarlyExit);
    });
  } else {
    spawned = true;
  }

  // Attach stream end/error listeners after spawn settlement so synthetic `newListener` hooks fire right as the caller receives the handle.
  attachStreamTracking();

  // Re-pin `/proc/<pid>/stat` if it was not yet visible before `'spawn'`.
  if (!reaper && !pinnedRoot && typeof child.pid === 'number' && child.pid > 0 && !rootExited) {
    const postSpawn = readProcStat(child.pid);
    if (postSpawn.kind === 'ok') {
      pinnedRoot = {
        pid: child.pid,
        startTimeTicks: postSpawn.stat.startTimeTicks,
        startTicksBig: postSpawn.stat.startTicksBig,
        isSessionLeader:
          postSpawn.stat.pid === postSpawn.stat.pgrp &&
          postSpawn.stat.pid === postSpawn.stat.session,
      };
      knownMembers.set(child.pid, postSpawn.stat.startTimeTicks);
    }
  }

  let activeStop: Promise<ProcessStopResult> | null = null;
  let lastForcedKill = false;
  let lastProvedResult: ProcessStopResult | null = null;

  const deliverCustomChildKill = (sig: NodeJS.Signals): { readonly ok: boolean } => {
    try {
      const delivered = child.kill(sig);
      if (delivered === false && !rootExited) return { ok: false };
      return { ok: true };
    } catch (error) {
      if (isProcessGoneError(error)) return { ok: true };
      return { ok: false };
    }
  };

  const signalVerifiedClosure = (
    sig: 'SIGTERM' | 'SIGKILL',
    members: readonly ProcStatRecord[],
    alreadySignaled: Set<string>
  ): { readonly signalFailed: boolean; readonly sentAny: boolean } => {
    if (reaper) {
      const sent = deliverCustomChildKill(sig === 'SIGTERM' ? 'SIGTERM' : 'SIGUSR2');
      return { signalFailed: !sent.ok, sentAny: sent.ok };
    }
    let sentAny = false;
    if (Object.hasOwn(child, 'kill')) {
      if (!alreadySignaled.has('custom_root') && !rootExited) {
        alreadySignaled.add('custom_root');
        sentAny = true;
        const custom = deliverCustomChildKill(sig);
        if (!custom.ok) return { signalFailed: true, sentAny };
      }
      // If a real OS session has non-root members, still reap verified descendants.
      if (!pinnedRoot) return { signalFailed: false, sentAny };
      for (const member of members) {
        if (member.pid === pinnedRoot.pid) continue;
        const key = `${member.pid}:${member.startTimeTicks}`;
        if (alreadySignaled.has(key)) continue;
        const fresh = readProcStat(member.pid);
        if (fresh.kind === 'ok' && fresh.stat.startTimeTicks === member.startTimeTicks) {
          alreadySignaled.add(key);
          sentAny = true;
          try {
            process.kill(member.pid, sig);
          } catch (error) {
            if (!isProcessGoneError(error)) return { signalFailed: true, sentAny };
          }
        }
      }
      return { signalFailed: false, sentAny };
    }

    if (!pinnedRoot) {
      if (!alreadySignaled.has('custom_root') && !rootExited) {
        alreadySignaled.add('custom_root');
        sentAny = true;
        const custom = deliverCustomChildKill(sig);
        return { signalFailed: !custom.ok, sentAny };
      }
      return { signalFailed: false, sentAny };
    }

    let signalFailed = false;
    // OpenShell seccomp rejects negative-PID process-group kills with EPERM. Signal every
    // verified member individually after re-checking `(pid, startTimeTicks)`.
    for (const member of members) {
      const key = `${member.pid}:${member.startTimeTicks}`;
      if (alreadySignaled.has(key)) continue;
      const fresh = readProcStat(member.pid);
      if (fresh.kind !== 'ok' || fresh.stat.startTimeTicks !== member.startTimeTicks) continue;
      alreadySignaled.add(key);
      sentAny = true;
      try {
        process.kill(member.pid, sig);
      } catch (error) {
        if (!isProcessGoneError(error)) signalFailed = true;
      }
    }
    return { signalFailed, sentAny };
  };

  const drainPipesBounded = async (
    deadline: LifecycleDeadline,
    gracefulExit: boolean,
    forcedKill: boolean
  ): Promise<ProcessStopResult> => {
    if (!isRealChildProcess) {
      await Promise.resolve();
      currentState = 'absent';
      const proved: ProcessStopResult = {
        stopProved: true,
        exitCode,
        exitSignal,
        gracefulExit,
        forcedKill,
        pipesDrained: allPipesDrained(),
        survivorPids: [],
      };
      lastProvedResult = proved;
      return proved;
    }
    if (!allPipesReleased() && deadline.remainingMs() > 0) {
      await raceWithClock(clock, pipesEndedPromise, deadline.remainingMs());
    }
    if (!allPipesReleased()) {
      destroyedUndrainedPipes = true;
      destroyStreamSafely(getStdin());
      destroyStreamSafely(stdout);
      destroyStreamSafely(stderr);
      destroyStreamSafely(channel);
      currentState = 'unknown';
      return {
        stopProved: false,
        reason: 'pipes_undrained',
        exitCode,
        exitSignal,
        gracefulExit: false,
        forcedKill,
        pipesDrained: false,
        survivorPids: [],
      };
    }
    currentState = 'absent';
    const proved: ProcessStopResult = {
      stopProved: true,
      exitCode,
      exitSignal,
      gracefulExit,
      forcedKill,
      pipesDrained: allPipesDrained(),
      survivorPids: [],
    };
    lastProvedResult = proved;
    return proved;
  };

  const runStopOnce = async (
    deadline: LifecycleDeadline,
    options: ProcessStopOptions | undefined
  ): Promise<ProcessStopResult> => {
    if (lastProvedResult) return lastProvedResult;
    intentionalWaitEntered = true;
    child.off('exit', onChildExit);
    const onScopedExit = (code: number | null, signal: NodeJS.Signals | null) =>
      onChildExit(code, signal);
    child.once('exit', onScopedExit);
    try {
      syncChildExitFields();
      if (currentState !== 'absent') currentState = 'stopping';

      let gracefulAttempted = false;
      if (options?.graceful && !rootExited) {
        gracefulAttempted = true;
        const workBudgetMs = deadline.workRemainingMs();
        const gracefulPromise = Promise.resolve()
          .then(async () => {
            await options.graceful!(workBudgetMs);
            syncChildExitFields();
            if (!rootExited) {
              await exitPromise;
            }
          })
          .catch(() => undefined);
        await raceWithClock(clock, gracefulPromise, workBudgetMs);
        syncChildExitFields();
      }

      let census = snapshotSessionClosure();
      if (!census.ok) {
        currentState = 'unknown';
        return {
          stopProved: false,
          reason: 'proc_unavailable',
          exitCode,
          exitSignal,
          gracefulExit: false,
          forcedKill: lastForcedKill,
          pipesDrained: allPipesDrained(),
          survivorPids: [],
        };
      }

      const sessionAlreadyGone = census.wrapped || (rootExited && census.members.length === 0);
      let signalSent = false;
      let forcedKill = false;
      let signalFailed = false;

      if (!sessionAlreadyGone) {
        const termGraceMs =
          options?.termGraceMs ?? Math.floor(LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs / 2);

        if (termGraceMs > 0 && deadline.remainingMs() > 0) {
          const termBudgetMs = Math.min(
            termGraceMs,
            Math.max(1, Math.floor(deadline.remainingMs() / 2))
          );
          const termEndsAt = clock.now() + termBudgetMs;
          const termSignaled = new Set<string>();
          while (clock.now() < termEndsAt && deadline.remainingMs() > 0) {
            census = snapshotSessionClosure();
            if (!census.ok) break;
            if (census.wrapped || (rootExited && census.members.length === 0)) break;
            signalSent = true;
            const sigRes = signalVerifiedClosure(
              'SIGTERM',
              pinnedRoot ? census.members : [],
              termSignaled
            );
            if (sigRes.signalFailed) {
              signalFailed = true;
              break;
            }
            const remainingTermMs = Math.min(termEndsAt - clock.now(), deadline.remainingMs());
            if (remainingTermMs <= 0) break;
            if (!rootExited) {
              await waitRootExitSlice(remainingTermMs);
            } else {
              await sleepOnClock(clock, Math.min(25, remainingTermMs));
            }
          }
        }

        census = snapshotSessionClosure();
        if (
          census.ok &&
          !signalFailed &&
          !(census.wrapped || (rootExited && census.members.length === 0)) &&
          deadline.remainingMs() > 0
        ) {
          signalSent = true;
          forcedKill = true;
          lastForcedKill = true;
          const killSignaled = new Set<string>();
          while (deadline.remainingMs() > 0) {
            census = snapshotSessionClosure();
            if (!census.ok) break;
            if (census.wrapped || (rootExited && census.members.length === 0)) break;
            const sigRes = signalVerifiedClosure(
              'SIGKILL',
              pinnedRoot ? census.members : [],
              killSignaled
            );
            if (sigRes.signalFailed) {
              signalFailed = true;
              break;
            }
            const remainingKillMs = deadline.remainingMs();
            if (remainingKillMs <= 0) break;
            if (!rootExited) {
              await waitRootExitSlice(remainingKillMs);
            } else {
              await sleepOnClock(clock, Math.min(25, remainingKillMs));
            }
          }
        }

        if (!rootExited && !signalFailed && deadline.remainingMs() > 0) {
          await waitRootExitSlice(Math.min(50, deadline.remainingMs()));
        }
        census = snapshotSessionClosure();
      }

      if (!census.ok) {
        currentState = 'unknown';
        return {
          stopProved: false,
          reason: 'proc_unavailable',
          exitCode,
          exitSignal,
          gracefulExit: false,
          forcedKill,
          pipesDrained: allPipesDrained(),
          survivorPids: [],
        };
      }

      if (signalFailed && (!rootExited || census.members.length > 0)) {
        currentState = 'unknown';
        return {
          stopProved: false,
          reason: 'signal_failed',
          exitCode,
          exitSignal,
          gracefulExit: false,
          forcedKill,
          pipesDrained: allPipesDrained(),
          survivorPids: census.members.map((member) => member.pid),
        };
      }

      if (!rootExited && !census.wrapped) {
        currentState = 'unknown';
        return {
          stopProved: false,
          reason: 'root_alive',
          exitCode,
          exitSignal,
          gracefulExit: false,
          forcedKill,
          pipesDrained: allPipesDrained(),
          survivorPids:
            census.members.length > 0
              ? census.members.map((member) => member.pid)
              : typeof child.pid === 'number'
                ? [child.pid]
                : [],
        };
      }

      if (census.members.length > 0) {
        currentState = 'unknown';
        return {
          stopProved: false,
          reason: 'descendants_alive',
          exitCode,
          exitSignal,
          gracefulExit: false,
          forcedKill,
          pipesDrained: allPipesDrained(),
          survivorPids: census.members.map((member) => member.pid),
        };
      }

      const gracefulExit =
        gracefulAttempted && !signalSent && !forcedKill && exitCode === 0 && exitSignal === null;
      return await drainPipesBounded(deadline, gracefulExit, forcedKill);
    } finally {
      child.off('exit', onScopedExit);
      if (!rootExited && (isRealChildProcess || spec.onExit !== undefined)) {
        child.once('exit', onChildExit);
      }
    }
  };

  const stop = async (options?: ProcessStopOptions): Promise<ProcessStopResult> => {
    if (lastProvedResult) return lastProvedResult;
    const deadline =
      options?.deadline ??
      createLifecycleDeadline(
        LIFECYCLE_DEFAULTS.nativeStopMs,
        LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs,
        clock
      );

    if (activeStop) {
      const raced = await raceWithClock(clock, activeStop, deadline.remainingMs());
      if (raced.settled) return raced.value;
      return {
        stopProved: false,
        reason: 'join_timeout',
        exitCode,
        exitSignal,
        gracefulExit: false,
        forcedKill: lastForcedKill,
        pipesDrained: allPipesDrained(),
        survivorPids: [],
      };
    }

    if (deadline.remainingMs() <= 0) {
      const immediate = snapshotSessionClosure();
      if (
        immediate.ok &&
        (immediate.wrapped || (rootExited && immediate.members.length === 0)) &&
        (!isRealChildProcess || allPipesReleased())
      ) {
        currentState = 'absent';
        return {
          stopProved: true,
          exitCode,
          exitSignal,
          gracefulExit: false,
          forcedKill: lastForcedKill,
          pipesDrained: allPipesDrained(),
          survivorPids: [],
        };
      }
      currentState = 'unknown';
      return {
        stopProved: false,
        reason: !immediate.ok
          ? 'proc_unavailable'
          : !rootExited
            ? 'root_alive'
            : immediate.members.length > 0
              ? 'descendants_alive'
              : 'pipes_undrained',
        exitCode,
        exitSignal,
        gracefulExit: false,
        forcedKill: lastForcedKill,
        pipesDrained: allPipesDrained(),
        survivorPids: immediate.ok ? immediate.members.map((member) => member.pid) : [],
      };
    }

    const running = runStopOnce(deadline, options).finally(() => {
      if (activeStop === running) activeStop = null;
    });
    activeStop = running;
    return running;
  };

  const waitForNaturalExit = async (deadline: LifecycleDeadline): Promise<ProcessStopResult> => {
    if (lastProvedResult) return lastProvedResult;
    intentionalWaitEntered = true;
    child.off('exit', onChildExit);
    const onScopedExit = (code: number | null, signal: NodeJS.Signals | null) =>
      onChildExit(code, signal);
    child.once('exit', onScopedExit);
    try {
      syncChildExitFields();
      if (!rootExited && deadline.remainingMs() > 0) {
        await waitRootExitSlice(deadline.remainingMs());
      }
      let census = snapshotSessionClosure();
      while (
        census.ok &&
        !census.wrapped &&
        rootExited &&
        census.members.length > 0 &&
        deadline.remainingMs() > 0
      ) {
        await sleepOnClock(clock, Math.min(25, deadline.remainingMs()));
        census = snapshotSessionClosure();
      }

      if (!census.ok) {
        currentState = 'unknown';
        return {
          stopProved: false,
          reason: 'proc_unavailable',
          exitCode,
          exitSignal,
          gracefulExit: false,
          forcedKill: false,
          pipesDrained: allPipesDrained(),
          survivorPids: [],
        };
      }

      if (!rootExited && !census.wrapped) {
        currentState = 'unknown';
        return {
          stopProved: false,
          reason: 'root_alive',
          exitCode,
          exitSignal,
          gracefulExit: false,
          forcedKill: false,
          pipesDrained: allPipesDrained(),
          survivorPids:
            census.members.length > 0
              ? census.members.map((member) => member.pid)
              : typeof child.pid === 'number'
                ? [child.pid]
                : [],
        };
      }

      if (census.members.length > 0) {
        currentState = 'unknown';
        return {
          stopProved: false,
          reason: 'descendants_alive',
          exitCode,
          exitSignal,
          gracefulExit: false,
          forcedKill: false,
          pipesDrained: allPipesDrained(),
          survivorPids: census.members.map((member) => member.pid),
        };
      }

      return drainPipesBounded(deadline, exitCode === 0 && exitSignal === null, false);
    } finally {
      child.off('exit', onScopedExit);
      if (!rootExited && (isRealChildProcess || spec.onExit !== undefined)) {
        child.once('exit', onChildExit);
      }
    }
  };

  if (spec.signal) {
    const onAbort = () => {
      void stop({
        ...(spec.signalStopDeadline ? { deadline: spec.signalStopDeadline } : {}),
        ...(spec.signalStopTermGraceMs !== undefined
          ? { termGraceMs: spec.signalStopTermGraceMs }
          : {}),
      }).catch(() => undefined);
    };
    if (spec.signal.aborted) onAbort();
    else spec.signal.addEventListener('abort', onAbort, { once: true });
    void exitPromise.finally(() => {
      spec.signal?.removeEventListener('abort', onAbort);
    });
  }

  return {
    pid: reaper?.custody.pid ?? child.pid ?? -1,
    get stdin() {
      return getStdin();
    },
    stdout,
    stderr,
    channel,
    unexpectedExit,
    state: () => currentState,
    waitForNaturalExit,
    stop,
  };
}

/**
 * Surfaces a rejected resident Turn when a process stop could not be proved, so the Harness
 * fences the session and retains cleanup ownership until a later stop proves absence.
 */
export function surfaceUnprovedTurn(
  error: unknown,
  confirmStopped: (deadline?: LifecycleDeadline) => Promise<boolean>,
  unprovedMessage: string
): WorkerResidentTurn {
  const settled = Promise.reject(error);
  settled.catch(() => undefined);
  return {
    interrupt: async (deadline) => {
      const effective =
        deadline ??
        createLifecycleDeadline(
          LIFECYCLE_DEFAULTS.nativeStopMs,
          LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs
        );
      const budgetMs = effective.remainingMs();
      if (budgetMs <= 0) {
        throw new Error(unprovedMessage);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const proved = await Promise.race([
          confirmStopped(effective),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), budgetMs);
          }),
        ]);
        if (proved) return;
      } finally {
        clearTimeout(timer);
      }
      throw new Error(unprovedMessage);
    },
    settled,
  };
}

function hasGitAncestor(startPath: string): boolean {
  let current = resolve(startPath);
  for (;;) {
    try {
      if (existsSync(join(current, '.git'))) return true;
    } catch {
      // Continue climbing ancestors.
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function nearestExistingDirectory(targetPath: string): string {
  let current = resolve(targetPath);
  for (;;) {
    try {
      const info = lstatSync(current);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        return realpathSync(current);
      }
    } catch {
      // Climb until an existing real directory is reached.
    }
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function findNearestVitestAncestor(targetPath: string): string | null {
  let current = dirname(resolve(targetPath));
  for (;;) {
    if (basename(current).startsWith('openkit-vitest-')) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function hasCrossMountSubdirectory(rootPath: string, expectedDev: bigint): Promise<boolean> {
  const entries = await readdir(rootPath, { withFileTypes: true });
  for (const entry of entries) {
    const childPath = join(rootPath, entry.name);
    const info = await lstat(childPath, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    if (info.dev !== expectedDev) return true;
    if (await hasCrossMountSubdirectory(childPath, expectedDev)) return true;
  }
  return false;
}

/**
 * Creates or pins an owned directory with `(dev, ino, uid)` `bigint` identity.
 *
 * Prefix creation (`{ parentDir?, prefix }`) always escapes any `.git` ancestor so child Git
 * discovery cannot inherit an enclosing worktree. `{ exactPath }` pins an existing or dedicated
 * slot (`turnDirectory`) in place without relocating it.
 */
export async function createOwnedDirectory(
  input:
    | { readonly parentDir?: string | undefined; readonly prefix: string }
    | { readonly exactPath: string }
): Promise<OwnedDirectory> {
  if ('exactPath' in input) {
    const target = resolve(input.exactPath);
    const existing = await lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error(`Owned exactPath must be a real directory: ${target}`);
      }
    } else {
      await makePrivateTreeDirectory(target);
    }
    const verified = await lstat(target, { bigint: true });
    if (verified.isSymbolicLink() || !verified.isDirectory()) {
      throw new Error(`Owned exactPath must be a real directory: ${target}`);
    }
    const realParent = await realpath(dirname(target));
    const owned: OwnedDirectory = {
      path: target,
      realParent,
      dev: verified.dev,
      ino: verified.ino,
      uid: verified.uid,
    };
    exactPathDirectories.add(owned);
    return owned;
  }

  const candidateParent = resolve(input.parentDir ?? tmpdir());
  const existingBase = nearestExistingDirectory(candidateParent);
  let chosenParent: string;
  if (hasGitAncestor(candidateParent) || hasGitAncestor(existingBase)) {
    const systemTmp = realpathSync('/tmp');
    const tmpInfo = lstatSync(systemTmp);
    if (!tmpInfo.isDirectory() || tmpInfo.isSymbolicLink() || hasGitAncestor(systemTmp)) {
      throw new Error('Unable to resolve a Git-free temporary parent directory.');
    }
    chosenParent = systemTmp;
  } else {
    if (!existsSync(candidateParent)) {
      await makePrivateTreeDirectory(candidateParent);
    }
    chosenParent = await realpath(candidateParent);
  }

  const createdPath = await createPrivateTree(chosenParent, input.prefix);
  const verified = await lstat(createdPath, { bigint: true });
  if (verified.isSymbolicLink() || !verified.isDirectory()) {
    throw new Error(`Created private tree is not a real directory: ${createdPath}`);
  }
  return {
    path: createdPath,
    realParent: chosenParent,
    dev: verified.dev,
    ino: verified.ino,
    uid: verified.uid,
  };
}

/**
 * Removes an owned directory only when `stopProved === true` and its `(dev, ino, uid)` and
 * same-device subtree still match. When `stopProved === false`, nothing is deleted, and
 * prefix-owned directories inside an `openkit-vitest-*` root are quarantined to its parent.
 */
export async function cleanupOwnedDirectory(
  owned: OwnedDirectory,
  options: { readonly stopProved: boolean }
): Promise<OwnedDirectoryCleanupResult> {
  const current = await lstat(owned.path, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  );
  if (!current) {
    return options.stopProved
      ? { cleaned: true, status: 'already_absent', path: owned.path }
      : { cleaned: false, status: 'retained_unproved', path: owned.path };
  }
  if (
    current.isSymbolicLink() ||
    !current.isDirectory() ||
    current.dev !== owned.dev ||
    current.ino !== owned.ino ||
    current.uid !== owned.uid
  ) {
    return { cleaned: false, status: 'refused_identity_mismatch', path: owned.path };
  }

  if (!options.stopProved) {
    if (exactPathDirectories.has(owned)) {
      return { cleaned: false, status: 'retained_unproved', path: owned.path };
    }
    const vitestAncestor =
      findNearestVitestAncestor(owned.path) ??
      findNearestVitestAncestor(join(owned.realParent, '_'));
    if (!vitestAncestor) {
      return { cleaned: false, status: 'retained_unproved', path: owned.path };
    }
    const quarantineParent = dirname(vitestAncestor);
    if (quarantineParent === vitestAncestor || quarantineParent.startsWith(`${vitestAncestor}/`)) {
      return { cleaned: false, status: 'retained_unproved', path: owned.path };
    }
    const parentStat = await lstat(quarantineParent, { bigint: true }).catch(() => null);
    if (!parentStat || !parentStat.isDirectory() || parentStat.dev !== owned.dev) {
      return { cleaned: false, status: 'retained_unproved', path: owned.path };
    }
    const baseName = `openkit-quarantine-${basename(owned.path)}`;
    let destination = join(quarantineParent, baseName);
    if (existsSync(destination)) {
      destination = join(quarantineParent, `${baseName}-${process.pid}-${Date.now().toString(36)}`);
    }
    try {
      await movePrivateTree(owned.path, destination);
      return { cleaned: false, status: 'quarantined', path: destination };
    } catch {
      return { cleaned: false, status: 'retained_unproved', path: owned.path };
    }
  }

  if (await hasCrossMountSubdirectory(owned.path, owned.dev)) {
    return { cleaned: false, status: 'refused_mount_boundary', path: owned.path };
  }
  const recheck = await lstat(owned.path, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  );
  if (!recheck) {
    return { cleaned: true, status: 'already_absent', path: owned.path };
  }
  if (
    recheck.isSymbolicLink() ||
    !recheck.isDirectory() ||
    recheck.dev !== owned.dev ||
    recheck.ino !== owned.ino ||
    recheck.uid !== owned.uid
  ) {
    return { cleaned: false, status: 'refused_identity_mismatch', path: owned.path };
  }
  await removePrivateTree(owned.path);
  return { cleaned: true, status: 'cleaned', path: owned.path };
}
