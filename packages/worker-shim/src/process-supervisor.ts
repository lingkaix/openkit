/** Single package-internal owner for child-process supervision and owned-directory cleanup (docs/core/fault-tolerance.md, docs/core/sandbox.md, docs/core/runtime-model.md). */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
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

export type ProcessSpawnFailureKind =
  | 'aborted'
  | 'cwd_invalid'
  | 'executable_missing'
  | 'permission_denied'
  | 'resource_exhausted'
  | 'spawn_failed'
  | 'unsupported_platform';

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

export interface SupervisedProcessSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly stdio?: 'pipes' | 'ignore-stdin' | 'ignore-stdin-with-fd3' | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly clock?: WorkerClock | undefined;
  readonly spawnOverride?:
    | ((
        command: string,
        args: readonly string[],
        options: { readonly cwd?: string | undefined; readonly env: NodeJS.ProcessEnv }
      ) => ChildProcess)
    | undefined;
}

export interface ProcessStopOptions {
  readonly deadline?: LifecycleDeadline | undefined;
  readonly graceful?: ((workBudgetMs: number) => Promise<void> | void) | undefined;
  readonly termGraceMs?: number | undefined;
}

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

export interface OwnedDirectory {
  readonly path: string;
  readonly realParent: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly uid: bigint;
}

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

interface ProcStat {
  readonly pid: number;
  readonly state: string;
  readonly ppid: number;
  readonly pgrp: number;
  readonly session: number;
  readonly ticks: string;
  readonly startBig: bigint;
}

interface PinnedRoot {
  readonly pid: number;
  readonly ticks: string;
  readonly startBig: bigint;
  readonly isLeader: boolean;
}

type CensusResult =
  | { readonly ok: true; readonly wrapped: boolean; readonly members: readonly ProcStat[] }
  | { readonly ok: false };

interface PipeTracker {
  readonly getStdin: () => Writable | null;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly channel: Duplex | null;
  readonly pipesEndedPromise: Promise<void>;
  destroyedUndrained: boolean;
  attach(): void;
  allDrained(): boolean;
  allReleased(): boolean;
  destroyAll(): void;
}

interface SupervisorContext {
  readonly child: ChildProcess;
  readonly isRealChild: boolean;
  readonly clock: WorkerClock;
  readonly pipes: PipeTracker;
  readonly knownMembers: Map<number, string>;
  readonly exitPromise: Promise<void>;
  readonly onChildExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  pinnedRoot: PinnedRoot | null;
  rootExited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  intentionalWait: boolean;
  currentState: 'absent' | 'running' | 'stopping' | 'unknown';
  lastForcedKill: boolean;
  lastProved: ProcessStopResult | null;
  syncExit(): void;
}

const exactPathDirectories = new WeakSet<OwnedDirectory>();

function readProcStat(
  pid: number
): { readonly kind: 'ok'; readonly stat: ProcStat } | { readonly kind: 'absent' | 'unavailable' } {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    if (close < 0 || close + 2 >= raw.length) return { kind: 'unavailable' };
    const f = raw
      .slice(close + 2)
      .trim()
      .split(/\s+/u);
    const [state, ppidS, pgrpS, sidS] = f;
    const ticks = f[19];
    const [ppid, pgrp, session] = [Number(ppidS), Number(pgrpS), Number(sidS)];
    if (
      !state ||
      !ticks ||
      !/^\d+$/u.test(ticks) ||
      !Number.isInteger(ppid) ||
      !Number.isInteger(pgrp) ||
      !Number.isInteger(session)
    ) {
      return { kind: 'unavailable' };
    }
    return {
      kind: 'ok',
      stat: { pid, state, ppid, pgrp, session, ticks, startBig: BigInt(ticks) },
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { kind: code === 'ENOENT' || code === 'ESRCH' ? 'absent' : 'unavailable' };
  }
}

function isEsrch(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ESRCH';
}

function mapSpawnError(command: string, error: unknown): ProcessSpawnError {
  if (error instanceof ProcessSpawnError) return error;
  const code =
    typeof (error as NodeJS.ErrnoException | null)?.code === 'string'
      ? (error as NodeJS.ErrnoException).code
      : undefined;
  const msg = error instanceof Error ? error.message : String(error);
  if (code === 'ENOENT')
    return new ProcessSpawnError('executable_missing', `${command}: ${msg}`, code);
  if (code === 'EACCES' || code === 'EPERM')
    return new ProcessSpawnError('permission_denied', `${command}: ${msg}`, code);
  if (code === 'EAGAIN' || code === 'EMFILE' || code === 'ENFILE' || code === 'ENOMEM')
    return new ProcessSpawnError('resource_exhausted', `${command}: ${msg}`, code);
  return new ProcessSpawnError('spawn_failed', `${command}: ${msg}`, code);
}

function sleepOnClock(clock: WorkerClock, ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  if (clock !== SYSTEM_WORKER_CLOCK) return clock.sleep(ms, signal).catch(() => undefined);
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

/** Reap/census step: snapshots the verified session closure (`session === rootPid` + seed-verified `ppid` walk). */
function snapshotSessionClosure(
  pinnedRoot: PinnedRoot | null,
  knownMembers: Map<number, string>
): CensusResult {
  if (!pinnedRoot) return { ok: true, wrapped: false, members: [] };
  const rootNow = readProcStat(pinnedRoot.pid);
  if (rootNow.kind === 'unavailable') return { ok: false };
  if (rootNow.kind === 'ok' && rootNow.stat.ticks !== pinnedRoot.ticks) {
    knownMembers.clear();
    return { ok: true, wrapped: true, members: [] };
  }
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return { ok: false };
  }
  const stats = new Map<number, ProcStat>();
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid > 0 && Number.isSafeInteger(pid)) {
      const read = readProcStat(pid);
      if (read.kind === 'ok') stats.set(pid, read.stat);
    }
  }
  const seeds = new Map<number, ProcStat>();
  for (const [seedPid, seedTicks] of [...knownMembers.entries()]) {
    const cur = stats.get(seedPid);
    if (!cur || cur.ticks !== seedTicks) knownMembers.delete(seedPid);
    else seeds.set(seedPid, cur);
  }
  if (pinnedRoot.isLeader) {
    for (const c of stats.values()) {
      if (
        (c.session === pinnedRoot.pid || c.pgrp === pinnedRoot.pid) &&
        c.startBig >= pinnedRoot.startBig
      ) {
        seeds.set(c.pid, c);
      }
    }
  }
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const c of stats.values()) {
      if (seeds.has(c.pid)) continue;
      const parent = seeds.get(c.ppid);
      if (parent && c.startBig >= parent.startBig) {
        seeds.set(c.pid, c);
        expanded = true;
      }
    }
  }
  const members: ProcStat[] = [];
  for (const m of seeds.values()) {
    if (m.state === 'Z' || m.state === 'X' || m.state === 'x') knownMembers.delete(m.pid);
    else {
      knownMembers.set(m.pid, m.ticks);
      members.push(m);
    }
  }
  return { ok: true, wrapped: false, members };
}

function pinChildRoot(child: ChildProcess, knownMembers: Map<number, string>): PinnedRoot | null {
  if (typeof child.pid !== 'number' || child.pid <= 0) return null;
  const read = readProcStat(child.pid);
  if (read.kind !== 'ok') return null;
  knownMembers.set(child.pid, read.stat.ticks);
  return {
    pid: child.pid,
    ticks: read.stat.ticks,
    startBig: read.stat.startBig,
    isLeader: read.stat.pid === read.stat.pgrp && read.stat.pid === read.stat.session,
  };
}

/** Spawn step: validates launch preconditions, spawns in a new session (`setsid`), and pins `/proc/<pid>/stat`. */
async function spawnProcessSession(spec: SupervisedProcessSpec) {
  if (spec.signal?.aborted) throw new ProcessSpawnError('aborted', 'Process launch aborted.');
  if (!spec.spawnOverride) {
    if (process.platform !== 'linux') {
      throw new ProcessSpawnError(
        'unsupported_platform',
        `Unsupported platform: ${process.platform}`
      );
    }
    if (readProcStat(process.pid).kind !== 'ok') {
      throw new ProcessSpawnError('unsupported_platform', 'Linux /proc/<pid>/stat is unavailable.');
    }
  }
  if (spec.cwd !== undefined) {
    const cwdStats = await stat(spec.cwd).catch((error: NodeJS.ErrnoException) => {
      throw new ProcessSpawnError(
        'cwd_invalid',
        `Invalid cwd (${spec.cwd}): ${error.message}`,
        error.code
      );
    });
    if (!cwdStats.isDirectory()) {
      throw new ProcessSpawnError('cwd_invalid', `cwd is not a directory: ${spec.cwd}`, 'ENOTDIR');
    }
  }
  if (spec.signal?.aborted) throw new ProcessSpawnError('aborted', 'Process launch aborted.');
  const stdioMode = spec.stdio ?? 'pipes';
  const stdio: ('pipe' | 'ignore')[] =
    stdioMode === 'pipes'
      ? ['pipe', 'pipe', 'pipe']
      : stdioMode === 'ignore-stdin'
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', 'pipe', 'pipe', 'pipe'];
  let child: ChildProcess;
  try {
    child = spec.spawnOverride
      ? spec.spawnOverride(spec.command, spec.args, { cwd: spec.cwd, env: spec.env })
      : spawn(spec.command, [...spec.args], {
          ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
          env: spec.env,
          detached: true,
          shell: false,
          stdio,
        });
  } catch (error) {
    throw mapSpawnError(spec.command, error);
  }
  const knownMembers = new Map<number, string>();
  const pinnedRoot = pinChildRoot(child, knownMembers);
  return { child, stdioMode, isRealChild: 'spawnfile' in child, pinnedRoot, knownMembers };
}

/** Continuous drain step: tracks `stdout`, `stderr`, and `fd 3` `channel` EOF/errors without unbounded `'close'` waits. */
function createPipeTracker(
  child: ChildProcess,
  stdioMode: 'pipes' | 'ignore-stdin' | 'ignore-stdin-with-fd3',
  onUpdate: () => void
): PipeTracker {
  const isReadable = (s: unknown): s is Readable =>
    typeof s === 'object' && s !== null && typeof (s as Readable).readableEnded === 'boolean';
  const stdout = (child.stdout as Readable | null | undefined) ?? new PassThrough();
  const stderr = (child.stderr as Readable | null | undefined) ?? new PassThrough();
  const rawFd3 = Array.isArray(child.stdio) ? child.stdio[3] : null;
  const channel =
    stdioMode === 'ignore-stdin-with-fd3' && rawFd3 && typeof rawFd3 !== 'number'
      ? (rawFd3 as Duplex)
      : null;
  const ended: [boolean, boolean, boolean] = [
    isReadable(stdout) ? stdout.readableEnded : !child.stdout,
    isReadable(stderr) ? stderr.readableEnded : !child.stderr,
    channel === null ? true : isReadable(channel) ? channel.readableEnded : false,
  ];
  let pipeFailure = false;
  let resolveEnded!: () => void;
  const pipesEndedPromise = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  const tracker: PipeTracker = {
    getStdin: () => (child.stdin as Writable | null | undefined) ?? null,
    stdout,
    stderr,
    channel,
    pipesEndedPromise,
    destroyedUndrained: false,
    allDrained: () => ended[0] && ended[1] && ended[2] && !pipeFailure,
    allReleased: () =>
      !tracker.destroyedUndrained &&
      (ended[0] || (isReadable(stdout) && stdout.destroyed)) &&
      (ended[1] || (isReadable(stderr) && stderr.destroyed)) &&
      (channel === null || ended[2] || (isReadable(channel) && channel.destroyed)),
    attach() {
      const check = () => {
        if (tracker.allReleased()) resolveEnded();
        onUpdate();
      };
      const streams: Array<readonly [0 | 1 | 2, Readable | Duplex]> = [
        [0, stdout],
        [1, stderr],
        ...(channel ? [[2, channel] as const] : []),
      ];
      for (const [idx, stream] of streams) {
        stream.once('end', () => {
          ended[idx] = true;
          check();
        });
        stream.once('close', check);
        stream.on('error', () => {
          pipeFailure = true;
          check();
        });
      }
      child.once('close', check);
    },
    destroyAll() {
      for (const s of [tracker.getStdin(), stdout, stderr, channel]) {
        if (s && typeof s.destroy === 'function') {
          try {
            s.destroy();
          } catch {
            // Already closed.
          }
        }
      }
    },
  };
  if (tracker.allReleased()) resolveEnded();
  return tracker;
}

/** Graceful stop step: races protocol close callback and root exit against `deadline.workRemainingMs()`. */
async function runGracefulStop(
  ctx: SupervisorContext,
  deadline: LifecycleDeadline,
  graceful: NonNullable<ProcessStopOptions['graceful']>
): Promise<void> {
  const workBudgetMs = deadline.workRemainingMs();
  const attempt = Promise.resolve()
    .then(async () => {
      await graceful(workBudgetMs);
      ctx.syncExit();
      if (!ctx.rootExited) await ctx.exitPromise;
    })
    .catch(() => undefined);
  await raceWithClock(ctx.clock, attempt, workBudgetMs);
  ctx.syncExit();
}

function signalClosureOnce(
  ctx: SupervisorContext,
  sig: 'SIGTERM' | 'SIGKILL',
  members: readonly ProcStat[],
  signaled: Set<string>
): boolean {
  const customKill = Object.hasOwn(ctx.child, 'kill');
  if (customKill || !ctx.pinnedRoot) {
    if (!signaled.has('root') && !ctx.rootExited) {
      signaled.add('root');
      try {
        if (ctx.child.kill(sig) === false && !ctx.rootExited) return false;
      } catch (error) {
        if (!isEsrch(error)) return false;
      }
    }
    if (!ctx.pinnedRoot) return true;
  }
  const root = ctx.pinnedRoot;
  let groupSignaled = false;
  if (!customKill && !ctx.rootExited && root.isLeader && !signaled.has('group')) {
    const fresh = readProcStat(root.pid);
    if (
      fresh.kind === 'ok' &&
      fresh.stat.ticks === root.ticks &&
      fresh.stat.pgrp === root.pid &&
      fresh.stat.session === root.pid
    ) {
      signaled.add('group');
      for (const m of members) if (m.pgrp === root.pid) signaled.add(`${m.pid}:${m.ticks}`);
      try {
        process.kill(-root.pid, sig);
        groupSignaled = true;
      } catch (error) {
        if (!isEsrch(error)) return false;
      }
    }
  }
  for (const m of members) {
    if ((customKill && m.pid === root.pid) || (groupSignaled && m.pgrp === root.pid)) continue;
    const key = `${m.pid}:${m.ticks}`;
    if (signaled.has(key)) continue;
    const fresh = readProcStat(m.pid);
    if (fresh.kind !== 'ok' || fresh.stat.ticks !== m.ticks) continue;
    signaled.add(key);
    try {
      process.kill(m.pid, sig);
    } catch (error) {
      if (!isEsrch(error)) return false;
    }
  }
  return true;
}

/** Escalation step: runs bounded `SIGTERM` (skipped when `termGraceMs === 0`) then `SIGKILL` over verified closure. */
async function runSignalEscalation(
  ctx: SupervisorContext,
  deadline: LifecycleDeadline,
  termGraceMs: number
): Promise<{
  readonly signalSent: boolean;
  readonly forcedKill: boolean;
  readonly signalFailed: boolean;
}> {
  let signalSent = false;
  let forcedKill = false;
  let signalFailed = false;
  const runPhase = async (sig: 'SIGTERM' | 'SIGKILL', endsAt: number) => {
    const signaled = new Set<string>();
    while (ctx.clock.now() < endsAt && deadline.remainingMs() > 0) {
      const census = snapshotSessionClosure(ctx.pinnedRoot, ctx.knownMembers);
      if (!census.ok || census.wrapped || (ctx.rootExited && census.members.length === 0)) return;
      signalSent = true;
      if (sig === 'SIGKILL') {
        forcedKill = true;
        ctx.lastForcedKill = true;
      }
      if (!signalClosureOnce(ctx, sig, ctx.pinnedRoot ? census.members : [], signaled)) {
        signalFailed = true;
        return;
      }
      const sliceMs = Math.min(endsAt - ctx.clock.now(), deadline.remainingMs());
      if (sliceMs <= 0) return;
      if (!ctx.rootExited) {
        await raceWithClock(ctx.clock, ctx.exitPromise, sliceMs);
        ctx.syncExit();
      } else {
        await sleepOnClock(ctx.clock, Math.min(25, sliceMs));
      }
    }
  };
  if (termGraceMs > 0 && deadline.remainingMs() > 0) {
    const termMs = Math.min(termGraceMs, Math.max(1, Math.floor(deadline.remainingMs() / 2)));
    await runPhase('SIGTERM', ctx.clock.now() + termMs);
  }
  if (!signalFailed && deadline.remainingMs() > 0) {
    const afterTerm = snapshotSessionClosure(ctx.pinnedRoot, ctx.knownMembers);
    if (
      afterTerm.ok &&
      !(afterTerm.wrapped || (ctx.rootExited && afterTerm.members.length === 0))
    ) {
      await runPhase('SIGKILL', Number.POSITIVE_INFINITY);
    }
  }
  return { signalSent, forcedKill, signalFailed };
}

function makeStopResult(
  ctx: SupervisorContext,
  stopProved: boolean,
  options: {
    readonly reason?: ProcessStopResult['reason'];
    readonly gracefulExit?: boolean;
    readonly forcedKill?: boolean;
    readonly pipesDrained?: boolean;
    readonly survivorPids?: readonly number[];
  } = {}
): ProcessStopResult {
  return {
    stopProved,
    ...(options.reason ? { reason: options.reason } : {}),
    exitCode: ctx.exitCode,
    exitSignal: ctx.exitSignal,
    gracefulExit: options.gracefulExit ?? false,
    forcedKill: options.forcedKill ?? false,
    pipesDrained: options.pipesDrained ?? ctx.pipes.allDrained(),
    survivorPids: options.survivorPids ?? [],
  };
}

/** Result step: verifies empty post-exit census before bounded pipe-EOF drain and builds `ProcessStopResult`. */
async function finalizeStopResult(
  ctx: SupervisorContext,
  census: CensusResult,
  deadline: LifecycleDeadline,
  gracefulExit: boolean,
  forcedKill: boolean,
  signalFailed: boolean
): Promise<ProcessStopResult> {
  if (!census.ok) {
    ctx.currentState = 'unknown';
    return makeStopResult(ctx, false, { reason: 'proc_unavailable', forcedKill });
  }
  const survivors = census.members.map((m) => m.pid);
  if (signalFailed && (!ctx.rootExited || survivors.length > 0)) {
    ctx.currentState = 'unknown';
    return makeStopResult(ctx, false, {
      reason: 'signal_failed',
      forcedKill,
      survivorPids: survivors,
    });
  }
  if (!ctx.rootExited && !census.wrapped) {
    ctx.currentState = 'unknown';
    const fallback = typeof ctx.child.pid === 'number' ? [ctx.child.pid] : [];
    return makeStopResult(ctx, false, {
      reason: 'root_alive',
      forcedKill,
      survivorPids: survivors.length > 0 ? survivors : fallback,
    });
  }
  if (survivors.length > 0) {
    ctx.currentState = 'unknown';
    return makeStopResult(ctx, false, {
      reason: 'descendants_alive',
      forcedKill,
      survivorPids: survivors,
    });
  }
  if (!ctx.isRealChild) {
    await Promise.resolve();
  } else {
    if (!ctx.pipes.allReleased() && deadline.remainingMs() > 0) {
      await raceWithClock(ctx.clock, ctx.pipes.pipesEndedPromise, deadline.remainingMs());
    }
    if (!ctx.pipes.allReleased()) {
      ctx.pipes.destroyedUndrained = true;
      ctx.pipes.destroyAll();
      ctx.currentState = 'unknown';
      return makeStopResult(ctx, false, {
        reason: 'pipes_undrained',
        forcedKill,
        pipesDrained: false,
      });
    }
  }
  ctx.currentState = 'absent';
  const proved = makeStopResult(ctx, true, { gracefulExit, forcedKill });
  ctx.lastProved = proved;
  return proved;
}

export async function startSupervisedProcess(
  spec: SupervisedProcessSpec
): Promise<SupervisedProcess> {
  const clock = spec.clock ?? SYSTEM_WORKER_CLOCK;
  const spawned = await spawnProcessSession(spec);
  const { child, stdioMode, isRealChild, knownMembers } = spawned;

  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  let resolveUnexpected!: (v: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }) => void;
  const unexpectedExit = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolve) => {
    resolveUnexpected = resolve;
  });

  const pipes = createPipeTracker(child, stdioMode, () => {
    if (ctx.intentionalWait || !ctx.rootExited) return;
    if (!isRealChild) {
      ctx.currentState = 'absent';
      return;
    }
    const census = snapshotSessionClosure(ctx.pinnedRoot, knownMembers);
    if (census.ok && census.members.length === 0 && pipes.allReleased())
      ctx.currentState = 'absent';
  });

  const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (ctx.rootExited) return;
    ctx.rootExited = true;
    ctx.exitCode = code ?? child.exitCode;
    ctx.exitSignal = signal ?? child.signalCode;
    resolveExit();
    if (!ctx.intentionalWait) {
      const census = isRealChild ? snapshotSessionClosure(ctx.pinnedRoot, knownMembers) : null;
      ctx.currentState =
        !census || (census.ok && census.members.length === 0 && pipes.allReleased())
          ? 'absent'
          : 'unknown';
      resolveUnexpected({ code: ctx.exitCode, signal: ctx.exitSignal });
    }
  };

  const ctx: SupervisorContext = {
    child,
    isRealChild,
    clock,
    pipes,
    knownMembers,
    exitPromise,
    onChildExit,
    pinnedRoot: spawned.pinnedRoot,
    rootExited: child.exitCode !== null || child.signalCode !== null,
    exitCode: child.exitCode,
    exitSignal: child.signalCode,
    intentionalWait: false,
    currentState: child.exitCode !== null || child.signalCode !== null ? 'absent' : 'running',
    lastForcedKill: false,
    lastProved: null,
    syncExit() {
      if (!ctx.rootExited && (child.exitCode !== null || child.signalCode !== null)) {
        onChildExit(child.exitCode, child.signalCode);
      }
    },
  };
  if (ctx.rootExited) resolveExit();
  else child.once('exit', onChildExit);

  let spawnSettled = !isRealChild;
  child.on('error', () => {
    if (spawnSettled && !ctx.rootExited && ctx.currentState !== 'absent')
      ctx.currentState = 'unknown';
  });

  const isPendingSpawn =
    isRealChild &&
    !ctx.rootExited &&
    ((child as ChildProcess & { readonly pending?: boolean }).pending === true ||
      typeof child.pid !== 'number' ||
      child.pid <= 0);
  if (isPendingSpawn) {
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      const done = (err?: Error) => {
        child.off('spawn', onSpawn);
        child.off('error', onError);
        child.off('exit', onSpawn);
        if (err) rejectSpawn(mapSpawnError(spec.command, err));
        else {
          spawnSettled = true;
          resolveSpawn();
        }
      };
      const onSpawn = () => done();
      const onError = (err: Error) => done(err);
      child.once('spawn', onSpawn);
      child.once('error', onError);
      child.once('exit', onSpawn);
    });
  } else {
    spawnSettled = true;
  }

  pipes.attach();
  if (!ctx.pinnedRoot && !ctx.rootExited) ctx.pinnedRoot = pinChildRoot(child, knownMembers);

  const withExitListener = async <T>(work: () => Promise<T>): Promise<T> => {
    ctx.intentionalWait = true;
    if (!ctx.rootExited && child.listenerCount('exit') === 0) child.once('exit', onChildExit);
    try {
      ctx.syncExit();
      return await work();
    } finally {
      if (!ctx.rootExited && !isRealChild) child.off('exit', onChildExit);
    }
  };

  let activeStop: Promise<ProcessStopResult> | null = null;
  const stop = async (options?: ProcessStopOptions): Promise<ProcessStopResult> => {
    if (ctx.lastProved) return ctx.lastProved;
    const deadline =
      options?.deadline ??
      createLifecycleDeadline(
        LIFECYCLE_DEFAULTS.nativeStopMs,
        LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs,
        clock
      );
    if (activeStop) {
      const raced = await raceWithClock(clock, activeStop, deadline.remainingMs());
      return raced.settled
        ? raced.value
        : makeStopResult(ctx, false, { reason: 'join_timeout', forcedKill: ctx.lastForcedKill });
    }
    const running = withExitListener(async () => {
      if (ctx.currentState !== 'absent') ctx.currentState = 'stopping';
      const gracefulAttempted = Boolean(options?.graceful && !ctx.rootExited);
      if (gracefulAttempted) await runGracefulStop(ctx, deadline, options!.graceful!);
      const initial = snapshotSessionClosure(ctx.pinnedRoot, knownMembers);
      if (!initial.ok) {
        return finalizeStopResult(ctx, initial, deadline, false, ctx.lastForcedKill, false);
      }
      let signalSent = false;
      let forcedKill = false;
      let signalFailed = false;
      if (!(initial.wrapped || (ctx.rootExited && initial.members.length === 0))) {
        const termGraceMs =
          options?.termGraceMs ?? Math.floor(LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs / 2);
        ({ signalSent, forcedKill, signalFailed } = await runSignalEscalation(
          ctx,
          deadline,
          termGraceMs
        ));
      }
      const finalCensus = snapshotSessionClosure(ctx.pinnedRoot, knownMembers);
      const gracefulExit =
        gracefulAttempted &&
        !signalSent &&
        !forcedKill &&
        ctx.exitCode === 0 &&
        ctx.exitSignal === null;
      return finalizeStopResult(ctx, finalCensus, deadline, gracefulExit, forcedKill, signalFailed);
    }).finally(() => {
      if (activeStop === running) activeStop = null;
    });
    activeStop = running;
    return running;
  };

  const waitForNaturalExit = (deadline: LifecycleDeadline): Promise<ProcessStopResult> =>
    ctx.lastProved
      ? Promise.resolve(ctx.lastProved)
      : withExitListener(async () => {
          if (!ctx.rootExited && deadline.remainingMs() > 0) {
            await raceWithClock(clock, exitPromise, deadline.remainingMs());
            ctx.syncExit();
          }
          let census = snapshotSessionClosure(ctx.pinnedRoot, knownMembers);
          while (
            census.ok &&
            !census.wrapped &&
            ctx.rootExited &&
            census.members.length > 0 &&
            deadline.remainingMs() > 0
          ) {
            await sleepOnClock(clock, Math.min(25, deadline.remainingMs()));
            census = snapshotSessionClosure(ctx.pinnedRoot, knownMembers);
          }
          const cleanExit = ctx.exitCode === 0 && ctx.exitSignal === null;
          return finalizeStopResult(ctx, census, deadline, cleanExit, false, false);
        });

  if (spec.signal) {
    const onAbort = () => void stop();
    spec.signal.addEventListener('abort', onAbort, { once: true });
    void exitPromise.finally(() => spec.signal?.removeEventListener('abort', onAbort));
  }

  return {
    pid: child.pid ?? -1,
    get stdin() {
      return pipes.getStdin();
    },
    stdout: pipes.stdout,
    stderr: pipes.stderr,
    channel: pipes.channel,
    unexpectedExit,
    state: () => ctx.currentState,
    waitForNaturalExit,
    stop,
  };
}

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
      if (effective.remainingMs() > 0) {
        const raced = await raceWithClock(
          SYSTEM_WORKER_CLOCK,
          confirmStopped(effective),
          effective.remainingMs()
        );
        if (raced.settled && raced.value) return;
      }
      throw new Error(unprovedMessage);
    },
    settled,
  };
}

function hasGitAncestor(startPath: string): boolean {
  for (let cur = resolve(startPath); ; ) {
    if (existsSync(join(cur, '.git'))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function findNearestVitestAncestor(targetPath: string): string | null {
  for (let cur = dirname(resolve(targetPath)); ; ) {
    if (basename(cur).startsWith('openkit-vitest-')) return cur;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

async function hasCrossMountSubdir(rootPath: string, expectedDev: bigint): Promise<boolean> {
  for (const entry of await readdir(rootPath, { withFileTypes: true })) {
    const childPath = join(rootPath, entry.name);
    const info = await lstat(childPath, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    if (info.dev !== expectedDev || (await hasCrossMountSubdir(childPath, expectedDev)))
      return true;
  }
  return false;
}

export async function createOwnedDirectory(
  input:
    | { readonly parentDir?: string | undefined; readonly prefix: string }
    | { readonly exactPath: string }
): Promise<OwnedDirectory> {
  if ('exactPath' in input) {
    const target = resolve(input.exactPath);
    const existing = await lstat(target, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (!existing) await makePrivateTreeDirectory(target);
    const info = existing ?? (await lstat(target, { bigint: true }));
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Owned exactPath must be a real directory: ${target}`);
    }
    const owned: OwnedDirectory = {
      path: target,
      realParent: await realpath(dirname(target)),
      dev: info.dev,
      ino: info.ino,
      uid: info.uid,
    };
    exactPathDirectories.add(owned);
    return owned;
  }
  const candidate = resolve(input.parentDir ?? tmpdir());
  let chosenParent: string;
  if (hasGitAncestor(candidate)) {
    chosenParent = realpathSync('/tmp');
  } else {
    if (!existsSync(candidate)) await makePrivateTreeDirectory(candidate);
    const realCandidate = await realpath(candidate);
    chosenParent = hasGitAncestor(realCandidate) ? realpathSync('/tmp') : realCandidate;
  }
  if (hasGitAncestor(chosenParent)) {
    throw new Error('Unable to resolve a Git-free temporary parent directory.');
  }
  const createdPath = await createPrivateTree(chosenParent, input.prefix);
  const info = await lstat(createdPath, { bigint: true });
  return {
    path: createdPath,
    realParent: chosenParent,
    dev: info.dev,
    ino: info.ino,
    uid: info.uid,
  };
}

export async function cleanupOwnedDirectory(
  owned: OwnedDirectory,
  options: { readonly stopProved: boolean }
): Promise<OwnedDirectoryCleanupResult> {
  const current = await lstat(owned.path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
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
    if (!vitestAncestor) return { cleaned: false, status: 'retained_unproved', path: owned.path };
    const quarantineParent = dirname(vitestAncestor);
    const parentStat = await lstat(quarantineParent, { bigint: true }).catch(() => null);
    if (!parentStat || !parentStat.isDirectory() || parentStat.dev !== owned.dev) {
      return { cleaned: false, status: 'retained_unproved', path: owned.path };
    }
    const base = `openkit-quarantine-${basename(owned.path)}`;
    const dest = existsSync(join(quarantineParent, base))
      ? join(quarantineParent, `${base}-${process.pid}-${Date.now().toString(36)}`)
      : join(quarantineParent, base);
    try {
      await movePrivateTree(owned.path, dest);
      return { cleaned: false, status: 'quarantined', path: dest };
    } catch {
      return { cleaned: false, status: 'retained_unproved', path: owned.path };
    }
  }
  if (await hasCrossMountSubdir(owned.path, owned.dev)) {
    return { cleaned: false, status: 'refused_mount_boundary', path: owned.path };
  }
  await removePrivateTree(owned.path);
  return { cleaned: true, status: 'cleaned', path: owned.path };
}
