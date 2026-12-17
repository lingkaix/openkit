// openkit-test-platform: posix

import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerResidentOpenInput, WorkerResidentSession } from '../adapter-registry.js';
import { LIFECYCLE_DEFAULTS, type WorkerClock } from '../lifecycle-deadline.js';
import { nativeStartupAdmission } from '../native-startup.js';
import { deepseekResidentAdapter } from './deepseek.js';
import { createPiResidentAdapter, createPiResidentAdapterWithClock } from './pi.js';

const spawned = vi.hoisted(() => ({ children: [] as ChildProcess[] }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn(...args: Parameters<typeof actual.spawn>) {
      const child = actual.spawn(...args);
      spawned.children.push(child);
      return child;
    },
  };
});

/** Remaining allowance after a queue wait, shorter than a fresh native open budget. */
const REMAINING_ALLOWANCE_MS = 1_000;

interface ManualClock extends WorkerClock {
  advance(ms: number): Promise<void>;
  /** Deadline sleeps currently waiting on this clock. Cleanup uses this to fire an armed budget. */
  armedSleeps(): number;
}

/**
 * Same manual WorkerClock as the Pi listener cases: spawn and exit stay on real time,
 * and only the adapter deadline moves when the test advances it.
 */
function createManualWorkerClock(): ManualClock {
  let nowMs = 0;
  let nextOrder = 0;
  const timers = new Set<{ dueAt: number; order: number; fire: () => void }>();
  return {
    now: () => nowMs,
    epochMs: () => 1_700_000_000_000 + nowMs,
    armedSleeps: () => timers.size,
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        if (ms <= 0) {
          resolve();
          return;
        }
        const onAbort = () => {
          timers.delete(entry);
          reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
        };
        const entry = {
          dueAt: nowMs + ms,
          order: nextOrder++,
          fire: () => {
            timers.delete(entry);
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
        };
        timers.add(entry);
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    advance: async (ms) => {
      const target = nowMs + Math.max(0, ms);
      for (;;) {
        let next: { dueAt: number; order: number; fire: () => void } | null = null;
        for (const entry of timers) {
          if (entry.dueAt > target) continue;
          if (
            !next ||
            entry.dueAt < next.dueAt ||
            (entry.dueAt === next.dueAt && entry.order < next.order)
          ) {
            next = entry;
          }
        }
        if (!next) {
          nowMs = target;
          await new Promise<void>((resolve) => setImmediate(resolve));
          return;
        }
        nowMs = next.dueAt;
        next.fire();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    },
  };
}

function credential(): string {
  return randomBytes(32).toString('base64url');
}

function loopback(inferenceCredential: string, capabilityCredential: string) {
  return {
    capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
    capabilityCredential,
    inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
    inferenceCredential,
  };
}

async function workspace(): Promise<{
  root: string;
  control: string;
  state: string;
  home: string;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openkit-open-deadline-')));
  const dirs = {
    root,
    control: join(root, 'control'),
    state: join(root, 'state'),
    home: join(root, 'home'),
  };
  await Promise.all(Object.values(dirs).map((path) => mkdir(path, { recursive: true })));
  return dirs;
}

function piInput(
  dirs: { control: string; state: string; home: string },
  launchId: string
): WorkerResidentOpenInput {
  return {
    launchId,
    controlRoot: dirs.control,
    environment: { HOME: dirs.home, PATH: process.env.PATH ?? '' },
    loopback: loopback(credential(), credential()),
    resumeReference: null,
    stateRoot: dirs.state,
  };
}

function deepseekInput(
  dirs: { control: string; state: string },
  launchId: string
): WorkerResidentOpenInput {
  return {
    launchId,
    controlRoot: dirs.control,
    stateRoot: dirs.state,
    environment: {},
    loopback: loopback('inference-credential-open-deadline', 'capability-credential-open-deadline'),
    resumeReference: null,
  };
}

/** Host that proves an unopened listener, then exits on close. */
function readyHostScript(): string {
  return `import { Socket } from 'node:net';
const channel = new Socket({ fd: 3, readable: true, writable: true });
setInterval(() => {}, 1000);
let pending = '';
channel.on('data', chunk => {
  pending += chunk.toString();
  while (pending.includes('\\n')) {
    const index = pending.indexOf('\\n');
    const request = JSON.parse(pending.slice(0, index));
    pending = pending.slice(index + 1);
    if (request.op === 'inspect') channel.write(JSON.stringify({ id: request.id, ok: false, error: { code: 'invalid_state', message: 'Host is not open.' } }) + '\\n');
    else if (request.op === 'close') {
      channel.write(JSON.stringify({ id: request.id, ok: true, result: { state: 'closed', nativeHandle: { state: 'pending' } } }) + '\\n');
      channel.end(() => process.exit(0));
    } else throw new Error('No native open or Turn is allowed.');
  }
});
`;
}

/** Host that never answers, so only the open deadline can end the call. */
function silentHostScript(): string {
  return `setInterval(() => {}, 1000);\n`;
}

function piHost(script: string): readonly string[] {
  return [process.execPath, '--input-type=module', '--eval', script];
}

/** Fills every shared startup slot and resolves only after those holders are inside the gate. */
async function holdStartupSlots(): Promise<() => Promise<void>> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const limit = LIFECYCLE_DEFAULTS.nativeStartupConcurrency;
  let acquired = 0;
  let mark!: () => void;
  const allAcquired = new Promise<void>((resolve) => {
    mark = resolve;
  });
  const occupied = Array.from({ length: limit }, () =>
    nativeStartupAdmission.run(async () => {
      acquired += 1;
      if (acquired === limit) mark();
      await held;
    })
  );
  await allAcquired;
  return async () => {
    release();
    await Promise.all(occupied);
  };
}

const roots: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const child of spawned.children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe('adapter open remaining outer deadline', () => {
  it('still opens Pi and DeepSeek when the outer allowance covers native open', async () => {
    const piDirs = await workspace();
    const deepseekDirs = await workspace();
    roots.push(piDirs.root, deepseekDirs.root);
    vi.stubEnv('HOME', deepseekDirs.home);
    const pi = await createPiResidentAdapter({
      hostCommand: piHost(readyHostScript()),
    }).openSession(piInput(piDirs, 'launch_pi_ample'));
    expect(await pi.nativeHandle()).toEqual({ state: 'pending' });
    await pi.close();
    const deepseek = await deepseekResidentAdapter.openSession(
      deepseekInput(deepseekDirs, 'launch_deepseek_ample')
    );
    expect(deepseek.childState()).toBe('absent');
    await deepseek.close();
  });

  it('ends an open that starts with less allowance left than nativeOpenMs', async () => {
    const ended = {
      pi: await latePiOpen(),
      deepseek: await lateDeepSeekOpen(),
    };
    // docs/core/fault-tolerance.md:26 and :286: the open is an inner wait. It ends when the
    // operation owner's remaining allowance is gone, and a queue wait must not grant nativeOpenMs again.
    expect(ended).toEqual({ pi: true, deepseek: true });
  });
});

function isDeadlineRefusal(error: unknown): boolean {
  return error instanceof Error && /timed out|did not prepare|deadline/i.test(error.message);
}

/** True when Pi open refuses inside the allowance that was already partly spent in the queue. */
async function latePiOpen(): Promise<boolean> {
  const dirs = await workspace();
  roots.push(dirs.root);
  const clock = createManualWorkerClock();
  const adapter = createPiResidentAdapterWithClock(
    { hostCommand: piHost(silentHostScript()) },
    clock
  );
  let refusal = false;
  const release = await holdStartupSlots();
  const pending = adapter.openSession(piInput(dirs, 'launch_pi_remaining')).then(
    async (session) => {
      await session.close().catch(() => undefined);
      return 'resolved' as const;
    },
    (error: unknown) => {
      refusal = isDeadlineRefusal(error);
      return 'rejected' as const;
    }
  );
  pending.catch(() => undefined);
  try {
    await clock.advance(LIFECYCLE_DEFAULTS.nativeOpenMs - REMAINING_ALLOWANCE_MS);
    await release();
    await clock.advance(REMAINING_ALLOWANCE_MS);
    for (let step = 0; step < 20 && !refusal; step += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const status = await Promise.race([pending, Promise.resolve('pending' as const)]);
    return status === 'rejected' && refusal;
  } finally {
    await release().catch(() => undefined);
    // The deciding check already recorded whether the remaining allowance refused the open.
    // Cleanup only fires a sleep that production armed after admission, then stops the host.
    await settleQueuedPiOpen(clock, pending);
  }
}

/** Ends a still-queued Pi open so its startup slot is released. Not the contract wait. */
async function settleQueuedPiOpen(clock: ManualClock, pending: Promise<unknown>): Promise<void> {
  for (let step = 0; step < 8; step += 1) {
    const status = await Promise.race([pending, Promise.resolve('open' as const)]);
    if (status !== 'open') return;
    if (clock.armedSleeps() > 0) {
      await clock.advance(LIFECYCLE_DEFAULTS.nativeOpenMs);
      continue;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  for (const child of spawned.children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (let step = 0; step < 8; step += 1) {
    const status = await Promise.race([pending, Promise.resolve('open' as const)]);
    if (status !== 'open') return;
    if (clock.armedSleeps() > 0) await clock.advance(LIFECYCLE_DEFAULTS.nativeOpenMs);
    else await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** True when DeepSeek open refuses inside the allowance that was already partly spent in the queue. */
async function lateDeepSeekOpen(): Promise<boolean> {
  const dirs = await workspace();
  roots.push(dirs.root);
  vi.stubEnv('HOME', dirs.home);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let session: WorkerResidentSession | undefined;
  const release = await holdStartupSlots();
  const pending = deepseekResidentAdapter
    .openSession(deepseekInput(dirs, 'launch_deepseek_remaining'))
    .then(
      (opened) => {
        session = opened;
        return 'resolved' as const;
      },
      (error: unknown) => (isDeadlineRefusal(error) ? 'rejected' : 'other')
    );
  try {
    await vi.advanceTimersByTimeAsync(LIFECYCLE_DEFAULTS.nativeOpenMs - REMAINING_ALLOWANCE_MS);
    await release();
    return (await pending) === 'rejected';
  } finally {
    vi.useRealTimers();
    await release();
    if (session) await session.close().catch(() => undefined);
  }
}
