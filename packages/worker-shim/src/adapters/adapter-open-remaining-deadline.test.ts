// openkit-test-platform: posix

import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { OpenCodeClient } from '@opencode/client';
import { allocateEntityId } from '@openkit/protocol';
import { HarnessSessionOpenBodySchema } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerResidentOpenInput, WorkerResidentSession } from '../adapter-registry.js';
import { WorkerHarness, WorkerShim } from '../harness.js';
import type { SandboxIntegrationClient } from '../integration-client.js';
import {
  LIFECYCLE_DEFAULTS,
  SYSTEM_WORKER_CLOCK,
  type WorkerClock,
} from '../lifecycle-deadline.js';
import { nativeStartupAdmission } from '../native-startup.js';
import { openCodexResidentSession } from './codex.js';
import { deepseekResidentAdapter } from './deepseek.js';
import { createOpenCodeAdapter } from './opencode.js';
import { createPiResidentAdapter, createPiResidentAdapterWithClock } from './pi.js';

const spawned = vi.hoisted(() => ({ children: [] as ChildProcess[] }));

// Delay real filesystem effects without collecting the contents of any write.
const io = vi.hoisted(
  () =>
    ({}) as {
      checkedDirectory?: (path: string) => Promise<void>;
      wrote?: (path: string) => void;
      publish?: (rename: () => Promise<void>) => Promise<void>;
    }
);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    async stat(...args: Parameters<typeof actual.stat>) {
      const result = await actual.stat(...args);
      await io.checkedDirectory?.(String(args[0]));
      return result;
    },
    async writeFile(...args: Parameters<typeof actual.writeFile>) {
      await actual.writeFile(...args);
      io.wrote?.(String(args[0]));
    },
    rename(...args: Parameters<typeof actual.rename>) {
      const publish = () => actual.rename(...args);
      return io.publish ? io.publish(publish) : publish();
    },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync(...args: Parameters<typeof actual.writeFileSync>) {
      actual.writeFileSync(...args);
      io.wrote?.(String(args[0]));
    },
  };
});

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
  delete io.checkedDirectory;
  delete io.wrote;
  delete io.publish;
  vi.restoreAllMocks();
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
    // A-FLT-95: the open is an inner wait. It ends when the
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

// A-FLT-95. Each inner wait spends the same open allowance.
describe('session.open from receipt through native startup', () => {
  it('honours a shorter upstream allowance across Harness setup and Pi preparation', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    // Each 8s phase fits 15s even with the cleanup reserve. The two together do not.
    // Both bodies must reach Pi, so a strict decoder refusing the field cannot pass.
    expect({
      short: await publicPiOpen(15_000),
      ample: await publicPiOpen(30_000),
    }).toEqual({
      short: { prepared: true, spawned: false, disposition: 'refused' },
      ample: { prepared: true, spawned: true, disposition: 'succeeded' },
    });
  });

  it('refuses an expired waiter while every slot is held and never starts it on release', async () => {
    const dirs = await workspace();
    roots.push(dirs.root);
    const clock = createManualWorkerClock();
    vi.spyOn(SYSTEM_WORKER_CLOCK, 'now').mockImplementation(clock.now);
    vi.spyOn(SYSTEM_WORKER_CLOCK, 'sleep').mockImplementation(clock.sleep);
    let started = false;
    const adapter = createOpenCodeAdapter({
      resolveBinary() {
        started = true;
        throw new Error('Expired waiter started preparation.');
      },
    });
    const release = await holdStartupSlots();
    const pending = adapter.openSession(piInput(dirs, 'launch_queued')).then(
      async (session) => {
        await session.close();
        return 'opened';
      },
      (error: unknown) => (isDeadlineRefusal(error) ? 'expired' : 'other failure')
    );
    const status = () => Promise.race([pending, Promise.resolve('pending')]);
    let beforeExpiry: string;
    let whileHeld: string;
    try {
      await clock.advance(1);
      beforeExpiry = await status();
      await clock.advance(LIFECYCLE_DEFAULTS.nativeOpenMs);
      whileHeld = await status();
    } finally {
      await release();
      await pending;
    }
    expect({ beforeExpiry, whileHeld, started }).toEqual({
      beforeExpiry: 'pending',
      whileHeld: 'expired',
      started: false,
    });
  });

  it('never publishes a retained Pi home after a timeout refusal', async () => {
    const dirs = await workspace();
    roots.push(dirs.root);
    vi.stubEnv('HOME', dirs.home);
    const clock = createManualWorkerClock();
    const adapter = createPiResidentAdapterWithClock(
      { hostCommand: piHost(readyHostScript()) },
      clock
    );
    const entered = barrier();
    const resume = barrier();
    const finished = barrier();
    io.publish = async (rename) => {
      entered.resolve();
      await resume.promise;
      try {
        await rename();
      } finally {
        finished.resolve();
      }
    };
    const published = () => existsSync(join(dirs.state, 'agent', 'SYSTEM.md'));
    const pending = adapter.openSession(piInput(dirs, 'launch_pi_publishing')).then(
      async (session) => {
        await session.close();
        throw new Error('Pi opened after expiry.');
      },
      (error: unknown) => {
        if (!isDeadlineRefusal(error)) throw error;
        return published();
      }
    );
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('Pi refused before publication started.');
        }),
      ]);
      await clock.advance(LIFECYCLE_DEFAULTS.nativeOpenMs + 1);
    } finally {
      resume.resolve();
    }
    const atRefusal = await pending;
    await finished.promise;
    expect(published(), 'retained home changed after Pi refused').toBe(atRefusal);
  });

  it.each(['Codex', 'OpenCode'] as const)(
    '%s charges both queueing and preparation before authorizing spawn',
    async (name) => {
      const dirs = await workspace();
      roots.push(dirs.root);
      vi.stubEnv('HOME', dirs.home);
      vi.useFakeTimers({ toFake: ['performance'] });
      const input = piInput(dirs, 'launch_preparing');
      let prepared = false;
      let spawned = false;
      const prepRoot = name === 'Codex' ? dirs.state : dirs.control;
      io.wrote = (path) => {
        if (prepared || !path.startsWith(`${prepRoot}/`)) return;
        prepared = true;
        vi.advanceTimersByTime(11_000);
      };
      const stopAtSpawn = (): never => {
        spawned = true;
        throw new Error('Spawn attempted after expiry.');
      };
      const release = await holdStartupSlots();
      const pending =
        name === 'Codex'
          ? openCodexResidentSession(input, { spawnProcess: stopAtSpawn })
          : createOpenCodeAdapter({
              resolveBinary: () => '/unused',
              spawnServer: stopAtSpawn,
            }).openSession(input);
      try {
        // Leave 10s on admission. Preparation alone also fits a fresh allowance.
        vi.advanceTimersByTime(LIFECYCLE_DEFAULTS.nativeOpenMs - 10_000);
      } finally {
        await release();
      }
      const expired = await pending.then(async (session) => {
        await session.close();
        return false;
      }, isDeadlineRefusal);
      expect({ prepared, spawned, expired }).toEqual({
        prepared: true,
        spawned: false,
        expired: true,
      });
    }
  );
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function sessionWorkspace() {
  const dirs = await workspace();
  roots.push(dirs.root);
  vi.stubEnv('HOME', dirs.home);
  const sandboxRoot = join(dirs.root, 'openkit');
  const scope = {
    launchId: allocateEntityId('launch'),
    threadId: allocateEntityId('th'),
    workspaceId: allocateEntityId('ws'),
  };
  const selector = { launchId: scope.launchId, harnessHandleId: `binding-${scope.launchId}` };
  const config = join(sandboxRoot, 'sessions', scope.launchId, 'config');
  await mkdir(config, { recursive: true });
  await writeFile(
    join(config, 'package.json'),
    JSON.stringify({
      scope,
      workspace: { root: sandboxRoot, inputs: [] },
      extensions: { openkit: { sessionWorkspace: { layout: { slots: [] } } } },
    })
  );
  return { dirs, sandboxRoot, scope, selector };
}

async function publicPiOpen(openAllowanceMs: number) {
  const { dirs, sandboxRoot, scope, selector } = await sessionWorkspace();
  let prepared = false;
  let before = spawned.children.length;
  const integration = {
    registerSessionLoopback() {},
    destroySessionLoopback() {},
    async openCredentialAgentSocket() {
      before = spawned.children.length;
      vi.advanceTimersByTime(8_000);
      io.publish = async (rename) => {
        await rename();
        prepared = true;
        vi.advanceTimersByTime(8_000);
      };
      return join(dirs.control, 'agent.sock');
    },
  } as unknown as SandboxIntegrationClient;
  const harness = new WorkerHarness({
    adapters: { pi: createPiResidentAdapter({ hostCommand: piHost(readyHostScript()) }) },
    integration,
    environment: { HOME: dirs.home, PATH: process.env.PATH ?? '' },
    threadRootDirectory: dirs.state,
    rootDirectory: dirs.control,
    sandboxRoot,
  });
  const envelope = { schemaVersion: 2, harnessInstanceId: 'harness-one' } as const;
  const { disposition } = await harness.handle({
    ...envelope,
    operation: 'session.open',
    operationId: 'a'.repeat(64),
    sequence: 0,
    body: {
      ...scope,
      ...selector,
      adapterId: 'pi',
      openAllowanceMs,
      bindingCompatibilityKey: 'c'.repeat(64),
      capabilityLoopbackCredential: credential(),
      inferenceLoopbackCredential: credential(),
      effectiveSetupGeneration: 1,
      resume: null,
    },
  });
  delete io.publish;
  const result = { prepared, spawned: spawned.children.length > before, disposition };
  if (disposition === 'succeeded') {
    await harness.handle({
      ...envelope,
      operation: 'session.close',
      operationId: 'b'.repeat(64),
      sequence: 1,
      body: selector,
    });
  }
  return result;
}

// A-FLT-59, A-FLT-60 and A-FLT-95. The owner must retain uncertainty after
// expiry. In particular a queued open has no native work to finish on stop.
describe('session.open cancellation and native establishment', () => {
  it('stop withdraws a waiting Worker before a startup slot becomes available', async () => {
    const { dirs, scope, sandboxRoot } = await sessionWorkspace();
    const worker = {
      workerId: 'worker-waiting',
      adapterId: 'opencode',
      launchId: scope.launchId,
      workSlotRef: 'slot-one',
      resume: null,
    };
    // Build approved start material for the current wire. This case isolates stop
    // from delivery, whose required allowance is checked at the Core crossing.
    const body = HarnessSessionOpenBodySchema.parse({
      ...scope,
      adapterId: worker.adapterId,
      resume: null,
      harnessHandleId: 'binding-one',
      bindingCompatibilityKey: 'c'.repeat(64),
      effectiveSetupGeneration: 1,
      inferenceLoopbackCredential: credential(),
      capabilityLoopbackCredential: credential(),
      ...('openAllowanceMs' in HarnessSessionOpenBodySchema.shape
        ? { openAllowanceMs: 60_000 }
        : {}),
    });
    const entered = barrier();
    let spawnedAfterStop = false;
    const adapter = createOpenCodeAdapter({
      resolveBinary: () => '/unused',
      spawnServer: () => {
        spawnedAfterStop = true;
        throw new Error('Stopped Worker reached spawn.');
      },
    });
    const shim = new WorkerShim(
      {
        sandboxRoot,
        rootDirectory: dirs.control,
        threadRootDirectory: dirs.state,
        environment: { HOME: dirs.home, PATH: process.env.PATH ?? '' },
        integration: {
          registerSessionLoopback() {},
          destroySessionLoopback() {},
          async openCredentialAgentSocket() {
            return join(dirs.control, 'agent.sock');
          },
        } as unknown as SandboxIntegrationClient,
        adapters: {
          opencode: {
            openSession(input) {
              const waiting = adapter.openSession(input);
              entered.resolve();
              return waiting;
            },
          },
        },
      },
      'incarnation-one',
      () => ({ worker, body })
    );
    const release = await holdStartupSlots();
    const pending = shim.start(worker);
    let whileHeld: string;
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('Worker refused before reaching startup admission.');
        }),
      ]);
      await shim.stop(worker.workerId);
      whileHeld = await Promise.race([pending, delay(500, 'pending', { ref: false })]);
    } finally {
      await release();
      await pending;
    }
    expect({
      withdrawn: whileHeld === 'refused' || whileHeld === 'unknown',
      spawnedAfterStop,
    }).toEqual({
      withdrawn: true,
      spawnedAfterStop: false,
    });
  });

  it.each([
    ['Codex', false],
    ['OpenCode', false],
    ['Codex', true],
    ['OpenCode', true],
  ] as const)(
    '%s checks the open allowance at spawn (expired during working-directory lookup: %s)',
    async (name, expired) => {
      const dirs = await workspace();
      roots.push(dirs.root);
      vi.stubEnv('HOME', dirs.home);
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      let crossed = false;
      let spawned = false;
      const cwd = name === 'Codex' ? dirs.state : join(dirs.state, 'work');
      io.checkedDirectory = async (path) => {
        if (path !== cwd || crossed) return;
        crossed = true;
        if (expired) await vi.advanceTimersByTimeAsync(LIFECYCLE_DEFAULTS.nativeOpenMs + 1);
      };
      const stopAtSpawn = (): never => {
        spawned = true;
        throw new Error('Stop at the native launch boundary.');
      };
      const input = piInput(dirs, 'launch_stat');
      const opening =
        name === 'Codex'
          ? openCodexResidentSession(input, { spawnProcess: stopAtSpawn })
          : createOpenCodeAdapter({
              resolveBinary: () => '/unused',
              spawnServer: stopAtSpawn,
            }).openSession(input);
      await expect(opening).rejects.toBeInstanceOf(Error);
      expect(crossed).toBe(true);
      expect(spawned).toBe(!expired);
    }
  );
});

type FakeChildProcess = Omit<
  ChildProcessWithoutNullStreams,
  'stdin' | 'stdout' | 'stderr' | 'pid' | 'exitCode' | 'signalCode'
> & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

// Script only the native peer. The real adapters and supervisor still own admission,
// command order, remaining time, process exit evidence and cleanup.
function scriptedHost(): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = 1_000_000_001;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    child.exitCode = 0;
    child.stdout.emit('end');
    child.stderr.emit('end');
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    return true;
  };
  return child;
}

// A-FLT-59, A-FLT-60 and A-FLT-95. A new native session can survive the RPC.
// Never accept a late result as an open or silently drop an uncertain create.
it.each(['in time', 'before create', 'during create'] as const)(
  'OpenCode accounts for the session effect when the clock advances %s',
  async (cut) => {
    const dirs = await workspace();
    roots.push(dirs.root);
    vi.stubEnv('HOME', dirs.home);
    vi.useFakeTimers({ toFake: ['performance'] });
    const child = scriptedHost();
    child.stdin.once('finish', () => child.kill());
    let connected = false;
    let created = false;
    const adapter = createOpenCodeAdapter({
      resolveBinary: () => '/unused',
      spawnServer() {
        child.stdout.once('newListener', () =>
          setImmediate(() => {
            child.stdout.emit('data', Buffer.from('listening on http://127.0.0.1:9\n'));
          })
        );
        return child;
      },
      loadClient: async () => ({
        OpenCode: {
          make() {
            connected = true;
            if (cut === 'before create')
              vi.advanceTimersByTime(LIFECYCLE_DEFAULTS.nativeOpenMs + 1);
            return {
              session: {
                async create() {
                  created = true;
                  if (cut === 'during create') {
                    // Return the pending RPC first. Its eventual success is late even if
                    // notification of timer expiry has not run on the event loop yet.
                    await new Promise<void>((resolve) => setImmediate(resolve));
                    vi.advanceTimersByTime(LIFECYCLE_DEFAULTS.nativeOpenMs + 1);
                  }
                  return { id: 'scripted-session' };
                },
              },
            } as unknown as OpenCodeClient;
          },
        },
      }),
    });
    // A rejection promises no live binding. A returned unknown binding instead
    // keeps cleanup with the Harness, which must close it before releasing the slot.
    const outcome = await adapter.openSession(piInput(dirs, 'launch_establish')).then(
      async (session) => {
        const handle = await session.nativeHandle();
        const state = handle.state === 'unknown' ? 'unknown' : 'opened';
        await session.close().catch(() => undefined);
        return state;
      },
      (error: unknown) =>
        error instanceof Error && /session[. ]creat|unknown|unproved/i.test(error.message)
          ? 'unknown'
          : 'refused'
    );
    expect(connected).toBe(true);
    expect(child.exitCode).not.toBeNull();
    if (cut === 'in time') {
      expect({ created, outcome }).toEqual({ created: true, outcome: 'opened' });
    } else if (cut === 'before create') {
      expect(created).toBe(false);
      expect(outcome).not.toBe('opened');
    } else {
      expect(created).toBe(true);
      expect(outcome).toBe('unknown');
    }
  }
);

// A-FLT-95. A silent initialize must leave cleanup
// inside the original open, even when the native request ceiling is longer.
it('Codex spends the cleanup reserve inside the original session.open allowance', async () => {
  const dirs = await workspace();
  roots.push(dirs.root);
  vi.stubEnv('HOME', dirs.home);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const child = scriptedHost();
  // The peer takes one second to finish after a stop request. Starting a fresh
  // cleanup clock at expiry would make an instantaneous peer a false positive.
  const finish = child.kill;
  child.kill = () => {
    setTimeout(() => finish(), 1000);
    return true;
  };
  const initialize = barrier();
  child.stdin.once('data', () => initialize.resolve());
  const total = LIFECYCLE_DEFAULTS.nativeOpenMs;
  const left = LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs + 1_000;
  let prepared = false;
  io.checkedDirectory = async (path) => {
    if (path !== dirs.state || prepared) return;
    prepared = true;
    await vi.advanceTimersByTimeAsync(total - left);
  };
  let finishedAt: number | undefined;
  const opened = openCodexResidentSession(piInput(dirs, 'launch_cleanup'), {
    spawnProcess: () => child,
  }).then(
    async (session) => {
      await session.close().catch(() => undefined);
      throw new Error('Codex admitted a silent peer.');
    },
    () => {
      finishedAt = performance.now();
    }
  );
  await Promise.race([
    initialize.promise,
    opened.then(() => {
      throw new Error('Codex did not enter initialization.');
    }),
  ]);
  expect(prepared).toBe(true);
  await vi.advanceTimersByTimeAsync(left);
  const closedAtDeadline = child.exitCode !== null;
  // Finish the baseline's outstanding exchange before asserting the observation.
  await vi.advanceTimersByTimeAsync(total);
  await opened;
  expect({
    closedAtDeadline,
    withinAllowance: finishedAt !== undefined && finishedAt <= total,
  }).toEqual({ closedAtDeadline: true, withinAllowance: true });
});
