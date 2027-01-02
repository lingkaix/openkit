// openkit-test-platform: posix
/**
 * Contract witnesses for packages/worker-shim/src/process-supervisor.ts.
 *
 * Anchors:
 * - docs/core/fault-tolerance.md#release-by-proof
 * - docs/core/sandbox.md#draining
 */

import { type ChildProcess, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import * as fs from 'node:fs';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIFECYCLE_DEFAULTS, LifecycleDeadline, type WorkerClock } from './lifecycle-deadline.js';
import {
  cleanupOwnedDirectory,
  createOwnedDirectory,
  ProcessSpawnError,
  startSupervisedProcess,
  surfaceUnprovedTurn,
} from './process-supervisor.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    readdirSync: vi.fn(actual.readdirSync),
    lstatSync: vi.fn(actual.lstatSync),
  };
});

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..');
const VITEST_GLOBAL_SETUP = join(REPO_ROOT, 'tests', 'support', 'vitest-global-setup.mjs');
const requireFromShim = createRequire(join(PACKAGE_ROOT, 'package.json'));
const VITEST_DIR = dirname(requireFromShim.resolve('vitest/package.json'));

const cleanupPaths: string[] = [];
const trackedSurvivors: Array<{ readonly pid: number; readonly startTimeTicks: string }> = [];

function parseProcStatText(statText: string): {
  readonly state: string;
  readonly ppid: number;
  readonly pgrp: number;
  readonly session: number;
  readonly startTimeTicks: string;
} | null {
  const closeParen = statText.lastIndexOf(')');
  if (closeParen < 0 || closeParen + 2 >= statText.length) return null;
  const fields = statText
    .slice(closeParen + 2)
    .trim()
    .split(/\s+/u);
  if (fields.length < 20) return null;
  return {
    state: fields[0]!,
    ppid: Number(fields[1]),
    pgrp: Number(fields[2]),
    session: Number(fields[3]),
    startTimeTicks: fields[19]!,
  };
}

function readRealProcStat(pid: number) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return parseProcStatText(typeof raw === 'string' ? raw : String(raw));
  } catch {
    return null;
  }
}

function killVerifiedSurvivor(pid: number, startTimeTicks: string): void {
  const current = readRealProcStat(pid);
  if (!current || current.startTimeTicks !== startTimeTicks) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// Strict descendant-absence observation: absence is proved only by
// ENOENT/ESRCH, a validated different start time (the pid was reused), or
// the same identity in a dead task state. A live state, an unreadable stat,
// or a malformed field all fail the witness — lack of proof is not absence.
function expectDescendantAbsent(pid: number, startTimeTicks: string): void {
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return;
    expect.fail(`absence unproved: /proc/${pid}/stat unreadable (${code ?? String(error)})`);
  }
  const parsed = parseProcStatText(raw);
  if (!parsed || !/^\d+$/u.test(parsed.startTimeTicks) || !/^[A-Za-z]$/u.test(parsed.state)) {
    expect.fail(`absence unproved: malformed /proc/${pid}/stat`);
  }
  if (parsed.startTimeTicks !== startTimeTicks) return;
  if (!['Z', 'X', 'x'].includes(parsed.state)) {
    expect.fail(`descendant survives: /proc/${pid}/stat state ${parsed.state}`);
  }
}

class FakeWorkerClock implements WorkerClock {
  #nowMs = 1_000;
  #epochMs = 1_700_000_000_000;
  readonly #sleepers = new Set<{
    readonly wakeAt: number;
    readonly resolve: () => void;
    readonly cleanup: () => void;
  }>();

  now(): number {
    return this.#nowMs;
  }

  epochMs(): number {
    return this.#epochMs;
  }

  pendingSleepers(): number {
    return this.#sleepers.size;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.#sleepers.delete(entry);
        reject(signal?.reason ?? new Error('aborted'));
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const entry = {
        wakeAt: this.#nowMs + ms,
        resolve: () => {
          cleanup();
          resolve();
        },
        cleanup,
      };
      this.#sleepers.add(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async advance(ms: number): Promise<void> {
    this.#nowMs += ms;
    this.#epochMs += ms;
    for (const sleeper of [...this.#sleepers]) {
      if (sleeper.wakeAt <= this.#nowMs) {
        this.#sleepers.delete(sleeper);
        sleeper.resolve();
      }
    }
    await delay(10);
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(fs.readFileSync).mockImplementation(actualFs.readFileSync);
  vi.mocked(fs.readdirSync).mockImplementation(actualFs.readdirSync);
  for (const survivor of trackedSurvivors.splice(0)) {
    killVerifiedSurvivor(survivor.pid, survivor.startTimeTicks);
  }
  for (const path of cleanupPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe('process-supervisor contract witnesses', () => {
  it.each(['stop', 'natural exit'] as const)(
    'binding custody reaps a detached double fork with closed stdio on %s without stopping a sibling',
    async (method) => {
      // The intermediate child starts a new session and exits before readiness.
      // Only the runtime's own stdin keeps the leader alive.
      const runtime = `
import os
r, w = os.pipe()
pid = os.fork()
if not pid:
    os.setsid()
    if os.fork():
        os._exit(0)
    for fd in range(3):
        os.close(fd)
    os.write(w, str(os.getpid()).encode())
    os.close(w)
    import time
    time.sleep(60)
    os._exit(0)
os.close(w)
os.waitpid(pid, 0)
os.write(1, os.read(r, 32))
os.read(0, 1)
`;
      const spec = { bindingHost: true, command: 'python3', env: { PATH: process.env.PATH } };
      const sibling = await startSupervisedProcess({ ...spec, args: ['-c', 'input()'] });
      try {
        const host = await startSupervisedProcess({ ...spec, args: ['-c', runtime] });
        try {
          const [ready] = await once(host.stdout, 'data');
          const pid = Number(ready);
          const daemon = readRealProcStat(pid)!;
          trackedSurvivors.push({ pid, startTimeTicks: daemon.startTimeTicks });
          expect(daemon.session).not.toBe(host.pid);
          expect(daemon.ppid).not.toBe(host.pid);
          const deadline = new LifecycleDeadline(2_000, 1_000);
          if (method === 'natural exit') host.stdin!.end();
          const result =
            method === 'stop'
              ? await host.stop({ deadline, termGraceMs: 0 })
              : await host.waitForNaturalExit(deadline);
          expect(result.stopProved).toBe(true);
          expect(result.exitSignal).toBe(method === 'stop' ? 'SIGKILL' : null);
          expect(result.exitCode).toBe(method === 'stop' ? null : 0);
          expect(processIsGone(pid)).toBe(true);
          expect(host.state()).toBe('absent');
          expect(processIsGone(sibling.pid)).toBe(false);
        } finally {
          await host.stop({ termGraceMs: 0 });
        }
      } finally {
        await sibling.stop({ termGraceMs: 0 });
      }
    }
  );

  it('binding custody stays unknown when the reaper dies without proving absence', async () => {
    const host = await startSupervisedProcess({
      bindingHost: true,
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      env: { PATH: process.env.PATH },
    });
    const root = readRealProcStat(host.pid)!;
    trackedSurvivors.push({ pid: host.pid, startTimeTicks: root.startTimeTicks });
    // Kill only the private parent of this fixture, never the Vitest process.
    expect(root.ppid).not.toBe(process.pid);
    const owner = readRealProcStat(root.ppid)!;
    expect(owner.ppid).toBe(process.pid);
    killVerifiedSurvivor(root.ppid, owner.startTimeTicks);
    await host.unexpectedExit;
    killVerifiedSurvivor(host.pid, root.startTimeTicks);
    const result = await host.stop({ deadline: new LifecycleDeadline(1_000, 500) });
    expect(result.stopProved).toBe(false);
    expect(host.state()).toBe('unknown');
  });

  it.each(['closed-stdio', 'inherited-stdout'] as const)(
    'W1 reaps reparented double-fork + setpgid grandchildren (%s) before pipe drain',
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), 'proc-sup-w1-'));
      cleanupPaths.push(dir);
      const pidFile = join(dir, 'grandchild.json');
      const grandchildScript = [
        `const fs = require('node:fs');`,
        `const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');`,
        `const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/);`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, startTimeTicks: fields[19] }));`,
        `setInterval(() => {}, 1000);`,
      ].join(' ');
      const redirect =
        mode === 'closed-stdio' ? '>/dev/null 2>&1 </dev/null' : '2>/dev/null </dev/null';
      const bashCmd = `set -m; exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(grandchildScript)} ${redirect} &`;
      const leaderScript = [
        `const { spawn } = require('node:child_process');`,
        `spawn('bash', ['-c', ${JSON.stringify(bashCmd)}], { stdio: ['ignore', 'inherit', 'ignore'] });`,
        `setInterval(() => {}, 1000);`,
      ].join(' ');

      const proc = await startSupervisedProcess({
        command: process.execPath,
        args: ['-e', leaderScript],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });

      for (let i = 0; i < 80 && !existsSync(pidFile); i++) await delay(25);
      await delay(40);
      expect(existsSync(pidFile)).toBe(true);
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as {
        pid: number;
        startTimeTicks: string;
      };
      trackedSurvivors.push(recorded);

      const beforeStat = readRealProcStat(recorded.pid);
      expect(beforeStat).not.toBeNull();
      expect(beforeStat?.ppid).not.toBe(proc.pid);
      expect(beforeStat?.pgrp).not.toBe(proc.pid);
      expect(beforeStat?.session).toBe(proc.pid);

      const stopped = await proc.stop({
        deadline: new LifecycleDeadline(2_000, 1_000),
        termGraceMs: 150,
      });
      expect(stopped.stopProved).toBe(true);
      expect(stopped.pipesDrained).toBe(true);
      expect(stopped.survivorPids).toEqual([]);
      expect(proc.state()).toBe('absent');
      // The custody fact is no surviving descendant. The reparented
      // grandchild is init's to reap, so a zombie husk in a dead task state
      // still proves death; a live state, an unreadable stat or a malformed
      // field means absence is unproved and the witness must fail.
      expectDescendantAbsent(recorded.pid, recorded.startTimeTicks);
    }
  );

  it('W9 fails closed with proc_unavailable when a descendant stat is unreadable from its first census read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proc-sup-w9-'));
    cleanupPaths.push(dir);
    const pidFile = join(dir, 'grandchild.json');
    const grandchildScript = [
      `const fs = require('node:fs');`,
      `const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');`,
      `const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/);`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, startTimeTicks: fields[19] }));`,
      `setInterval(() => {}, 1000);`,
    ].join(' ');
    const bashCmd = `set -m; exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(grandchildScript)} >/dev/null 2>&1 </dev/null &`;
    const leaderScript = [
      `const { spawn } = require('node:child_process');`,
      `spawn('bash', ['-c', ${JSON.stringify(bashCmd)}], { stdio: ['ignore', 'inherit', 'ignore'] });`,
      `setInterval(() => {}, 1000);`,
    ].join(' ');

    const proc = await startSupervisedProcess({
      command: process.execPath,
      args: ['-e', leaderScript],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });

    try {
      for (let i = 0; i < 80 && !existsSync(pidFile); i++) await delay(25);
      await delay(40);
      expect(existsSync(pidFile)).toBe(true);
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as {
        pid: number;
        startTimeTicks: string;
      };
      trackedSurvivors.push(recorded);

      // The reparented grandchild is a real session member, but every read of
      // its stat fails with EIO from the first census onward, so it can never
      // be verified. If any implementation queried the directory owner instead,
      // it would observe a foreign uid — the fail-closed outcome must not
      // depend on ownership.
      const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
      const statPath = `/proc/${recorded.pid}/stat`;
      const dirPath = `/proc/${recorded.pid}`;
      let denials = 0;
      vi.mocked(fs.readFileSync).mockImplementation(((
        path: fs.PathOrFileDescriptor,
        ...args: never[]
      ) => {
        if (path === statPath) {
          denials += 1;
          throw Object.assign(new Error('injected I/O error for this grandchild only'), {
            code: 'EIO',
          });
        }
        return (actualFs.readFileSync as typeof fs.readFileSync)(path, ...args);
      }) as typeof fs.readFileSync);
      vi.mocked(fs.lstatSync).mockImplementation(((path: fs.PathLike, ...args: never[]) => {
        if (path === dirPath) return { uid: 65534 } as fs.Stats;
        return (actualFs.lstatSync as typeof fs.lstatSync)(path, ...args);
      }) as typeof fs.lstatSync);

      try {
        const result = await proc.stop({
          deadline: new LifecycleDeadline(2_000, 1_000),
          termGraceMs: 150,
        });
        expect(denials).toBeGreaterThan(0);
        expect(result.stopProved).toBe(false);
        expect(result.reason).toBe('proc_unavailable');
        expect(result.survivorPids).toEqual([]);
        expect(proc.state()).toBe('unknown');
      } finally {
        vi.mocked(fs.readFileSync).mockImplementation(actualFs.readFileSync);
        vi.mocked(fs.lstatSync).mockImplementation(actualFs.lstatSync);
        // Independent check: the fail-closed result was justified by a real
        // survivor, not by the seam itself. The cleanup is unconditional —
        // record the observation, clean up, then assert what was seen.
        const survivor = readRealProcStat(recorded.pid);
        killVerifiedSurvivor(recorded.pid, recorded.startTimeTicks);
        expect(survivor?.startTimeTicks).toBe(recorded.startTimeTicks);
        expect(['Z', 'X', 'x']).not.toContain(survivor?.state);
      }
    } finally {
      await proc.stop({ deadline: new LifecycleDeadline(2_000, 1_000), termGraceMs: 0 });
    }
  });

  it('W10 fails closed with proc_unavailable when the procfs view can hide members', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proc-sup-w10-'));
    cleanupPaths.push(dir);
    const pidFile = join(dir, 'grandchild.json');
    const grandchildScript = [
      `const fs = require('node:fs');`,
      `const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');`,
      `const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/);`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, startTimeTicks: fields[19] }));`,
      `setInterval(() => {}, 1000);`,
    ].join(' ');
    const bashCmd = `set -m; exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(grandchildScript)} >/dev/null 2>&1 </dev/null &`;
    const leaderScript = [
      `const { spawn } = require('node:child_process');`,
      `spawn('bash', ['-c', ${JSON.stringify(bashCmd)}], { stdio: ['ignore', 'inherit', 'ignore'] });`,
      `setInterval(() => {}, 1000);`,
    ].join(' ');

    const proc = await startSupervisedProcess({
      command: process.execPath,
      args: ['-e', leaderScript],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });

    try {
      for (let i = 0; i < 80 && !existsSync(pidFile); i++) await delay(25);
      await delay(40);
      expect(existsSync(pidFile)).toBe(true);
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as {
        pid: number;
        startTimeTicks: string;
      };
      trackedSurvivors.push(recorded);

      // The seam presents a hidepid=2 proc mount: the grandchild is a real
      // session member with a readable self stat, yet enumeration omits it
      // entirely. No scan of such a view can certify absence, so the census
      // must fail closed before trusting the empty enumeration.
      const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
      let mountinfoReads = 0;
      const hiddenPid = String(recorded.pid);
      vi.mocked(fs.readFileSync).mockImplementation(((
        path: fs.PathOrFileDescriptor,
        ...args: never[]
      ) => {
        if (path === '/proc/self/mountinfo') {
          mountinfoReads += 1;
          return '52 44 0:23 / /proc rw,nosuid,nodev,noexec,relatime shared:11 - proc proc rw,hidepid=2\n';
        }
        return (actualFs.readFileSync as typeof fs.readFileSync)(path, ...args);
      }) as typeof fs.readFileSync);
      vi.mocked(fs.readdirSync).mockImplementation(((path: fs.PathLike, ...args: never[]) => {
        const entries = (actualFs.readdirSync as typeof fs.readdirSync)(path, ...args);
        if (path === '/proc' && Array.isArray(entries) && entries.includes(hiddenPid)) {
          return entries.filter((entry) => entry !== hiddenPid);
        }
        return entries;
      }) as typeof fs.readdirSync);

      try {
        const result = await proc.stop({
          deadline: new LifecycleDeadline(2_000, 1_000),
          termGraceMs: 150,
        });
        // The visibility gate fires before enumeration, so the omission is
        // not exercised on the fixed census — its evidence is the survivor
        // still being alive below. On the unfixed census the same omission
        // lets the empty scan certify absence, so the pairing fails at the
        // result assertions before the gate-consumption count.
        expect(result.stopProved).toBe(false);
        expect(result.reason).toBe('proc_unavailable');
        expect(result.survivorPids).toEqual([]);
        expect(proc.state()).toBe('unknown');
        expect(mountinfoReads).toBeGreaterThan(0);
      } finally {
        vi.mocked(fs.readFileSync).mockImplementation(actualFs.readFileSync);
        vi.mocked(fs.readdirSync).mockImplementation(actualFs.readdirSync);
        // Independent check: a real survivor existed the whole time.
        const survivor = readRealProcStat(recorded.pid);
        killVerifiedSurvivor(recorded.pid, recorded.startTimeTicks);
        expect(survivor?.startTimeTicks).toBe(recorded.startTimeTicks);
        expect(['Z', 'X', 'x']).not.toContain(survivor?.state);
      }
    } finally {
      await proc.stop({ deadline: new LifecycleDeadline(2_000, 1_000), termGraceMs: 0 });
    }
  });

  it('W11 fails closed when the leader is invisible from launch under a hiding procfs view', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proc-sup-w11-'));
    cleanupPaths.push(dir);
    const pidFile = join(dir, 'grandchild.json');
    const grandchildScript = [
      `const fs = require('node:fs');`,
      `const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');`,
      `const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/);`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, startTimeTicks: fields[19] }));`,
      `setInterval(() => {}, 1000);`,
    ].join(' ');
    const bashCmd = `set -m; exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(grandchildScript)} >/dev/null 2>&1 </dev/null &`;
    const leaderScript = [
      `const { spawn } = require('node:child_process');`,
      `spawn('bash', ['-c', ${JSON.stringify(bashCmd)}], { stdio: ['ignore', 'inherit', 'ignore'] });`,
      `setInterval(() => {}, 1000);`,
    ].join(' ');

    // The hiding view is installed before launch: every /proc/<pid>/stat read
    // in this process except the supervisor's own returns ENOENT, as a
    // restricted procfs does for tasks it hides. The leader is therefore
    // invisible from spawn, pinnedRoot stays null, and the empty-success
    // census result must not be reachable while the view can hide members.
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    let mountinfoReads = 0;
    let leaderDenials = 0;
    const selfStatPath = `/proc/${process.pid}/stat`;
    vi.mocked(fs.readFileSync).mockImplementation(((
      path: fs.PathOrFileDescriptor,
      ...args: never[]
    ) => {
      if (path === '/proc/self/mountinfo') {
        mountinfoReads += 1;
        return '52 44 0:23 / /proc rw,nosuid,nodev,noexec,relatime shared:11 - proc proc rw,hidepid=2\n';
      }
      if (typeof path === 'string' && path !== selfStatPath && /^\/proc\/\d+\/stat$/.test(path)) {
        leaderDenials += 1;
        throw Object.assign(new Error('unobservable hidden task'), { code: 'ENOENT' });
      }
      return (actualFs.readFileSync as typeof fs.readFileSync)(path, ...args);
    }) as typeof fs.readFileSync);

    let proc: Awaited<ReturnType<typeof startSupervisedProcess>>;
    try {
      proc = await startSupervisedProcess({
        command: process.execPath,
        args: ['-e', leaderScript],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
    } catch (error) {
      vi.mocked(fs.readFileSync).mockImplementation(actualFs.readFileSync);
      throw error;
    }

    try {
      try {
        for (let i = 0; i < 80 && !existsSync(pidFile); i++) await delay(25);
        await delay(40);
        expect(existsSync(pidFile)).toBe(true);
        const recorded = JSON.parse(
          (actualFs.readFileSync as typeof fs.readFileSync)(pidFile, 'utf8')
        ) as { pid: number; startTimeTicks: string };
        trackedSurvivors.push(recorded);

        const result = await proc.stop({
          deadline: new LifecycleDeadline(2_000, 1_000),
          termGraceMs: 150,
        });
        // Pairing note: on the unfixed census the leader is invisible from
        // spawn, pinnedRoot stays null, and the empty-success return certifies
        // absence before the visibility check runs — the stop result asserts
        // first so the pairing fails at the meaningful assertion.
        expect(result.stopProved).toBe(false);
        expect(result.reason).toBe('proc_unavailable');
        expect(result.survivorPids).toEqual([]);
        expect(proc.state()).toBe('unknown');
        expect(leaderDenials).toBeGreaterThan(0);
        expect(mountinfoReads).toBeGreaterThan(0);
      } finally {
        vi.mocked(fs.readFileSync).mockImplementation(actualFs.readFileSync);
      }
      // Independent observation with the real reader after the mock is
      // removed: the grandchild that the hiding view concealed is a live
      // session member, which is why an empty scan of such a view can never
      // certify absence.
      if (existsSync(pidFile)) {
        const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as {
          pid: number;
          startTimeTicks: string;
        };
        const survivor = readRealProcStat(recorded.pid);
        killVerifiedSurvivor(recorded.pid, recorded.startTimeTicks);
        expect(survivor?.startTimeTicks).toBe(recorded.startTimeTicks);
        expect(['Z', 'X', 'x']).not.toContain(survivor?.state);
      }
    } finally {
      await proc.stop({ deadline: new LifecycleDeadline(2_000, 1_000), termGraceMs: 0 });
    }
  });

  it('W2 enforces PID-reuse-safe startTimeTicks before child walks, individual signals, or non-leader group kills', async () => {
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'proc-sup-w2-'));
    cleanupPaths.push(dir);

    const proc = await startSupervisedProcess({
      command: process.execPath,
      args: ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });
    const rootStat = readRealProcStat(proc.pid)!;
    trackedSurvivors.push({ pid: proc.pid, startTimeTicks: rootStat.startTimeTicks });

    // Synthetic PIDs placed in /proc:
    // - recycledSeedPid shares root's ppid and session but has earlier startTimeTicks (rejected by >= parentTicks / >= rootTicks).
    // - knownChildPid is a valid child on census 1 (recorded in knownMembers) and recycled on census 2+ (rejected by startTimeTicks equality at census).
    // - preSignalReusedPid stays valid through census 1 and census 2, then changes identity right before the immediate pre-signal read in signalVerifiedClosure.
    const recycledSeedPid = 999_991;
    const victimChildPid = 999_992;
    const knownChildPid = 999_993;
    const reusedVictimPid = 999_994;
    const unrelatedSessionPid = 999_995;
    const preSignalReusedPid = 999_996;
    const fictitiousPids = new Set([
      recycledSeedPid,
      victimChildPid,
      knownChildPid,
      reusedVictimPid,
      unrelatedSessionPid,
      preSignalReusedPid,
    ]);
    const earlyTicks = String(BigInt(rootStat.startTimeTicks) - 100n);
    const knownInitialTicks = String(BigInt(rootStat.startTimeTicks) + 10n);
    const wrappedTicks = String(BigInt(rootStat.startTimeTicks) + 50_000n);
    let knownReads = 0;
    let preSignalReads = 0;

    vi.mocked(fs.readdirSync).mockImplementation(((targetPath: fs.PathLike, options?: unknown) => {
      if (String(targetPath) === '/proc') {
        const real = actualFs.readdirSync('/proc');
        return [
          ...real,
          String(recycledSeedPid),
          String(victimChildPid),
          String(knownChildPid),
          String(preSignalReusedPid),
          ...(knownReads >= 1 ? [String(reusedVictimPid)] : []),
        ] as never;
      }
      return actualFs.readdirSync(targetPath, options as never);
    }) as typeof fs.readdirSync);

    vi.mocked(fs.readFileSync).mockImplementation(((
      targetPath: fs.PathOrFileDescriptor,
      options?: unknown
    ) => {
      const textPath = String(targetPath);
      if (textPath === `/proc/${recycledSeedPid}/stat`) {
        return `${recycledSeedPid} (recycled) S ${proc.pid} ${proc.pid} ${proc.pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${earlyTicks} 0 0\n` as never;
      }
      if (textPath === `/proc/${victimChildPid}/stat`) {
        return `${victimChildPid} (victim) S ${recycledSeedPid} ${recycledSeedPid} ${recycledSeedPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${wrappedTicks} 0 0\n` as never;
      }
      if (textPath === `/proc/${knownChildPid}/stat`) {
        knownReads += 1;
        if (knownReads === 1) {
          return `${knownChildPid} (child) S ${proc.pid} ${proc.pid} ${proc.pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${knownInitialTicks} 0 0\n` as never;
        }
        return `${knownChildPid} (reused) S 1 ${knownChildPid} ${knownChildPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${wrappedTicks} 0 0\n` as never;
      }
      if (textPath === `/proc/${reusedVictimPid}/stat`) {
        if (knownReads < 2) {
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return `${reusedVictimPid} (reused-child) S ${knownChildPid} ${knownChildPid} ${knownChildPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${wrappedTicks} 0 0\n` as never;
      }
      if (textPath === `/proc/${preSignalReusedPid}/stat`) {
        preSignalReads += 1;
        if (preSignalReads <= 2) {
          return `${preSignalReusedPid} (pre-signal-child) S ${proc.pid} ${proc.pid} ${proc.pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${knownInitialTicks} 0 0\n` as never;
        }
        return `${preSignalReusedPid} (pre-signal-reused) S 1 ${preSignalReusedPid} ${preSignalReusedPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${wrappedTicks} 0 0\n` as never;
      }
      return actualFs.readFileSync(targetPath, options as never);
    }) as typeof fs.readFileSync);

    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((
      target: number,
      signal?: string | number
    ) => {
      if (fictitiousPids.has(Math.abs(target))) {
        return true;
      }
      return realKill(target, signal);
    }) as typeof process.kill);
    try {
      const stopped = await proc.stop({
        deadline: new LifecycleDeadline(1_500, 800),
        termGraceMs: 100,
      });
      expect(stopped.stopProved).toBe(true);
      expect(knownReads).toBeGreaterThanOrEqual(2);
      expect(preSignalReads).toBeGreaterThanOrEqual(3);
      const signaledPids = killSpy.mock.calls.map(([target]) => target);
      for (const pid of [
        recycledSeedPid,
        victimChildPid,
        knownChildPid,
        reusedVictimPid,
        preSignalReusedPid,
      ]) {
        expect(signaledPids).not.toContain(pid);
        expect(signaledPids).not.toContain(-pid);
      }

      // Subcase B: wrapped session-leader root startTimeTicks proves the original session ended and sends zero signals even when an unrelated process shares the old session ID.
      killSpy.mockClear();
      const leaderProc = await startSupervisedProcess({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      const leaderStat = readRealProcStat(leaderProc.pid)!;
      trackedSurvivors.push({ pid: leaderProc.pid, startTimeTicks: leaderStat.startTimeTicks });
      vi.mocked(fs.readdirSync).mockImplementation(((
        targetPath: fs.PathLike,
        options?: unknown
      ) => {
        if (String(targetPath) === '/proc') {
          const real = actualFs.readdirSync('/proc');
          return [...real, String(unrelatedSessionPid)] as never;
        }
        return actualFs.readdirSync(targetPath, options as never);
      }) as typeof fs.readdirSync);
      vi.mocked(fs.readFileSync).mockImplementation(((
        targetPath: fs.PathOrFileDescriptor,
        options?: unknown
      ) => {
        const textPath = String(targetPath);
        if (textPath === `/proc/${leaderProc.pid}/stat`) {
          return `${leaderProc.pid} (wrapped) S 1 ${leaderProc.pid} ${leaderProc.pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${String(BigInt(leaderStat.startTimeTicks) + 999n)} 0 0\n` as never;
        }
        if (textPath === `/proc/${unrelatedSessionPid}/stat`) {
          return `${unrelatedSessionPid} (unrelated) S 1 ${leaderProc.pid} ${leaderProc.pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${String(BigInt(leaderStat.startTimeTicks) + 1000n)} 0 0\n` as never;
        }
        return actualFs.readFileSync(targetPath, options as never);
      }) as typeof fs.readFileSync);
      leaderProc.stdout.destroy();
      leaderProc.stderr.destroy();
      const wrappedStopped = await leaderProc.stop({
        deadline: new LifecycleDeadline(300, 150),
        termGraceMs: 50,
      });
      expect(wrappedStopped.stopProved).toBe(true);
      const subcaseBSignals = killSpy.mock.calls.map(([target]) => target);
      expect(subcaseBSignals).not.toContain(-leaderProc.pid);
      expect(subcaseBSignals).not.toContain(leaderProc.pid);
      expect(subcaseBSignals).not.toContain(unrelatedSessionPid);
      expect(subcaseBSignals).not.toContain(-unrelatedSessionPid);
    } finally {
      killSpy.mockRestore();
    }
  });

  it('W3 distinguishes cwd_invalid, executable_missing, permission_denied, and pre-aborted signal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proc-sup-w3-'));
    cleanupPaths.push(dir);
    const nonExec = join(dir, 'not-executable.sh');
    writeFileSync(nonExec, '#!/bin/sh\necho hi\n');
    chmodSync(nonExec, 0o600);

    await expect(
      startSupervisedProcess({
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        cwd: join(dir, 'missing-cwd'),
        env: {},
      })
    ).rejects.toMatchObject({
      kind: 'cwd_invalid',
      neverStarted: true,
    });

    await expect(
      startSupervisedProcess({
        command: join(dir, 'missing-binary'),
        args: [],
        cwd: dir,
        env: {},
      })
    ).rejects.toMatchObject({
      kind: 'executable_missing',
      code: 'ENOENT',
      neverStarted: true,
    });

    await expect(
      startSupervisedProcess({
        command: nonExec,
        args: [],
        cwd: dir,
        env: {},
      })
    ).rejects.toMatchObject({
      kind: 'permission_denied',
      code: 'EACCES',
      neverStarted: true,
    });

    const aborted = new AbortController();
    aborted.abort(new Error('cancelled before launch'));
    const spawnSpy = vi.fn();
    await expect(
      startSupervisedProcess({
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        cwd: dir,
        env: {},
        signal: aborted.signal,
        spawnOverride: spawnSpy,
      })
    ).rejects.toBeInstanceOf(ProcessSpawnError);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('W4(a) races graceful and escalates SIGTERM -> SIGKILL on spec.clock with default createLifecycleDeadline and 0 pending timers', async () => {
    const clock = new FakeWorkerClock();
    const trapper = [
      `process.on('SIGTERM', () => {});`,
      `process.stdout.write('ready\\n');`,
      `setInterval(() => {}, 1000);`,
    ].join(' ');
    const proc = await startSupervisedProcess({
      command: process.execPath,
      args: ['-e', trapper],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      clock,
    });
    const stat = readRealProcStat(proc.pid)!;
    trackedSurvivors.push({ pid: proc.pid, startTimeTicks: stat.startTimeTicks });

    await new Promise<void>((resolveReady) => {
      const onData = (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('ready')) {
          proc.stdout.off('data', onData);
          resolveReady();
        }
      };
      proc.stdout.on('data', onData);
    });

    // Omit `deadline` so default createLifecycleDeadline(..., spec.clock) binds to FakeWorkerClock (REV-PROC-SUP-R2).
    let settled = false;
    const stopping = proc
      .stop({
        graceful: () => new Promise<void>(() => undefined),
        termGraceMs: 200,
      })
      .then((res) => {
        settled = true;
        return res;
      });

    await vi.waitFor(() => expect(clock.pendingSleepers()).toBeGreaterThan(0));
    expect(settled).toBe(false);

    // Advance workRemainingMs (nativeStopMs 10_000 - nativeStopCleanupTailMs 4_000 = 6_000 ms) so graceful times out into SIGTERM.
    await clock.advance(
      LIFECYCLE_DEFAULTS.nativeStopMs - LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs
    );
    expect(settled).toBe(false);
    expect(processIsGone(proc.pid)).toBe(false);

    // Advance termGraceMs (200 ms) on FakeWorkerClock so SIGTERM escalates to SIGKILL.
    await clock.advance(200);
    for (let i = 0; i < 40 && !settled; i++) {
      await clock.advance(25);
    }
    const result = await stopping;
    expect(result.stopProved).toBe(true);
    expect(result.forcedKill).toBe(true);
    expect(result.exitSignal).toBe('SIGKILL');
    expect(clock.pendingSleepers()).toBe(0);
    expect(processIsGone(proc.pid)).toBe(true);
  });

  it('W4(b) sends SIGKILL only with zero SIGTERM when termGraceMs is 0', async () => {
    const proc = await startSupervisedProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("up\\n"); setInterval(() => {}, 1000);'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });
    const stat = readRealProcStat(proc.pid)!;
    trackedSurvivors.push({ pid: proc.pid, startTimeTicks: stat.startTimeTicks });
    await new Promise<void>((resolveReady) => {
      proc.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('up')) resolveReady();
      });
    });

    const killSpy = vi.spyOn(process, 'kill');
    const result = await proc.stop({
      deadline: new LifecycleDeadline(1_500, 1_500),
      termGraceMs: 0,
    });
    expect(result.stopProved).toBe(true);
    expect(result.exitSignal).toBe('SIGKILL');
    const signals = killSpy.mock.calls.map(([, sig]) => sig);
    expect(signals).not.toContain('SIGTERM');
    expect(signals).toContain('SIGKILL');
  });

  it('W5(a) preserves complete 128 KiB stdout tails across rapid child exit', async () => {
    const proc = await startSupervisedProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write(Buffer.alloc(131072, 65)); process.exit(0);'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });
    const chunks: Buffer[] = [];
    proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    const result = await proc.waitForNaturalExit(new LifecycleDeadline(2_000, 500));
    expect(result.stopProved).toBe(true);
    expect(result.pipesDrained).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(Buffer.concat(chunks).length).toBe(131_072);
  });

  it.each(['stop', 'waitForNaturalExit'] as const)(
    'W5(b) reports stopProved: false, reason: pipes_undrained, and survivorPids: [] when a setsid escapee holds stdout (%s)',
    async (method) => {
      const dir = mkdtempSync(join(tmpdir(), 'proc-sup-w5b-'));
      cleanupPaths.push(dir);
      const survivorFile = join(dir, 'survivor.json');
      const holderScript = [
        `const fs = require('node:fs');`,
        `const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');`,
        `const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/);`,
        `fs.writeFileSync(${JSON.stringify(survivorFile)}, JSON.stringify({ pid: process.pid, startTimeTicks: fields[19] }));`,
        `setInterval(() => {}, 1000);`,
      ].join(' ');
      const intermediateScript = [
        `const { spawn } = require('node:child_process');`,
        `const child = spawn(process.execPath, ['-e', ${JSON.stringify(holderScript)}], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] });`,
        `child.unref();`,
        `process.exit(0);`,
      ].join(' ');
      const parentScript = [
        `const { spawnSync } = require('node:child_process');`,
        `const fs = require('node:fs');`,
        `spawnSync(process.execPath, ['-e', ${JSON.stringify(intermediateScript)}], { stdio: ['ignore', 'inherit', 'ignore'] });`,
        `const wait = () => fs.existsSync(${JSON.stringify(survivorFile)}) ? process.exit(0) : setTimeout(wait, 10);`,
        `wait();`,
      ].join(' ');

      const proc = await startSupervisedProcess({
        command: process.execPath,
        args: ['-e', parentScript],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      for (let i = 0; i < 80 && !existsSync(survivorFile); i++) await delay(25);
      expect(existsSync(survivorFile)).toBe(true);
      const survivor = JSON.parse(readFileSync(survivorFile, 'utf8')) as {
        pid: number;
        startTimeTicks: string;
      };
      trackedSurvivors.push(survivor);

      const killSpy = vi.spyOn(process, 'kill');
      const budget = new LifecycleDeadline(250, 120);
      const result =
        method === 'stop'
          ? await proc.stop({ deadline: budget })
          : await proc.waitForNaturalExit(budget);

      if (method === 'waitForNaturalExit') {
        expect(killSpy).not.toHaveBeenCalled();
      }
      expect(result.stopProved).toBe(false);
      expect(result.reason).toBe('pipes_undrained');
      expect(result.pipesDrained).toBe(false);
      expect(result.survivorPids).toEqual([]);
      expect(proc.state()).toBe('unknown');
      expect(proc.stdout.destroyed).toBe(true);
    }
  );

  it('W6 refuses symlink swaps and replaced (dev, ino) directories during cleanupOwnedDirectory', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'proc-sup-w6-'));
    cleanupPaths.push(outer);
    const victim = join(outer, 'victim');
    mkdirSync(victim);
    writeFileSync(join(victim, 'precious.txt'), 'keep');

    // Case (a): symlink replacement
    const ownedA = await createOwnedDirectory({ parentDir: outer, prefix: 'owned-a-' });
    rmSync(ownedA.path, { recursive: true, force: true });
    symlinkSync(victim, ownedA.path, 'dir');
    const resA = await cleanupOwnedDirectory(ownedA, { stopProved: true });
    expect(resA).toEqual({
      cleaned: false,
      status: 'refused_identity_mismatch',
      path: ownedA.path,
    });
    expect(readFileSync(join(victim, 'precious.txt'), 'utf8')).toBe('keep');

    // Case (b): directory replaced with a different inode
    const ownedB = await createOwnedDirectory({ parentDir: outer, prefix: 'owned-b-' });
    const movedOriginal = join(outer, 'held-original-inode');
    fs.renameSync(ownedB.path, movedOriginal);
    mkdirSync(ownedB.path);
    writeFileSync(join(ownedB.path, 'replacement.txt'), 'do-not-delete');
    expect(lstatSync(ownedB.path, { bigint: true }).ino).not.toBe(ownedB.ino);
    const resB = await cleanupOwnedDirectory(ownedB, { stopProved: true });
    expect(resB).toEqual({
      cleaned: false,
      status: 'refused_identity_mismatch',
      path: ownedB.path,
    });
    expect(readFileSync(join(ownedB.path, 'replacement.txt'), 'utf8')).toBe('do-not-delete');
  });

  it('W7 quarantines unproved prefix roots outside openkit-vitest-* across full Vitest teardown and retains exactPath in place', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'proc-sup-w7-outer-'));
    cleanupPaths.push(outer);

    // Subcase A: exactPath is retained in place and never deleted or relocated on stopProved: false.
    const exactDir = join(outer, 'turn-dir');
    const exactOwned = await createOwnedDirectory({ exactPath: exactDir });
    writeFileSync(join(exactDir, 'live.txt'), 'active-turn');
    const exactRes = await cleanupOwnedDirectory(exactOwned, { stopProved: false });
    expect(exactRes).toEqual({
      cleaned: false,
      status: 'retained_unproved',
      path: resolve(exactDir),
    });
    expect(readFileSync(join(exactDir, 'live.txt'), 'utf8')).toBe('active-turn');

    // Subcase B: full child Vitest invocation with tests/support/vitest-global-setup.mjs.
    const vitestTmpParent = join(outer, 'vitest-tmp-parent');
    mkdirSync(vitestTmpParent);
    const fixtureProject = join(outer, 'vitest-project');
    mkdirSync(fixtureProject);
    const observedJson = join(outer, 'observed.json');
    const vitestEntryUrl = pathToFileURL(join(VITEST_DIR, 'dist', 'index.js')).href;
    const supervisorDistCheck = join(PACKAGE_ROOT, 'src', 'process-supervisor.ts');
    const supervisorUrl = pathToFileURL(supervisorDistCheck).href;

    writeFileSync(
      join(fixtureProject, 'quarantine.test.ts'),
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { tmpdir } from 'node:os';`,
        `import { join } from 'node:path';`,
        `import { expect, test } from ${JSON.stringify(vitestEntryUrl)};`,
        `import { cleanupOwnedDirectory, createOwnedDirectory } from ${JSON.stringify(supervisorUrl)};`,
        `test('quarantines outside openkit-vitest-*', async () => {`,
        `  const runTmp = tmpdir();`,
        `  const owned = await createOwnedDirectory({ parentDir: runTmp, prefix: 'unproved-fixture-' });`,
        `  writeFileSync(join(owned.path, 'evidence.txt'), 'must-survive-global-teardown');`,
        `  const res = await cleanupOwnedDirectory(owned, { stopProved: false });`,
        `  expect(res.cleaned).toBe(false);`,
        `  expect(res.status).toBe('quarantined');`,
        `  writeFileSync(${JSON.stringify(observedJson)}, JSON.stringify({`,
        `    runTmp,`,
        `    originalPath: owned.path,`,
        `    quarantinedPath: res.path,`,
        `    dev: String(owned.dev),`,
        `    ino: String(owned.ino),`,
        `  }));`,
        `});`,
      ].join('\n')
    );
    writeFileSync(
      join(fixtureProject, 'vitest.config.mjs'),
      `export default { test: { globalSetup: [${JSON.stringify(VITEST_GLOBAL_SETUP)}], include: ['quarantine.test.ts'], pool: 'forks', maxWorkers: 1, fileParallelism: false } };\n`
    );

    const childRun = spawnSync(process.execPath, [join(VITEST_DIR, 'vitest.mjs'), 'run'], {
      cwd: fixtureProject,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        TMPDIR: vitestTmpParent,
        TMP: vitestTmpParent,
        TEMP: vitestTmpParent,
      },
    });
    expect(childRun.status, childRun.stdout + childRun.stderr).toBe(0);
    const observed = JSON.parse(readFileSync(observedJson, 'utf8')) as {
      runTmp: string;
      originalPath: string;
      quarantinedPath: string;
      dev: string;
      ino: string;
    };
    expect(existsSync(observed.runTmp)).toBe(false);
    expect(existsSync(observed.quarantinedPath)).toBe(true);
    expect(dirname(observed.quarantinedPath)).toBe(realpathSync(vitestTmpParent));
    const survivingStat = lstatSync(observed.quarantinedPath, { bigint: true });
    expect(String(survivingStat.dev)).toBe(observed.dev);
    expect(String(survivingStat.ino)).toBe(observed.ino);
    expect(readFileSync(join(observed.quarantinedPath, 'evidence.txt'), 'utf8')).toBe(
      'must-survive-global-teardown'
    );
  }, 45_000);

  it('W8 escapes Git-worktree TMPDIR ancestors in createOwnedDirectory({ prefix })', async () => {
    const fakeRepo = mkdtempSync(join(tmpdir(), 'proc-sup-w8-git-'));
    cleanupPaths.push(fakeRepo);
    mkdirSync(join(fakeRepo, '.git'));
    const nestedTmp = join(fakeRepo, 'nested-tmp');
    mkdirSync(nestedTmp);

    const owned = await createOwnedDirectory({ parentDir: nestedTmp, prefix: 'escaped-' });
    cleanupPaths.push(owned.path);
    expect(owned.path.startsWith(`${realpathSync(fakeRepo)}/`)).toBe(false);
    expect(owned.realParent.startsWith(`${realpathSync(fakeRepo)}/`)).toBe(false);

    const gitCheck = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: owned.path,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CEILING_DIRECTORIES: owned.realParent,
      },
    });
    expect(gitCheck.status).not.toBe(0);
  });

  it('migrated helper unit tests: surfaceUnprovedTurn, synthetic non-exiting peer, and fail-closed joiner timeout', async () => {
    // 1. surfaceUnprovedTurn rejects settled, bounds stalled confirmStopped by deadline, and resolves once later proved.
    const unproved = surfaceUnprovedTurn(
      new Error('still live'),
      async () => false,
      'Native stop was not proved.'
    );
    await expect(unproved.settled).rejects.toThrow('still live');
    await expect(unproved.interrupt()).rejects.toThrow('Native stop was not proved.');

    const stalled = surfaceUnprovedTurn(
      new Error('still live'),
      () => new Promise<boolean>(() => undefined),
      'Stalled stop remained unproved.'
    );
    await expect(stalled.settled).rejects.toThrow('still live');
    const winner = await Promise.race([
      stalled.interrupt(new LifecycleDeadline(25)).then(
        () => 'resolved',
        () => 'rejected'
      ),
      delay(200).then(() => 'escaped'),
    ]);
    expect(winner).toBe('rejected');

    const laterProved = surfaceUnprovedTurn(
      new Error('stopped later'),
      async () => true,
      'Native stop was not proved.'
    );
    await expect(laterProved.settled).rejects.toThrow('stopped later');
    await expect(laterProved.interrupt()).resolves.toBeUndefined();

    // 2. Synthetic EventEmitter peer via spawnOverride that never emits exit returns stopProved: false and leaks 0 listeners.
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: undefined,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdio: [new PassThrough(), new PassThrough(), new PassThrough()],
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess;

    const synthetic = await startSupervisedProcess({
      command: 'synthetic-peer',
      args: [],
      env: {},
      spawnOverride: () => fakeChild,
    });
    const firstStop = synthetic.stop({
      deadline: new LifecycleDeadline(120, 120),
      termGraceMs: 40,
    });
    // 3. Joining caller with a shorter 15 ms deadline resolves stopProved: false (join_timeout) without starting another signal owner.
    const shortJoin = await synthetic.stop({
      deadline: new LifecycleDeadline(15, 15),
      termGraceMs: 40,
    });
    expect(shortJoin.stopProved).toBe(false);
    expect(shortJoin.reason).toBe('join_timeout');

    const finalStop = await firstStop;
    expect(finalStop.stopProved).toBe(false);
    expect(fakeChild.listenerCount('exit')).toBe(0);
  });

  it('proves soft and hard stops under an OpenShell-style seccomp filter that returns EPERM for negative/zero kill PIDs', () => {
    const outer = mkdtempSync(join(tmpdir(), 'proc-sup-seccomp-'));
    cleanupPaths.push(outer);
    const fixtureProject = join(outer, 'vitest-project');
    mkdirSync(fixtureProject);
    const vitestEntryUrl = pathToFileURL(join(VITEST_DIR, 'dist', 'index.js')).href;
    const supervisorUrl = pathToFileURL(join(PACKAGE_ROOT, 'src', 'process-supervisor.ts')).href;
    const deadlineUrl = pathToFileURL(join(PACKAGE_ROOT, 'src', 'lifecycle-deadline.ts')).href;

    const seccompExecWrapper = `
import ctypes, errno, os, platform, struct, sys

machine = platform.machine()
sys_kill = 62 if machine == 'x86_64' else 129 if machine == 'aarch64' else None
if sys_kill is None:
    raise RuntimeError(f'unsupported architecture for seccomp test: {machine}')

PR_SET_NO_NEW_PRIVS = 38
PR_SET_SECCOMP = 22
SECCOMP_MODE_FILTER = 2
SECCOMP_RET_ALLOW = 0x7fff0000
SECCOMP_RET_ERRNO = 0x00050000
BPF_LD, BPF_W, BPF_ABS = 0x00, 0x00, 0x20
BPF_JMP, BPF_JEQ, BPF_JSET, BPF_K = 0x05, 0x10, 0x40, 0x00
BPF_RET = 0x06

# Mirrors OpenShell 0.1.10 child_seccomp.rs ("Negative PID arguments"):
# return EPERM for kill(pid <= 0, sig), while permitting single-PID positive kill().
insns = [
    (BPF_LD | BPF_W | BPF_ABS, 0, 0, 0),
    (BPF_JMP | BPF_JEQ | BPF_K, 0, 4, sys_kill),
    (BPF_LD | BPF_W | BPF_ABS, 0, 0, 16),
    (BPF_JMP | BPF_JEQ | BPF_K, 1, 0, 0),
    (BPF_JMP | BPF_JSET | BPF_K, 0, 1, 0x80000000),
    (BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO | errno.EPERM),
    (BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW),
]
prog = b''.join(struct.pack('HBBI', code, jt, jf, k) for code, jt, jf, k in insns)
buf = ctypes.create_string_buffer(prog)
class SockFprog(ctypes.Structure):
    _fields_ = [('len', ctypes.c_ushort), ('filter', ctypes.c_void_p)]
fprog = SockFprog(len(insns), ctypes.addressof(buf))

libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), 'PR_SET_NO_NEW_PRIVS failed')
if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.byref(fprog), 0, 0) != 0:
    raise OSError(ctypes.get_errno(), 'PR_SET_SECCOMP failed')

os.execv(sys.argv[1], sys.argv[1:])
`;

    writeFileSync(
      join(fixtureProject, 'seccomp-stop.test.ts'),
      `import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { expect, test } from ${JSON.stringify(vitestEntryUrl)};
import { LifecycleDeadline } from ${JSON.stringify(deadlineUrl)};
import { startSupervisedProcess } from ${JSON.stringify(supervisorUrl)};

function readProcStat(pid: number): { state: string; startTicks: string } | null {
  try {
    const raw = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const close = raw.lastIndexOf(')');
    if (close === -1) throw new Error('malformed /proc/' + pid + '/stat');
    const fields = raw.slice(close + 2).trim().split(/\\s+/u);
    const state = fields[0];
    const startTicks = fields[19];
    if (!state || !/^\\d+$/u.test(startTicks ?? '') || !/^[A-Za-z]$/u.test(state)) {
      throw new Error('malformed /proc/' + pid + '/stat');
    }
    return { state, startTicks: startTicks! };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return null;
    throw error;
  }
}

function readStartTicks(pid: number): string | null {
  try {
    return readProcStat(pid)?.startTicks ?? null;
  } catch {
    return null;
  }
}

// Strict liveness check matching expectDescendantAbsent: an unreaped zombie (state Z/X/x)
// still answers kill(pid, 0) === 0 on Linux until init reaps it, so check /proc/<pid>/stat.
function isAlive(pid: number, expectedStartTicks?: string | null): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
  const stat = readProcStat(pid);
  if (!stat) return false;
  if (expectedStartTicks && stat.startTicks !== expectedStartTicks) return false;
  return !['Z', 'X', 'x'].includes(stat.state);
}

function killVerified(pid: number, startTicks: string | null): void {
  if (!startTicks) return;
  if (readStartTicks(pid) !== startTicks) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

test('seccomp blocks process-group kills while bindingHost soft/hard stop and non-binding stop all prove absence', async () => {
  // Sanity: confirm OpenShell-equivalent seccomp filter returns EPERM for pid <= 0.
  for (const target of [0, -process.pid]) {
    let errCode: string | undefined;
    try {
      process.kill(target, 0);
    } catch (error) {
      errCode = (error as NodeJS.ErrnoException).code;
    }
    expect(errCode).toBe('EPERM');
  }
  expect(isAlive(process.pid)).toBe(true);

  // Witness: an unreaped Linux zombie (state Z) still answers kill(pid, 0) === 0,
  // yet isAlive must report false while its live parent still reports true.
  const zombieHolder = await startSupervisedProcess({
    command: 'python3',
    args: ['-c', \`
import os, time
child = os.fork()
if child == 0:
    os._exit(0)
for _ in range(200):
    try:
        raw = open(f'/proc/{child}/stat').read()
        if raw[raw.rfind(')') + 2:].split()[0] == 'Z':
            break
    except OSError:
        break
    time.sleep(0.01)
os.write(1, str(child).encode())
time.sleep(30)
\`],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
  });
  try {
    const [zBuf] = await once(zombieHolder.stdout, 'data');
    const zombiePid = Number(String(zBuf).trim());
    expect(readProcStat(zombiePid)?.state).toBe('Z');
    expect(isAlive(zombieHolder.pid)).toBe(true);
    expect(isAlive(zombiePid)).toBe(false);
  } finally {
    await zombieHolder.stop({ deadline: new LifecycleDeadline(1_000, 500), termGraceMs: 0 });
  }

  const workerScript = (ignoreTerm: boolean) => \`
import os, signal, time
if \${ignoreTerm ? 'True' : 'False'}:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
else:
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))

r, w = os.pipe()
# Direct child kept under this Worker
direct = os.fork()
if direct == 0:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    os.close(r)
    os.close(w)
    time.sleep(60)
    os._exit(0)
# Detached double-forked grandchild in a new session
mid = os.fork()
if mid == 0:
    os.setsid()
    grand = os.fork()
    if grand != 0:
        os._exit(0)
    for fd in range(3):
        try:
            os.close(fd)
        except OSError:
            pass
    os.write(w, f'{direct},{os.getpid()}'.encode())
    os.close(w)
    time.sleep(60)
    os._exit(0)
os.close(w)
os.waitpid(mid, 0)
line = os.read(r, 64)
os.close(r)
os.write(1, line)
while True:
    time.sleep(1)
\`;

  const sibling = await startSupervisedProcess({
    bindingHost: true,
    command: 'python3',
    args: ['-c', 'import time; time.sleep(60)'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
  });
  const toClean: Array<[number, string | null]> = [[sibling.pid, readStartTicks(sibling.pid)]];
  try {
    // 1. bindingHost soft stop (SIGTERM exits cleanly) + detached grandchild reaped
    const softHost = await startSupervisedProcess({
      bindingHost: true,
      command: 'python3',
      args: ['-c', workerScript(false)],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });
    toClean.push([softHost.pid, readStartTicks(softHost.pid)]);
    try {
      const [readyBuf] = await once(softHost.stdout, 'data');
      const [directPid, grandPid] = String(readyBuf).trim().split(',').map(Number);
      const directTicks = readStartTicks(directPid!);
      const grandTicks = readStartTicks(grandPid!);
      toClean.push([directPid!, directTicks], [grandPid!, grandTicks]);
      const softRes = await softHost.stop({ deadline: new LifecycleDeadline(3_000, 1_000), termGraceMs: 1_000 });
      expect(softRes.stopProved).toBe(true);
      expect(softRes.exitCode).toBe(0);
      expect(softRes.exitSignal).toBeNull();
      expect(isAlive(directPid!, directTicks)).toBe(false);
      expect(isAlive(grandPid!, grandTicks)).toBe(false);
      expect(isAlive(sibling.pid)).toBe(true);
    } finally {
      await softHost.stop({ deadline: new LifecycleDeadline(500, 500), termGraceMs: 0 });
    }

    // 2. bindingHost hard stop (SIGTERM ignored -> SIGUSR2 -> SIGKILL) + direct child + detached grandchild reaped
    const hardHost = await startSupervisedProcess({
      bindingHost: true,
      command: 'python3',
      args: ['-c', workerScript(true)],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });
    toClean.push([hardHost.pid, readStartTicks(hardHost.pid)]);
    try {
      const [readyBuf] = await once(hardHost.stdout, 'data');
      const [directPid, grandPid] = String(readyBuf).trim().split(',').map(Number);
      const directTicks = readStartTicks(directPid!);
      const grandTicks = readStartTicks(grandPid!);
      toClean.push([directPid!, directTicks], [grandPid!, grandTicks]);
      const hardRes = await hardHost.stop({ deadline: new LifecycleDeadline(3_000, 1_000), termGraceMs: 100 });
      expect(hardRes.stopProved).toBe(true);
      expect(hardRes.exitSignal).toBe('SIGKILL');
      expect(isAlive(directPid!, directTicks)).toBe(false);
      expect(isAlive(grandPid!, grandTicks)).toBe(false);
      expect(isAlive(sibling.pid)).toBe(true);
    } finally {
      await hardHost.stop({ deadline: new LifecycleDeadline(500, 500), termGraceMs: 0 });
    }

    // 3. non-binding session closure (signalVerifiedClosure): ignores SIGTERM, has in-pgrp child
    const nonBinding = await startSupervisedProcess({
      command: 'python3',
      args: ['-c', \`
import os, signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
child = os.fork()
if child == 0:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    time.sleep(60)
    os._exit(0)
os.write(1, str(child).encode())
while True:
    time.sleep(1)
\`],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });
    toClean.push([nonBinding.pid, readStartTicks(nonBinding.pid)]);
    try {
      const [readyBuf] = await once(nonBinding.stdout, 'data');
      const childPid = Number(String(readyBuf).trim());
      const childTicks = readStartTicks(childPid);
      toClean.push([childPid, childTicks]);
      const nbRes = await nonBinding.stop({ deadline: new LifecycleDeadline(3_000, 1_000), termGraceMs: 100 });
      expect(nbRes.stopProved).toBe(true);
      expect(nbRes.survivorPids).toEqual([]);
      expect(isAlive(childPid, childTicks)).toBe(false);
      expect(isAlive(sibling.pid)).toBe(true);
    } finally {
      await nonBinding.stop({ deadline: new LifecycleDeadline(500, 500), termGraceMs: 0 });
    }
  } finally {
    await sibling.stop({ deadline: new LifecycleDeadline(500, 500), termGraceMs: 0 });
    for (const [pid, ticks] of toClean) killVerified(pid, ticks);
  }
}, 20_000);
`
    );
    writeFileSync(
      join(fixtureProject, 'vitest.config.mjs'),
      `export default { test: { include: ['seccomp-stop.test.ts'], pool: 'forks', maxWorkers: 1, fileParallelism: false } };\n`
    );

    const childRun = spawnSync(
      'python3',
      ['-c', seccompExecWrapper, process.execPath, join(VITEST_DIR, 'vitest.mjs'), 'run'],
      {
        cwd: fixtureProject,
        encoding: 'utf8',
        timeout: 30_000,
      }
    );
    expect(childRun.status, childRun.stdout + childRun.stderr).toBe(0);
  }, 45_000);
});
