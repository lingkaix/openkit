// openkit-test-platform: posix

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { zstdDecompressSync } from 'node:zlib';
import {
  type AgentRequestResponsesByMethod,
  type ClientConnection,
  type ClientContext,
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk';
import type { ReasoningEffort } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkerAdapterLlmRoute,
  WorkerResidentOpenInput,
  WorkerResidentSession,
  WorkerResidentTurnInput,
} from '../adapter-registry.js';
import { LIFECYCLE_DEFAULTS, LifecycleDeadline } from '../lifecycle-deadline.js';
import { nativeStartupAdmission } from '../native-startup.js';
import type { SupervisedProcess } from '../process-supervisor.js';
import type { RuntimeObservation } from '../runtime-capture.js';
import {
  failDeepSeekAdmission,
  interceptDeepSeekRequest,
  withholdDeepSeekResumeAcknowledgement,
} from '../test-support/deepseek-admission.js';
import {
  type CapturedInference,
  requestTexts,
  type SyntheticInference,
  startSyntheticInference,
} from '../test-support/inference.js';
import { type SyntheticMcp, startSyntheticMcp } from '../test-support/mcp-http.js';
import {
  boundDeepSeekDiagnostic,
  classifyDeepSeekStop,
  DEEPSEEK_DIAGNOSTIC_LIMIT_BYTES,
  DEEPSEEK_SESSION_UPDATE_LIMIT_BYTES,
  deepseekHostEnvironment,
  deepseekLaunchArgs,
  deepseekPermissionOutcome,
  deepseekResidentAdapter,
} from './deepseek.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn((...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      if (child.stdin) vi.spyOn(child.stdin, 'write');
      return child;
    }),
  };
});

/** Observes the concrete process effect owned by this test, not a reflected session field. */
function spawnedNativeChild(): ChildProcessWithoutNullStreams {
  const child = vi.mocked(spawn).mock.results.at(-1)?.value;
  if (!child?.stdin || !child.stdout || !child.stderr)
    throw new Error('DeepSeek test expected a spawned process with piped stdio.');
  return child as ChildProcessWithoutNullStreams;
}

/** Decodes the existing UTF-8 write observations on a concrete native peer. */
function observedNativeFrames(child: ChildProcessWithoutNullStreams): unknown[] {
  const bytes = Buffer.concat(
    vi
      .mocked(child.stdin.write)
      .mock.calls.map(([chunk]) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
  );
  return bytes
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line): unknown => JSON.parse(line));
}

/** Correlates a peer reply with the actual request written to its public stdio port. */
function observedPromptId(child: ChildProcessWithoutNullStreams): string | number {
  let id: string | number | undefined;
  for (const frame of observedNativeFrames(child)) {
    if (
      typeof frame === 'object' &&
      frame !== null &&
      'method' in frame &&
      frame.method === methods.agent.session.prompt &&
      'id' in frame &&
      (typeof frame.id === 'string' || typeof frame.id === 'number')
    )
      id = frame.id;
  }
  if (id === undefined) throw new Error('DeepSeek test expected an observed prompt request.');
  return id;
}

// Defaults are image supply; test runs never import the developer's native home.
let imageHome: string;
beforeEach(() => {
  vi.mocked(spawn).mockClear();
  imageHome = mkdtempSync(join(tmpdir(), 'deepseek-test-image-'));
  vi.stubEnv('HOME', imageHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(imageHome, { force: true, recursive: true });
});

const INFERENCE = 'inference-credential-deepseek-w5';
const CAPABILITY = 'capability-credential-deepseek-w5';
const LIVE = 180_000;
/** Test-only hosted scheduling allowance for #200; the product stop deadline stays unchanged. */
const INTERRUPT_SCHEDULING_MARGIN_MS = 2_000;
/** Two bounded 2 s signals plus exit delivery; measured fault-to-stop completion exceeded 2 s. */
const NATIVE_STOP_MS = 5_000;
const CAUSE_CANARIES = [
  'sk-FAKE_40e1',
  '/private/customer/project/payroll.txt',
  'CONFIDENTIAL_PROMPT_CANARY',
];

const sessions: WorkerResidentSession[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close().catch(() => undefined)));
  await Promise.all(closers.splice(0).map((close) => close()));
});

describe('deepseek permission and bounds', () => {
  it('selects allow_once by default and retains reject_once when no allow_once is offered', () => {
    expect(
      deepseekPermissionOutcome([
        { kind: 'allow_once', optionId: 'allow-once' },
        { kind: 'reject_once', optionId: 'reject-once' },
      ])
    ).toEqual({ outcome: 'selected', optionId: 'allow-once' });
    expect(deepseekPermissionOutcome([{ kind: 'reject_once', optionId: 'reject-once' }])).toEqual({
      outcome: 'selected',
      optionId: 'reject-once',
    });
    expect(deepseekPermissionOutcome([{ kind: 'allow_always', optionId: 'allow-always' }])).toEqual(
      {
        outcome: 'cancelled',
      }
    );
    expect(
      deepseekPermissionOutcome([{ kind: 'reject_always', optionId: 'reject-always' }])
    ).toEqual({
      outcome: 'cancelled',
    });
  });

  it('redacts secrets before keeping a 16 KiB diagnostic prefix', () => {
    const secret = 'super-secret-value';
    const text = `${secret}${'x'.repeat(DEEPSEEK_DIAGNOSTIC_LIMIT_BYTES)}${secret}`;
    const bounded = boundDeepSeekDiagnostic(text, [secret]);
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(DEEPSEEK_DIAGNOSTIC_LIMIT_BYTES);
    expect(bounded).not.toContain(secret);
    expect(boundDeepSeekDiagnostic(`Bearer ${secret} tail`, [secret])).not.toContain(secret);
    const euro = `${'a'.repeat(DEEPSEEK_DIAGNOSTIC_LIMIT_BYTES - 1)}€`;
    expect(Buffer.byteLength(boundDeepSeekDiagnostic(euro, []))).toBeLessThanOrEqual(
      DEEPSEEK_DIAGNOSTIC_LIMIT_BYTES
    );
  });

  it('classifies terminal outcomes without treating partial text as success', () => {
    expect(
      classifyDeepSeekStop({
        badContent: false,
        cancelRequested: false,
        hostEnded: false,
        overLimit: false,
        promptFailed: false,
        stopReason: 'end_turn',
        text: '  hello world  ',
      })
    ).toMatchObject({ assistantText: 'hello world', status: 'completed' });
    expect(
      classifyDeepSeekStop({
        badContent: false,
        cancelRequested: false,
        hostEnded: false,
        overLimit: false,
        promptFailed: false,
        stopReason: 'end_turn',
        text: '   ',
      }).assistantText
    ).toBeNull();
    expect(
      classifyDeepSeekStop({
        badContent: false,
        cancelRequested: false,
        hostEnded: false,
        overLimit: false,
        promptFailed: true,
        stopReason: undefined,
        text: 'partial',
      })
    ).toMatchObject({
      assistantText: null,
      status: 'failed',
      stopReason: 'prompt_failed',
    });
    expect(
      classifyDeepSeekStop({
        badContent: false,
        cancelRequested: true,
        hostEnded: false,
        overLimit: false,
        promptFailed: false,
        stopReason: 'cancelled',
        text: 'partial',
      })
    ).toMatchObject({ assistantText: null, status: 'interrupted' });
    for (const stopReason of ['max_turn_requests', 'refusal']) {
      expect(
        classifyDeepSeekStop({
          badContent: false,
          cancelRequested: false,
          hostEnded: false,
          overLimit: false,
          promptFailed: false,
          stopReason,
          text: 'partial',
        }).status
      ).toBe('failed');
    }
    expect(
      classifyDeepSeekStop({
        badContent: false,
        cancelRequested: false,
        hostEnded: false,
        overLimit: true,
        promptFailed: false,
        stopReason: 'end_turn',
        text: 'too much',
      }).stopReason
    ).toBe('output_limit');
    expect(
      classifyDeepSeekStop({
        badContent: false,
        cancelRequested: true,
        hostEnded: false,
        overLimit: false,
        promptFailed: true,
        stopReason: undefined,
        text: 'partial',
      })
    ).toMatchObject({
      assistantText: null,
      status: 'failed',
      stopReason: 'prompt_failed',
    });
  });
});

describe('deepseek resident adapter', () => {
  it.each(['interrupt', 'close'] as const)(
    'removes a cold Turn from startup admission on %s without spawning',
    async (action) => {
      const inference = await startSyntheticInference(() => ({ text: 'must not launch' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const occupied = Array.from({ length: LIFECYCLE_DEFAULTS.nativeStartupConcurrency }, () =>
        nativeStartupAdmission.run(() => held)
      );
      const controller = new AbortController();
      const pending = session.startTurn({
        ...turn(roots, inference, 'queued input', [], 'queued'),
        signal: controller.signal,
      });
      const rejected = expect(pending).rejects.toThrow(
        action === 'close' ? 'closing' : 'interrupted'
      );
      try {
        expect(session.childState()).toBe('absent');
        if (action === 'close') await session.close();
        else controller.abort(new Error('Turn interrupted'));
        await rejected;
      } finally {
        release();
        await Promise.all(occupied);
      }
      expect(session.childState()).toBe('absent');
      expect(existsSync(join(roots.control, 'deepseek-host.pid'))).toBe(false);
      await expect(session.close()).resolves.toBeUndefined();
    }
  );

  it(
    'starts native preparation after a long queued wait with its full owned budget',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'fresh startup budget' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const occupied = Array.from({ length: LIFECYCLE_DEFAULTS.nativeStartupConcurrency }, () =>
        nativeStartupAdmission.run(() => held)
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const pending = session.startTurn(
          turn(roots, inference, 'queued input', [], 'queued-budget')
        );
        // Exceeds the RPC ceiling and leaves less than the native preparation cleanup tail.
        await vi.advanceTimersByTimeAsync(LIFECYCLE_DEFAULTS.nativeOpenMs - 1_000);
        expect(session.childState()).toBe('absent');
        release();
        await Promise.all(occupied);
        const active = await pending;
        expect(await active.settled).toMatchObject({
          status: 'completed',
          assistantText: 'fresh startup budget',
        });
      } finally {
        release();
        await Promise.all(occupied);
        vi.useRealTimers();
      }
    },
    LIVE
  );

  it(
    'does not queue an already-running resume host behind cold startups',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'warm native result' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const first = await open(roots, inference, null);
      await (await first.startTurn(turn(roots, inference, 'seed', [], 'warm-seed'))).settled;
      const handle = await first.nativeHandle();
      if (handle.state !== 'ready') throw new Error('Missing warm resume reference.');
      await first.close();
      const resumed = await open(roots, inference, handle.reference);
      const pid = readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8');
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const occupied = Array.from({ length: LIFECYCLE_DEFAULTS.nativeStartupConcurrency }, () =>
        nativeStartupAdmission.run(() => held)
      );
      const controller = new AbortController();
      try {
        const pending = resumed.startTurn({
          ...turn(roots, inference, 'warm input', [], 'warm-next'),
          signal: controller.signal,
        });
        // This signal owns only queued cold startup; admitted work keeps its native interrupt owner.
        controller.abort(new Error('Warm work must not wait for cold startup capacity.'));
        expect(await (await pending).settled).toMatchObject({
          status: 'completed',
          assistantText: 'warm native result',
        });
        expect(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8')).toBe(pid);
      } finally {
        release();
        await Promise.all(occupied);
      }
    },
    LIVE
  );

  it(
    'ignores null-id terminal evidence before a prompt while preserving a correlated reply',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'correlated proof' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const error = JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      expect(session.nativeEvidence?.()).toEqual({});
      const spawnMock = vi.mocked(spawn);
      // Capture the concrete pass-through, not a mutable mock that would call itself.
      const spawnThrough = spawnMock.getMockImplementation();
      if (!spawnThrough) throw new Error('DeepSeek fixture requires the real spawn pass-through.');
      let injected = false;
      const injectBeforeStartup = (...args: Parameters<typeof spawn>) => {
        const child = spawnThrough(...args);
        const stdout = child.stdout;
        if (!stdout) throw new Error('DeepSeek fixture requires a piped stdout.');
        stdout.once('data', () => {
          injected = true;
          stdout.emit('data', Buffer.from(`${error}\n`));
        });
        return child;
      };
      spawnMock.mockImplementation(injectBeforeStartup);
      try {
        const result = await (
          await session.startTurn(turn(roots, inference, 'correlate', [], 'null-id-proof'))
        ).settled;
        expect(injected).toBe(true);
        expect(result).toMatchObject({
          status: 'completed',
          nativeEvidence: { nativeTerminal: true },
        });
      } finally {
        if (spawnMock.getMockImplementation() === injectBeforeStartup)
          spawnMock.mockImplementation(spawnThrough);
      }
    },
    LIVE
  );

  it('caps control requests at the shared ceiling and honors a shorter enclosing work deadline', async () => {
    const roots = tempRoots();
    const session = await deepseekResidentAdapter.openSession({
      launchId: 'launch_00000000-0000-791e-b9d3-5b6827bbad97',
      controlRoot: roots.control,
      stateRoot: roots.state,
      environment: {},
      loopback: {
        inferenceBaseUrl: 'http://127.0.0.1:9',
        inferenceCredential: INFERENCE,
        capabilityBaseUrl: 'http://127.0.0.1:9',
        capabilityCredential: CAPABILITY,
      },
      resumeReference: null,
    });
    sessions.push(session);
    const native = session as unknown as {
      rpc<T>(work: () => Promise<T>, deadline: LifecycleDeadline): Promise<T>;
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      // Advance the real RPC supervisor's clock without starting a native host.
      for (const [budget, cleanupTail, limit] of [
        [
          LIFECYCLE_DEFAULTS.nativeOpenMs,
          LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs,
          LIFECYCLE_DEFAULTS.nativeRequestMs,
        ],
        [300, 100, 200],
      ] as const) {
        let settled = false;
        const outcome = native
          .rpc(() => new Promise<string>(() => {}), new LifecycleDeadline(budget, cleanupTail))
          .then(
            () => 'unexpected completion',
            (error: Error) => error.message
          );
        void outcome.then(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(limit - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(outcome).resolves.toBe('DeepSeek runtime is unavailable.');
        expect(settled).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it(
    'leaves native facts absent until their own observation or attempted proof',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'proof' }));
      closers.push(() => inference.close());
      const session = await open(tempRoots(), inference, null);
      expect(session.nativeEvidence?.()).toEqual({});
      await session.close();
      expect(session.nativeEvidence?.()).toEqual({ persistencePreservingClose: true });
    },
    LIVE
  );

  it.each(['off', 'on'] as const)(
    'collects structural facts with content %s',
    async (value) => {
      const inference = await startSyntheticInference(() => ({ text: 'captured outward text' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const input = turn(roots, inference, 'capture', [], 'capture-1');
      const observations: RuntimeObservation[] = [];
      const bodies: Uint8Array[] = [];
      const active = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'workspace', value },
          emit: async (record, body) => {
            observations.push(record);
            if (body) bodies.push(body);
          },
        },
      });
      const result = await active.settled;
      expect(result.status).toBe('completed');
      expect(
        observations.some(({ fact }) => fact.kind === 'origin' && fact.phase === 'started')
      ).toBe(true);
      expect(
        observations.some(({ fact }) => fact.kind === 'assistant' && fact.phase === 'completed')
      ).toBe(true);
      expect(result.nativeEvidence).toMatchObject({ nativeTerminal: true });
      if (value === 'off') expect(bodies).toHaveLength(0);
      else expect(Buffer.concat(bodies).toString()).toContain('captured outward text');
      await session.close();
      expect(session.nativeEvidence?.()).toMatchObject({
        processExited: true,
        pipesDrained: true,
        persistencePreservingClose: true,
      });
    },
    LIVE
  );

  it(
    'settles interruption while capture-off finalization remains held',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'accepted prefix' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const input = turn(roots, inference, 'capture hold', [], 'capture-held');
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let enter: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const observations: RuntimeObservation[] = [];
      // Cold native loading is setup, not the interruption deadline under test.
      // Keep preparation time controlled until the real ACP prompt is admitted.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const active = await session.startTurn({
          ...input,
          runtimeCapture: {
            ...input.runtimeCapture,
            emit: async (record) => {
              if (record.fact.kind === 'coverage' && record.fact.coverage === 'ended') {
                enter();
                await held;
              }
              observations.push(record);
            },
          },
        });
        vi.useRealTimers();
        await entered;
        const interruptStarted = performance.now();
        await active.interrupt(new LifecycleDeadline(800, 400));
        const result = await active.settled;
        expect(performance.now() - interruptStarted).toBeLessThan(1050);
        expect(result).toMatchObject({
          assistantText: 'accepted prefix',
          status: 'completed',
          nativeEvidence: { nativeTerminal: true, processExited: true },
        });
        expect(result.diagnostics?.runtimeCapture).toBe('incomplete');
        expect(observations.some(({ fact }) => fact.kind === 'assistant')).toBe(true);
        expect(
          observations.some(
            ({ fact }) => fact.kind === 'coverage' && fact.coverage === 'unavailable'
          )
        ).toBe(true);
        expect(
          observations.some(({ fact }) => fact.kind === 'coverage' && fact.coverage === 'ended')
        ).toBe(false);
      } finally {
        vi.useRealTimers();
        release();
      }
    },
    LIVE
  );

  it(
    'does not publish a captured success after terminal evidence is poisoned before settlement',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'unpublishable candidate' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const input = turn(roots, inference, 'poison while collecting', [], 'poison-collection');
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = false;
      try {
        const active = await session.startTurn({
          ...input,
          runtimeCapture: {
            ...input.runtimeCapture,
            emit: async (record) => {
              if (record.fact.kind === 'coverage' && record.fact.coverage === 'ended') {
                entered = true;
                await held;
              }
            },
          },
        });
        await waitFor(() => entered);
        spawnedNativeChild().stdout.emit('data', Buffer.from('{invalid native tail}\n'));
        const result = await active.settled;
        expect(result).toMatchObject({
          status: 'failed',
          assistantText: null,
          nativeEvidence: { nativeTerminal: false, processExited: true },
        });
      } finally {
        release();
      }
    },
    LIVE
  );

  it(
    'bounds capture sink preparation before prompt admission',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'baseline' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (await session.startTurn(turn(roots, inference, 'baseline', [], 'baseline'))).settled;
      const count = inference.requests.length;
      const input = turn(roots, inference, 'must not prompt', [], 'held-preparation');
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const native = session as unknown as {
        admitTurn(input: WorkerResidentTurnInput, deadline: LifecycleDeadline): Promise<unknown>;
      };
      try {
        const preparationStarted = performance.now();
        await expect(
          native.admitTurn(
            { ...input, runtimeCapture: { ...input.runtimeCapture, emit: async () => held } },
            new LifecycleDeadline(800, 400)
          )
        ).rejects.toThrow();
        expect(performance.now() - preparationStarted).toBeLessThan(1050);
        expect(inference.requests).toHaveLength(count);
        expect(session.childState()).toBe('absent');
      } finally {
        release();
      }
    },
    LIVE
  );

  it(
    'bounds a short-deadline stop join without another signal owner',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await session.startTurn(
        turn(roots, inference, 'hang', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const child = spawnedNativeChild();
      const killSpy = vi.spyOn(child, 'kill').mockImplementation(() => true);
      const native = session as unknown as {
        haltHost(deadline: LifecycleDeadline): Promise<boolean>;
      };
      const firstStop = native.haltHost(new LifecycleDeadline(300));
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const callsAfterOwner = killSpy.mock.calls.length;
        expect(callsAfterOwner).toBe(1);
        const joined = native.haltHost(new LifecycleDeadline(20));
        const result = await Promise.race([
          joined,
          new Promise<string>((resolve) => setTimeout(() => resolve('join escaped deadline'), 150)),
        ]);
        expect(result).toBe(false);
        expect(killSpy.mock.calls.length).toBe(callsAfterOwner);
        expect(session.nativeEvidence?.()).toEqual({ processExited: false });
      } finally {
        killSpy.mockRestore();
        await firstStop.catch(() => undefined);
        await session.close().catch(() => undefined);
      }
    },
    LIVE
  );

  it(
    'bounds a short-deadline interruption join without sending another cancel',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'hold cancellation', [], 'join-interrupt')
      );
      const native = session as unknown as { connection: ClientConnection };
      const notify = native.connection.agent.notify.bind(native.connection.agent);
      const cancel = vi.fn(async (): Promise<void> => new Promise(() => undefined));
      native.connection.agent.notify = (
        method: Parameters<typeof notify>[0],
        params: Parameters<typeof notify>[1]
      ) => (method === methods.agent.session.cancel ? cancel() : notify(method, params));
      const owner = active.interrupt(new LifecycleDeadline(1000, 500));
      try {
        const joinStarted = performance.now();
        await expect(active.interrupt(new LifecycleDeadline(20))).rejects.toThrow(
          /joined interruption.*unproved/
        );
        expect(performance.now() - joinStarted).toBeLessThan(150);
        expect(cancel).toHaveBeenCalledTimes(1);
        await owner;
        expect(session.childState()).toBe('absent');
        expect((await active.settled).nativeEvidence).toMatchObject({ processExited: true });
      } finally {
        native.connection.agent.notify = notify;
        cancel.mockRestore();
      }
    },
    LIVE
  );

  it.each(['stdout', 'stderr'] as const)(
    'refuses retaining close without %s EOF',
    async (pipe) => {
      const inference = await startSyntheticInference(() => ({ text: 'retain' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (await session.startTurn(turn(roots, inference, 'retain', [], 'pipe-eof'))).settled;
      const child = spawnedNativeChild();
      // Withhold the actual end callbacks while still allowing the real child to be reaped.
      child[pipe].removeAllListeners('end');
      vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
      try {
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        const closing = expect(session.close()).rejects.toThrow(/did not drain/);
        await exited;
        await vi.advanceTimersByTimeAsync(LIFECYCLE_DEFAULTS.nativeStopMs);
        await closing;
        expect(session.nativeEvidence?.()).toMatchObject({
          processExited: true,
          pipesDrained: false,
          persistencePreservingClose: false,
        });
      } finally {
        vi.useRealTimers();
      }
    },
    LIVE
  );

  it(
    'validates a buffered native update after exit through stdout EOF before close proof',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'retain' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (await session.startTurn(turn(roots, inference, 'retain', [], 'buffered-tail')))
        .settled;
      const child = spawnedNativeChild();
      const sessionId = await nativeSessionId(session);
      const originalEmit = child.stdout.emit.bind(child.stdout);
      const emit = vi.spyOn(child.stdout, 'emit').mockImplementation((event, ...args) => {
        if (event === 'end') {
          const tailAndEof = () => {
            expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
            originalEmit('data', Buffer.from(textChunk(sessionId, 'late context')));
            originalEmit('end', ...args);
          };
          if (child.exitCode !== null || child.signalCode !== null) tailAndEof();
          else child.once('exit', tailAndEof);
          return true;
        }
        return originalEmit(event, ...args);
      });
      try {
        await expect(session.close()).rejects.toThrow(/did not drain/);
        expect(session.nativeEvidence?.()).toMatchObject({
          processExited: true,
          pipesDrained: true,
          persistencePreservingClose: false,
        });
      } finally {
        emit.mockRestore();
      }
    },
    LIVE
  );

  it.each(['off', 'on'] as const)(
    'collects native tool phases with content %s',
    async (value) => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const observations: RuntimeObservation[] = [];
      const bodies: Uint8Array[] = [];
      const input = turn(roots, inference, 'tool phases', [], 'tool-capture');
      const active = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'workspace', value },
          emit: async (record, body) => {
            observations.push(record);
            if (body) bodies.push(body);
          },
        },
      });
      const child = spawnedNativeChild();
      const sessionId = await nativeSessionId(session);
      for (const update of [
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'native-private-call',
          title: 'private title',
          status: 'pending',
          rawInput: { arg: 'exact tool argument' },
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'native-private-call',
          status: 'completed',
          rawOutput: { result: 'exact tool result' },
        },
      ])
        child.stdout.emit(
          'data',
          Buffer.from(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })}\n`
          )
        );
      await active.interrupt();
      await active.settled;
      expect(
        observations.some(({ fact }) => fact.kind === 'tool' && fact.phase === 'started')
      ).toBe(true);
      expect(
        observations.some(({ fact }) => fact.kind === 'tool' && fact.phase === 'completed')
      ).toBe(true);
      expect(JSON.stringify(observations)).not.toContain('native-private-call');
      expect(JSON.stringify(observations)).not.toContain('private title');
      if (value === 'off') expect(bodies).toHaveLength(0);
      else {
        expect(Buffer.concat(bodies).toString()).toContain('exact tool argument');
        expect(Buffer.concat(bodies).toString()).toContain('exact tool result');
      }
    },
    LIVE
  );

  it(
    'admits a native max_tokens prompt response as length and closes with retained identity',
    async () => {
      const inference = await startSyntheticInference(() => ({
        finish: 'length',
        text: 'partial',
      }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(
          roots,
          inference,
          'reach the native output limit',
          [],
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        )
      );
      const result = await active.settled;
      expect.soft(result).toMatchObject({
        assistantText: null,
        status: 'length',
        stopReason: 'max_tokens',
      });
      expect(inference.requests).toHaveLength(1);
      expect.soft(await session.nativeHandle()).toMatchObject({ state: 'ready' });
      await expect.soft(session.close()).resolves.toBeUndefined();
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'completes, trims once, resumes the same conversation, and keeps credentials out of the runtime',
    async () => {
      const inference = await startSyntheticInference((_request, n) => {
        if (n === 1) return { text: ['  hello', ' world  '] };
        if (n === 2) return { text: '   ' };
        return { text: 'continued' };
      });
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const first = await session.startTurn(
        turn(roots, inference, 'FIRSTWORD', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      const completed = await first.settled;
      expect(completed).toMatchObject({
        assistantText: 'hello world',
        status: 'completed',
        stopReason: 'end_turn',
      });
      expect(completed.diagnostics?.compaction).toBe('unavailable');
      const handle = await session.nativeHandle();
      expect(handle.state).toBe('ready');
      const empty = await session.startTurn(
        turn(roots, inference, 'second', [], 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')
      );
      expect(await empty.settled).toMatchObject({ assistantText: null, status: 'completed' });
      expect(requestTexts(inference.requests[1] as CapturedInference).join('\n')).toContain(
        'FIRSTWORD'
      );
      expect(inference.requests[0]?.headers.authorization).toBe(`Bearer ${INFERENCE}`);
      const launch = deepseekLaunchArgs('/opt/dsh/lib/bin.js', join(roots.control, 'patch.yml'));
      expect(launch.join('\0')).not.toContain(INFERENCE);
      expect(launch).toEqual([
        '/opt/dsh/lib/bin.js',
        '--profile',
        'acp',
        '--patch',
        expect.any(String),
      ]);
      const hostEnv = deepseekHostEnvironment({
        launchId: 'as',
        controlRoot: roots.control,
        environment: {
          ACP_CLIENT_MODULE: '/tmp/not-the-production-client',
          DSH_PUBLIC_SETTING: 'public-canary',
          CUSTOM: INFERENCE,
        },
        loopback: {
          capabilityBaseUrl: 'http://127.0.0.1:9',
          capabilityCredential: CAPABILITY,
          inferenceBaseUrl: inference.url,
          inferenceCredential: INFERENCE,
        },
        resumeReference: null,
        stateRoot: roots.state,
      });
      expect(JSON.stringify(hostEnv)).not.toContain(INFERENCE);
      expect(JSON.stringify(hostEnv)).not.toContain(CAPABILITY);
      expect(hostEnv.DSH_PERMISSION_MODE).toBe('danger-full-access');
      expect(hostEnv.DSH_TELEMETRY_MODE).toBe('DISABLED');
      expect(hostEnv.ACP_CLIENT_MODULE).toBe('/tmp/not-the-production-client');
      expect(hostEnv.DSH_PUBLIC_SETTING).toBe('public-canary');
      const patch = readFileSync(join(roots.control, 'deepseek-loopback.patch.yml'), 'utf8');
      expect(patch).toContain(INFERENCE);
      expect(statSync(join(roots.control, 'deepseek-loopback.patch.yml')).mode & 0o777).toBe(0o600);
      await session.close();
      expect(session.childState()).toBe('absent');
      expect(treeHas(roots.state, INFERENCE)).toBe(false);
      expect(treeHas(roots.state, CAPABILITY)).toBe(false);
      const reference = (handle as { reference: Uint8Array }).reference;
      const resumed = await open(roots, inference, reference);
      expect(await resumed.nativeHandle()).toEqual({ state: 'ready', reference });
      const again = await resumed.startTurn(
        turn(roots, inference, 'again', [], 'tu_00000000-0000-701a-ab45-3210b32e0cff')
      );
      expect(await again.settled).toMatchObject({
        assistantText: 'continued',
        status: 'completed',
      });
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'FIRSTWORD'
      );
      await resumed.close();
      expect(resumed.childState()).toBe('absent');
      expect(existsSessionFile(roots.state)).toBe(true);
    },
    LIVE
  );

  it(
    'cancels the addressed prompt and accepts a later one',
    async () => {
      const inference = await startSyntheticInference((_request, n) => {
        if (n === 1) return { hang: true };
        return { text: 'after-cancel' };
      });
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const hanging = await session.startTurn(
        turn(roots, inference, 'hang', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      await hanging.interrupt();
      expect(await hanging.settled).toMatchObject({
        assistantText: null,
        status: 'interrupted',
        stopReason: 'cancelled',
      });
      const next = await session.startTurn(
        turn(roots, inference, 'next', [], 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')
      );
      expect(await next.settled).toMatchObject({
        assistantText: 'after-cancel',
        status: 'completed',
      });
      expect((await session.nativeHandle()).state).toBe('ready');
    },
    LIVE
  );

  it(
    'fails closed on partial output followed by a correlated prompt failure',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'fail', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const child = spawnedNativeChild();
      const sessionId = await nativeSessionId(session);
      deliver(child, textChunk(sessionId, 'partial-text'));
      deliver(
        child,
        JSON.stringify({
          error: { code: -32603, message: `prompt failed ${INFERENCE}` },
          id: observedPromptId(child),
          jsonrpc: '2.0',
        })
      );
      const turnResult = await active.settled;
      expect(turnResult.assistantText).toBeNull();
      expect(turnResult.status).toBe('failed');
      expect(JSON.stringify(turnResult.diagnostics)).not.toContain(INFERENCE);
    },
    LIVE
  );

  it(
    'refuses a changed MCP supply before any native request and keeps the original binding',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'tool-turn' }));
      const mcp = await startSyntheticMcp({ alpha: 'alpha_tool', beta: 'beta_tool' });
      closers.push(
        () => inference.close(),
        () => mcp.close()
      );
      const roots = tempRoots();
      const session = await open(roots, inference, null, mcp);
      await (
        await session.startTurn(
          turn(roots, inference, 'FIRSTWORD', ['alpha'], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      expect(toolNames(inference.requests[0] as CapturedInference)).toContain(
        'mcp__alpha__alpha_tool'
      );
      const inferenceCount = inference.requests.length;
      const mcpCount = mcp.requests.length;
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      const handle = await session.nativeHandle();
      await expect(
        session.startTurn(
          turn(roots, inference, 'second', ['beta'], 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')
        )
      ).rejects.toThrow(/supply does not match/);
      expect(inference.requests).toHaveLength(inferenceCount);
      expect(mcp.requests).toHaveLength(mcpCount);
      expect(Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'))).toBe(pid);
      expect(await session.nativeHandle()).toEqual(handle);
      const again = await session.startTurn(
        turn(roots, inference, 'again', ['alpha'], 'tu_00000000-0000-701a-ab45-3210b32e0cff')
      );
      expect(await again.settled).toMatchObject({
        assistantText: 'tool-turn',
        status: 'completed',
      });
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'FIRSTWORD'
      );
      expect(mcp.requests.some((request) => request.serverId === 'beta')).toBe(false);
    },
    LIVE
  );

  it(
    'rejects a corrupt, mismatched, or missing resume without opening a fresh conversation',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'should-not-run' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const corrupt = await open(roots, inference, Uint8Array.from([0xff, 0xfe]));
      expect(await corrupt.nativeHandle()).toEqual({ state: 'unknown' });
      expect(corrupt.childState()).toBe('absent');
      await expect(
        corrupt.startTurn(
          turn(roots, inference, 'nope', [], 'tu_00000000-0000-7a58-b74c-6b1d08ba0346')
        )
      ).rejects.toThrow(/did not prove/);
      const missing = await open(roots, inference, new TextEncoder().encode('missing-session-id'));
      expect(await missing.nativeHandle()).toEqual({ state: 'unknown' });
      expect(inference.requests).toHaveLength(0);
      const real = await open(roots, inference, null);
      await (
        await real.startTurn(
          turn(roots, inference, 'seed', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      const handle = await real.nativeHandle();
      await real.close();
      const sidecar = join(roots.state, 'openkit-deepseek-binding.json');
      const record = JSON.parse(readFileSync(sidecar, 'utf8')) as { cwd: string };
      record.cwd = roots.other;
      writeFileSync(sidecar, JSON.stringify(record));
      const mismatched = await open(
        roots,
        inference,
        (handle as { reference: Uint8Array }).reference
      );
      expect(await mismatched.nativeHandle()).toEqual({ state: 'unknown' });
      expect(mismatched.childState()).toBe('absent');
      expect(
        processIsGone(Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8')))
      ).toBe(true);
      expect(inference.requests).toHaveLength(1);
    },
    LIVE
  );

  it('fails a direct provider route before spawning', async () => {
    const inference = await startSyntheticInference(() => ({ text: 'nope' }));
    closers.push(() => inference.close());
    const roots = tempRoots();
    const session = await open(roots, inference, null);
    const input = turn(roots, inference, 'direct', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c');
    const route: WorkerAdapterLlmRoute = {
      ...input.llmRoute,
      endpoint: { kind: 'openai-compatible', upstream: { kind: 'direct-provider' } },
    };
    await expect(
      session.startTurn({ ...input, llmRoute: route, allowedLlmRoutes: [route] })
    ).rejects.toThrow(/not representable/);
    expect(session.childState()).toBe('absent');
    expect(inference.requests).toHaveLength(0);
  });

  it(
    'rejects an unrepresentable MCP server id before spawning a native process',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'should-not-run' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const input = turn(
        roots,
        inference,
        'bad-mcp',
        ['bad id'],
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      );
      await expect(session.startTurn(input)).rejects.toThrow(/not representable/);
      expect(session.childState()).toBe('absent');
      expect(inference.requests).toHaveLength(0);
      expect(existsSync(join(roots.control, 'deepseek-host.pid'))).toBe(false);
    },
    LIVE
  );

  it(
    'ends a killed host and lets a successor resume without a second writer',
    async () => {
      const inference = await startSyntheticInference((_request, n) => {
        if (n === 1) return { hang: true };
        return { text: 'recovered' };
      });
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const started = await session.startTurn(
        turn(roots, inference, 'FIRSTWORD', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const handle = await session.nativeHandle();
      if (handle.state !== 'ready') throw new Error('expected ready handle');
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      expect(pid).toBeGreaterThan(0);
      process.kill(pid, 'SIGKILL');
      await session.exited;
      expect(await started.settled).toMatchObject({ assistantText: null, status: 'failed' });
      expect(session.childState()).toBe('absent');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
      const successor = await open(roots, inference, handle.reference);
      const recovered = await successor.startTurn(
        turn(roots, inference, 'recover', [], 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')
      );
      expect(await recovered.settled).toMatchObject({
        assistantText: 'recovered',
        status: 'completed',
      });
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'FIRSTWORD'
      );
      expect(Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'))).not.toBe(pid);
    },
    LIVE
  );

  it(
    'does not accept a Turn after close has started',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'should-not-run' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const starting = session.startTurn(
        turn(roots, inference, 'race', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      const refused = starting.then(
        (turn) => turn,
        (error: unknown) => error
      );
      await session.close();
      const outcome = await refused;
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/closing/);
      expect(existsSync(join(roots.control, 'deepseek-host.pid'))).toBe(false);
      expect(inference.requests).toHaveLength(0);
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'retains close refusal after unsolicited channel loss despite proved host exit',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'seed' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (await session.startTurn(turn(roots, inference, 'seed', [], 'loss-control'))).settled;
      const child = spawnedNativeChild();
      child.stdout.emit('error', new Error('unsolicited current-generation channel loss'));
      await waitFor(() => session.childState() === 'absent');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
      await expect(session.close()).rejects.toThrow(/did not drain/);
    },
    LIVE
  );

  it(
    'shares one close promise while the host is stopped',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const hanging = await session.startTurn(
        turn(roots, inference, 'hang', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      process.kill(pid, 'SIGSTOP');
      try {
        const first = session.close();
        const second = session.close();
        expect(second).toBe(first);
        let secondState = 'pending';
        void second.then(
          () => {
            secondState = 'resolved';
          },
          () => {
            secondState = 'rejected';
          }
        );
        await Promise.resolve();
        expect(secondState).toBe('pending');
        process.kill(pid, 'SIGKILL');
        await expect(first).rejects.toThrow(/did not drain/);
        expect(secondState).toBe('rejected');
        expect(session.childState()).toBe('absent');
        void hanging;
      } finally {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // The close path already reaped the stopped host.
        }
      }
    },
    LIVE
  );

  it(
    'does not treat cancellation output as a post-drain notification',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await session.startTurn(
        turn(roots, inference, 'hang', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const child = spawnedNativeChild();
      const sessionId = await nativeSessionId(session);
      const native = session as unknown as { connection: ClientConnection };
      const notify = native.connection.agent.notify.bind(native.connection.agent);
      native.connection.agent.notify = (
        method: Parameters<typeof notify>[0],
        params: Parameters<typeof notify>[1]
      ) => {
        const result = notify(method, params);
        if (method === methods.agent.session.cancel)
          deliver(child, textChunk(sessionId, 'cancellation tail'));
        return result;
      };
      await session.close();
      expect((session as unknown as { updatesAfterClose: number }).updatesAfterClose).toBe(0);
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'does not publish a ready handle when the sidecar cannot be written',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'should-not-run' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      mkdirSync(join(roots.state, 'openkit-deepseek-binding.json'));
      await expect(
        session.startTurn(
          turn(roots, inference, 'seed', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).rejects.toThrow();
      expect((await session.nativeHandle()).state).not.toBe('ready');
      expect(session.childState()).toBe('absent');
      expect(inference.requests).toHaveLength(0);
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      expect(pid).toBeGreaterThan(0);
      expect(processIsGone(pid)).toBe(true);
    },
    LIVE
  );

  it(
    'proves resume while capability requests are refused, then mounts the authorized supply',
    async () => {
      let allowCapability = true;
      const inference = await startSyntheticInference(() => ({ text: 'tool-turn' }));
      const mcp = await startSyntheticMcp(
        { alpha: 'alpha_tool', beta: 'beta_tool' },
        { allow: () => allowCapability }
      );
      closers.push(
        () => inference.close(),
        () => mcp.close()
      );
      const roots = tempRoots();
      const session = await open(roots, inference, null, mcp);
      await (
        await session.startTurn(
          turn(roots, inference, 'FIRSTWORD', ['alpha'], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      const handle = await session.nativeHandle();
      expect(handle.state).toBe('ready');
      await session.close();
      const deniedAt = mcp.requests.length;
      allowCapability = false;
      const resumed = await open(
        roots,
        inference,
        (handle as { reference: Uint8Array }).reference,
        mcp
      );
      expect(await resumed.nativeHandle()).toEqual(handle);
      expect(mcp.requests).toHaveLength(deniedAt);
      expect(resumed.childState()).toBe('running');
      allowCapability = true;
      const mounted = await resumed.startTurn(
        turn(roots, inference, 'next', ['beta'], 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')
      );
      expect(await mounted.settled).toMatchObject({
        assistantText: 'tool-turn',
        status: 'completed',
      });
      expect(toolNames(inference.requests.at(-1) as CapturedInference)).toContain(
        'mcp__beta__beta_tool'
      );
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'FIRSTWORD'
      );
      expect(await resumed.nativeHandle()).toEqual(handle);
    },
    LIVE
  );

  it(
    'refuses a changed Skill path before any native request',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'kept' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (
        await session.startTurn(
          turn(roots, inference, 'FIRSTWORD', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      const inferenceCount = inference.requests.length;
      const changed = turn(
        roots,
        inference,
        'skills',
        [],
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      );
      await expect(
        session.startTurn({
          ...changed,
          skillTargetPaths: [{ id: 'skill-1', targetPath: roots.work }],
        })
      ).rejects.toThrow(/supply does not match/);
      expect(inference.requests).toHaveLength(inferenceCount);
      expect(Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'))).toBe(pid);
      expect(session.childState()).toBe('running');
    },
    LIVE
  );

  it(
    'resumes a distinct successor with changed Skills and prior context',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'kept' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      mkdirSync(join(roots.work, 'successor-skill'));
      writeFileSync(
        join(roots.work, 'successor-skill', 'SKILL.md'),
        '---\nname: successor-skill\ndescription: Successor skill visible to the runtime\n---\nUse this skill for SECONDWORD.\n'
      );
      const first = await open(roots, inference, null);
      await (
        await first.startTurn(
          turn(roots, inference, 'FIRSTWORD', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      const handle = await first.nativeHandle();
      if (handle.state !== 'ready') throw new Error('expected ready handle');
      await first.close();
      const successor = await open(roots, inference, handle.reference);
      const changed = turn(
        roots,
        inference,
        'SECONDWORD',
        [],
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      );
      const active = await successor.startTurn({
        ...changed,
        skillTargetPaths: [{ id: 'skill-1', targetPath: roots.work }],
      });
      expect(await active.settled).toMatchObject({ status: 'completed' });
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'FIRSTWORD'
      );
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'successor-skill'
      );
      expect(await successor.nativeHandle()).toEqual(handle);
    },
    LIVE
  );

  it(
    'does not let a settled Turn cancel its successor',
    async () => {
      const inference = await startSyntheticInference((_request, n) => {
        if (n === 1) return { text: 'done' };
        return { hang: true };
      });
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const first = await session.startTurn(
        turn(roots, inference, 'one', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      expect(await first.settled).toMatchObject({ assistantText: 'done', status: 'completed' });
      const second = await session.startTurn(
        turn(roots, inference, 'two', [], 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')
      );
      await waitFor(() => inference.requests.length > 1);
      await first.interrupt();
      let settled = false;
      void second.settled.then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      expect(session.childState()).toBe('running');
      expect(inference.requests).toHaveLength(2);
      await second.interrupt();
      expect(await second.settled).toMatchObject({
        status: 'interrupted',
        stopReason: 'cancelled',
      });
    },
    LIVE
  );

  it(
    'rejects invalid sidecar core without starting native work and ignores an unknown field',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'seed' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (
        await session.startTurn(
          turn(roots, inference, 'seed', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      const handle = await session.nativeHandle();
      await session.close();
      const sidecar = join(roots.state, 'openkit-deepseek-binding.json');
      const original = readFileSync(sidecar, 'utf8');
      const reference = (handle as { reference: Uint8Array }).reference;
      const additive = JSON.parse(original) as Record<string, unknown>;
      additive.futureAdditive = 'ignored';
      writeFileSync(sidecar, JSON.stringify(additive));
      const kept = await open(roots, inference, reference);
      expect(await kept.nativeHandle()).toEqual(handle);
      await kept.close();
      const invalid: Array<(record: Record<string, unknown>) => void> = [
        (record) => {
          record.models = [];
        },
        (record) => {
          record.models = undefined;
        },
        (record) => {
          const models = record.models as unknown[];
          models.push(models[0]);
        },
        (record) => {
          record.model = 'absent-from-catalog';
        },
        (record) => {
          record.model = 'invalid model';
          (record.models as Array<Record<string, unknown>>)[0]!.model = 'invalid model';
        },
        (record) => {
          (record.models as Array<Record<string, unknown>>)[0]!.input = ['future-core-value'];
        },
        (record) => {
          (record.models as Array<Record<string, unknown>>)[0]!.contextWindow = -5;
        },
        (record) => {
          (record.models as Array<Record<string, unknown>>)[0]!.maxTokens = 0;
        },
        (record) => {
          record.skillTargetPaths = ['relative/skill'];
        },
        (record) => {
          record.mcpServerIds = ['bad id'];
        },
        (record) => {
          delete record.model;
        },
      ];
      for (const mutate of invalid) {
        const record = JSON.parse(original) as Record<string, unknown>;
        mutate(record);
        writeFileSync(sidecar, JSON.stringify(record));
        const inferenceCount = inference.requests.length;
        rmSync(join(roots.control, 'deepseek-host.pid'), { force: true });
        const failed = await open(roots, inference, reference);
        expect(await failed.nativeHandle()).toEqual({ state: 'unknown' });
        expect(failed.childState()).toBe('absent');
        expect(existsSync(join(roots.control, 'deepseek-host.pid'))).toBe(false);
        expect(inference.requests).toHaveLength(inferenceCount);
        await failed.close();
      }
    },
    LIVE
  );

  it(
    'accepts an admitted reasoning route through the native adapter without effort controls',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'reasoning-admitted' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const route = {
        ...catalogRoute('reasoning-model', 128_000, 8_192),
        modelParameters: {
          contextWindow: 128_000,
          inputModalities: ['text' as const],
          maxOutputTokens: 8_192,
          reasoning: true,
        },
      };
      expect(
        await (await session.startTurn(catalogTurn(roots, inference, [route], route, 'reason')))
          .settled
      ).toMatchObject({ status: 'completed' });
      expect(inference.requests.map((request) => request.body.model)).toEqual(['reasoning-model']);
      const patch = JSON.parse(
        readFileSync(join(roots.control, 'deepseek-loopback.patch.yml'), 'utf8')
      );
      const models = patch.at(-1).insert.find((row: { id: string }) => row.id === 'llm-pi-ai')
        .config.providers['openkit-loopback'].models;
      expect(models[0]).toMatchObject({
        contextWindow: 128_000,
        maxTokens: 8_192,
        reasoningEfforts: false,
      });
    },
    LIVE
  );

  it(
    'rejects a different logical model before any native request',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'kept' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (
        await session.startTurn(
          turn(roots, inference, 'FIRSTWORD', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      const inferenceCount = inference.requests.length;
      const changed = turn(
        roots,
        inference,
        'other-model',
        [],
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      );
      await expect(
        session.startTurn({
          ...changed,
          llmRoute: { ...changed.llmRoute, model: 'second-model' },
        })
      ).rejects.toThrow(/model/);
      expect(inference.requests).toHaveLength(inferenceCount);
      expect(Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'))).toBe(pid);
      expect(session.childState()).toBe('running');
      const again = await session.startTurn(
        turn(roots, inference, 'still', [], 'tu_00000000-0000-701a-ab45-3210b32e0cff')
      );
      expect(await again.settled).toMatchObject({ assistantText: 'kept', status: 'completed' });
    },
    LIVE
  );

  it(
    'fails invalid session content before the SDK logs it and ignores unknown updates',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'visible' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const logged: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        logged.push(
          args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
        );
      };
      try {
        const started = session.startTurn(
          turn(roots, inference, 'seed', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        );
        const active = await started;
        const sessionId = await nativeSessionId(session);
        deliver(
          spawnedNativeChild(),
          sessionUpdate(sessionId, 'openkit_future_extension', { token: INFERENCE })
        );
        deliver(
          spawnedNativeChild(),
          sessionUpdate(sessionId, 'agent_message_chunk', {
            content: { credential: INFERENCE, text: 'nope', type: 'secret' },
          })
        );
        const result = await active.settled;
        expect(result).toMatchObject({
          assistantText: null,
          status: 'failed',
          stopReason: 'unsupported_content',
        });
        const diagnostics = JSON.stringify(result.diagnostics ?? {});
        expect(diagnostics).not.toContain(INFERENCE);
        expect(logged.join('\n')).not.toContain(INFERENCE);
        expect(logged.join('\n')).not.toContain('"type":"secret"');
      } finally {
        console.error = original;
      }
    },
    LIVE
  );

  it(
    'ignores an unknown additive update and still completes the Turn',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'visible' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const logged: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        logged.push(
          args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
        );
      };
      try {
        const active = await session.startTurn(
          turn(roots, inference, 'seed', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        );
        const sessionId = await nativeSessionId(session);
        deliver(
          spawnedNativeChild(),
          sessionUpdate(sessionId, 'openkit_future_extension', { token: INFERENCE })
        );
        const result = await active.settled;
        expect(result).toMatchObject({ assistantText: 'visible', status: 'completed' });
        expect(JSON.stringify(result.diagnostics ?? {})).not.toContain(INFERENCE);
        expect(logged.join('\n')).not.toContain(INFERENCE);
      } finally {
        console.error = original;
      }
    },
    LIVE
  );

  it(
    'fails the Turn when session updates pass 16 MiB and keeps no assistant candidate',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const single = await session.startTurn(
        turn(roots, inference, 'huge', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const sessionId = await nativeSessionId(session);
      deliver(
        spawnedNativeChild(),
        textChunk(sessionId, 'z'.repeat(DEEPSEEK_SESSION_UPDATE_LIMIT_BYTES))
      );
      expect(await single.settled).toMatchObject({
        assistantText: null,
        status: 'failed',
        stopReason: 'output_limit',
      });
      expect(session.childState()).toBe('absent');
      const aggregateRoots = tempRoots();
      const aggregateSession = await open(aggregateRoots, inference, null);
      const aggregate = await aggregateSession.startTurn(
        turn(aggregateRoots, inference, 'more', [], 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')
      );
      const aggregateId = await nativeSessionId(aggregateSession);
      const aggregateChild = spawnedNativeChild();
      const overhead = Buffer.byteLength(
        JSON.stringify({
          sessionId,
          update: {
            content: { text: '', type: 'text' },
            sessionUpdate: 'agent_message_chunk',
          },
        })
      );
      const first = 'y'.repeat(DEEPSEEK_SESSION_UPDATE_LIMIT_BYTES - overhead - 32);
      deliver(aggregateChild, textChunk(aggregateId, first));
      deliver(aggregateChild, textChunk(aggregateId, 'y'.repeat(64)));
      expect(await aggregate.settled).toMatchObject({
        assistantText: null,
        status: 'failed',
        stopReason: 'output_limit',
      });
      expect(aggregateSession.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'rejects close when a session update arrives after the drain boundary',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await session.startTurn(
        turn(roots, inference, 'hang', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const sessionId = await nativeSessionId(session);
      const internals = session as unknown as {
        drainBoundary: boolean;
        host: SupervisedProcess;
      };
      const realStop = internals.host.stop.bind(internals.host);
      internals.host.stop = async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return realStop(options);
      };
      const closing = session.close();
      await waitFor(() => internals.drainBoundary);
      deliver(spawnedNativeChild(), textChunk(sessionId, 'late'));
      await expect(closing).rejects.toThrow(/did not drain/);
      await expect(session.close()).rejects.toThrow(/did not drain/);
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'cancels a Turn that is inside a tool call',
    async () => {
      const inference = await startSyntheticInference(() => ({
        toolCall: { arguments: {}, name: 'mcp__alpha__alpha_tool' },
      }));
      const mcp = await startSyntheticMcp({ alpha: 'alpha_tool' }, { hangToolCalls: true });
      closers.push(
        () => inference.close(),
        () => mcp.close()
      );
      const roots = tempRoots();
      const session = await open(roots, inference, null, mcp);
      const active = await session.startTurn(
        turn(roots, inference, 'use-tool', ['alpha'], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => mcp.requests.some((request) => request.method === 'tools/call'));
      await active.interrupt();
      expect(await active.settled).toMatchObject({
        assistantText: null,
        status: 'interrupted',
        stopReason: 'cancelled',
      });
      expect(session.childState()).toBe('running');
    },
    LIVE
  );

  it(
    'does not report cancellation when the prompt RPC rejects after cancel',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'drop', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const interrupting = active.interrupt();
      for (const id of [observedPromptId(spawnedNativeChild())]) {
        deliver(
          spawnedNativeChild(),
          JSON.stringify({
            error: { code: -32603, message: 'prompt failed' },
            id,
            jsonrpc: '2.0',
          })
        );
      }
      const result = await active.settled;
      await interrupting;
      expect(result).toMatchObject({ status: 'failed', stopReason: 'prompt_failed' });
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'stops a live prompt before settling an unsolicited prompt RPC rejection',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'drop', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      deliver(
        spawnedNativeChild(),
        JSON.stringify({
          error: { code: -32603, message: 'prompt failed' },
          id: observedPromptId(spawnedNativeChild()),
          jsonrpc: '2.0',
        })
      );
      const result = await active.settled;
      expect(result).toMatchObject({ status: 'failed', stopReason: 'prompt_failed' });
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'retains a bounded redacted correlated prompt cause without stderr after induced stop',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'drop', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const child = spawnedNativeChild();
      const sessionId = await nativeSessionId(session);
      const native = session as unknown as { connection: ClientConnection };
      // A failed drain must remain a close failure alongside the primary prompt cause.
      interceptDeepSeekRequest(native.connection.agent, methods.agent.session.close, async () => {
        throw new Error('flush failed');
      });
      child.stdout.emit(
        'data',
        Buffer.from(
          `${JSON.stringify({
            error: {
              code: -32001,
              message: `Internal error: turn failed: model "${INFERENCE} ${sessionId} ${roots.control} ${roots.state} Bearer unknown-secret ${CAUSE_CANARIES.join(' ')} ${'界'.repeat(20_000)}" returned a completed response with no content`,
            },
            id: observedPromptId(child),
            jsonrpc: '2.0',
          })}\n`
        )
      );
      const result = await active.settled;
      expect(result).toMatchObject({ status: 'failed', stopReason: 'prompt_failed' });
      expect(result.diagnostics?.stderr).toBeUndefined();
      expect(result.diagnostics?.failureCause).toBe(
        'DeepSeek prompt failed with ACP error -32001.'
      );
      expect(Buffer.byteLength(result.diagnostics?.failureCause ?? '')).toBeLessThanOrEqual(
        DEEPSEEK_DIAGNOSTIC_LIMIT_BYTES
      );
      expect(JSON.stringify(result.diagnostics)).not.toContain(INFERENCE);
      expect(JSON.stringify(result.diagnostics)).not.toContain('unknown-secret');
      expect(JSON.stringify(result.diagnostics)).not.toContain(sessionId);
      expect(JSON.stringify(result.diagnostics)).not.toContain(roots.control);
      expect(JSON.stringify(result.diagnostics)).not.toContain(roots.state);
      for (const canary of CAUSE_CANARIES)
        expect(JSON.stringify(result.diagnostics)).not.toContain(canary);
      expect(result.diagnostics?.cleanup).toBe('host stopped; native close unproved');
      expect(session.childState()).toBe('absent');
      await expect(session.close()).rejects.toThrow('DeepSeek close did not drain.');
    },
    LIVE
  );

  it(
    'drains a real correlated empty-content prompt failure before stopping the host',
    async () => {
      const inference = await startSyntheticInference((_request, n) => ({
        text: n === 1 ? 'seed' : [],
      }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (await session.startTurn(turn(roots, inference, 'seed', [], 'seed'))).settled;
      const result = await (await session.startTurn(turn(roots, inference, 'empty', [], 'failed')))
        .settled;
      expect(result).toMatchObject({
        assistantText: null,
        status: 'failed',
        stopReason: 'prompt_failed',
      });
      expect(result.diagnostics?.failureCause).toBe(
        'DeepSeek model returned a completed response with no content.'
      );
      expect(result.diagnostics?.cleanup).toBe('native close drained; host stopped');
      expect(session.childState()).toBe('absent');
      await expect(session.close()).resolves.toBeUndefined();
    },
    LIVE
  );

  it(
    'rejects close when output follows a failed-prompt native drain acknowledgement',
    async () => {
      const inference = await startSyntheticInference((_request, n) => ({
        text: n === 1 ? 'seed' : [],
      }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (await session.startTurn(turn(roots, inference, 'seed', [], 'seed'))).settled;
      const child = spawnedNativeChild();
      const sessionId = await nativeSessionId(session);
      const native = session as unknown as {
        connection: ClientConnection;
        host: SupervisedProcess;
      };
      interceptDeepSeekRequest(
        native.connection.agent,
        methods.agent.session.close,
        async (input, close) => {
          const result = await close(input);
          setTimeout(
            () =>
              deliver(
                child,
                JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId,
                    update: { sessionUpdate: 'usage_update', used: 1 },
                  },
                })
              ),
            5
          );
          return result;
        }
      );
      const nativeStop = native.host.stop.bind(native.host);
      native.host.stop = async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return nativeStop(options);
      };
      const result = await (await session.startTurn(turn(roots, inference, 'empty', [], 'failed')))
        .settled;
      expect(result.diagnostics?.failureCause).toBe(
        'DeepSeek model returned a completed response with no content.'
      );
      expect(result.diagnostics?.cleanup).toBe('host stopped; native close unproved');
      expect(session.childState()).toBe('absent');
      await expect(session.close()).rejects.toThrow('DeepSeek close did not drain.');
    },
    LIVE
  );

  it(
    'rejects settlement when a lost prompt and process stop are both unproved',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'drop', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const child = spawnedNativeChild();
      const signalFailure = vi.spyOn(child, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('fixture signal refusal'), { code: 'EPERM' });
      });
      try {
        child.stdout.emit(
          'data',
          Buffer.from(
            `${JSON.stringify({
              error: { code: -32603, message: 'prompt failed' },
              id: observedPromptId(child),
              jsonrpc: '2.0',
            })}\n`
          )
        );
        await expect(active.settled).rejects.toThrow(/runtime is unavailable/);
        expect(session.childState()).toBe('running');
        expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
        expect(signalFailure).toHaveBeenCalledWith('SIGTERM');
      } finally {
        signalFailure.mockRestore();
        await session.close().catch(() => undefined);
      }
    },
    LIVE
  );

  it(
    'fails a prompt on a malformed stdout frame before the SDK can discard it',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'bad-frame', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      nativeStdout(spawnedNativeChild(), Buffer.from('{broken-json\n'));
      const outcome = await Promise.race([
        active.settled,
        new Promise<string>((resolve) => setTimeout(() => resolve('unsettled'), NATIVE_STOP_MS)),
      ]);
      expect(outcome).toMatchObject({
        assistantText: null,
        status: 'failed',
        stopReason: 'host_ended',
      });
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'fails an unknown core stop reason in a correlated prompt response',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'unknown-core', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      deliver(
        spawnedNativeChild(),
        JSON.stringify({
          id: observedPromptId(spawnedNativeChild()),
          jsonrpc: '2.0',
          result: { stopReason: 'future-required' },
        })
      );
      expect(await active.settled).toMatchObject({
        assistantText: null,
        status: 'failed',
        stopReason: 'host_ended',
      });
      expect(session.childState()).toBe('absent');
      await expect(session.close()).rejects.toThrow('DeepSeek close did not drain.');
    },
    LIVE
  );

  it(
    'fails contradictory terminal responses for one prompt before publication',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'contradict', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      nativeStdout(
        spawnedNativeChild(),
        Buffer.from(
          [
            JSON.stringify({
              id: observedPromptId(spawnedNativeChild()),
              jsonrpc: '2.0',
              result: { stopReason: 'end_turn' },
            }),
            JSON.stringify({
              id: observedPromptId(spawnedNativeChild()),
              jsonrpc: '2.0',
              result: { stopReason: 'max_tokens' },
            }),
            '',
          ].join('\n')
        )
      );
      expect(await active.settled).toMatchObject({
        assistantText: null,
        status: 'failed',
        stopReason: 'host_ended',
      });
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'fences a duplicate prompt terminal that arrives after publication',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'duplicate', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      deliver(
        spawnedNativeChild(),
        JSON.stringify({
          id: observedPromptId(spawnedNativeChild()),
          jsonrpc: '2.0',
          result: { stopReason: 'end_turn' },
        })
      );
      expect(await active.settled).toMatchObject({ status: 'completed' });
      deliver(
        spawnedNativeChild(),
        JSON.stringify({
          id: observedPromptId(spawnedNativeChild()),
          jsonrpc: '2.0',
          result: { stopReason: 'end_turn' },
        })
      );
      await waitFor(() => session.childState() === 'absent');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
      await expect(
        session.startTurn(
          turn(roots, inference, 'later', [], 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')
        )
      ).rejects.toThrow();
    },
    LIVE
  );

  it(
    'flushes a split UTF-8 tail at stdout end and refuses its invalid frame',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'tail', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const child = spawnedNativeChild();
      const internals = session as unknown as {
        outbound: import('node:stream').PassThrough;
      };
      const forwarded: string[] = [];
      internals.outbound.on('data', (chunk: Buffer) => forwarded.push(chunk.toString('utf8')));
      const valid = Buffer.from(
        JSON.stringify({
          id: observedPromptId(child),
          jsonrpc: '2.0',
          result: { stopReason: 'end_turn' },
        })
      );
      child.stdout.emit('data', Buffer.concat([valid, Buffer.from([0xe2])]));
      child.stdout.emit('data', Buffer.from([0x82]));
      child.stdout.emit('end');
      const outcome = await Promise.race([
        active.settled,
        new Promise<string>((resolve) => setTimeout(() => resolve('unsettled'), NATIVE_STOP_MS)),
      ]);
      expect(forwarded.join('')).not.toContain('end_turn');
      expect(outcome).toMatchObject({
        assistantText: null,
        status: 'failed',
        stopReason: 'host_ended',
      });
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'rejects close after native persistence flush fails and shares the rejection',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'done' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (
        await session.startTurn(
          turn(roots, inference, 'first', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      const internals = session as unknown as { connection: ClientConnection };
      interceptDeepSeekRequest(
        internals.connection.agent,
        methods.agent.session.close,
        async () => {
          throw new Error('flush failure');
        }
      );
      const closing = session.close();
      expect(session.close()).toBe(closing);
      await expect(closing).rejects.toThrow(/did not drain/);
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'rejects a native session-not-found close response without claiming persistence drain',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'retain' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (await session.startTurn(turn(roots, inference, 'retain', [], 'close-not-found')))
        .settled;
      const native = session as unknown as {
        captureRequestIds(chunk: Buffer): void;
        admitNativeLine(line: string): void;
      };
      const capture = native.captureRequestIds.bind(native);
      const admit = native.admitNativeLine.bind(native);
      let requestPrefix = '';
      let closeRequestId: number | null = null;
      let nativeCloseErrorObserved = false;
      native.captureRequestIds = (chunk) => {
        capture(chunk);
        requestPrefix += chunk.toString('utf8');
        let newline = requestPrefix.indexOf('\n');
        while (newline >= 0) {
          const request = JSON.parse(requestPrefix.slice(0, newline));
          requestPrefix = requestPrefix.slice(newline + 1);
          if (request.method === methods.agent.session.close && typeof request.id === 'number')
            closeRequestId = request.id;
          newline = requestPrefix.indexOf('\n');
        }
      };
      native.admitNativeLine = (line) => {
        const response = JSON.parse(line);
        if (closeRequestId !== null && response.id === closeRequestId && 'result' in response) {
          nativeCloseErrorObserved = true;
          // Session Operations requires acknowledged close/flush; SDK idempotency is no proof.
          admit(
            JSON.stringify({
              jsonrpc: '2.0',
              id: closeRequestId,
              error: { code: -32002, message: 'Injected native session not found.' },
            })
          );
          return;
        }
        admit(line);
      };
      const closing = session.close();
      const outcome = await closing.then(
        () => 'resolved',
        () => 'rejected'
      );
      expect(nativeCloseErrorObserved).toBe(true);
      expect.soft(outcome).toBe('rejected');
      expect.soft(session.nativeEvidence?.()).toMatchObject({
        processExited: true,
        persistencePreservingClose: false,
      });
      expect(session.childState()).toBe('absent');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
      await expect(session.close()).rejects.toThrow(/did not drain/);
    },
    LIVE
  );

  it(
    'rejects close when the native flush request times out',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'done' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (
        await session.startTurn(
          turn(roots, inference, 'first', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      const internals = session as unknown as { connection: ClientConnection };
      interceptDeepSeekRequest(
        internals.connection.agent,
        methods.agent.session.close,
        async () => new Promise(() => undefined)
      );
      const closing = session.close();
      expect(session.close()).toBe(closing);
      await expect(closing).rejects.toThrow(/did not drain/);
      expect(session.childState()).toBe('absent');
    },
    LIVE
  );

  it(
    'bounds an interrupt whose cancel response and prompt never arrive',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'hang', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      await waitFor(() => inference.requests.length > 0);
      const internals = session as unknown as { connection: ClientConnection };
      const notify = internals.connection.agent.notify.bind(internals.connection.agent);
      internals.connection.agent.notify = (
        method: Parameters<typeof notify>[0],
        params: Parameters<typeof notify>[1]
      ) =>
        method === methods.agent.session.cancel
          ? new Promise<void>(() => undefined)
          : notify(method, params);
      const interruptBoundMs = LIFECYCLE_DEFAULTS.nativeStopMs + INTERRUPT_SCHEDULING_MARGIN_MS;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const interruptStarted = performance.now();
      try {
        // Bound interruption and settlement together, independently of cold native setup.
        const result = await Promise.race([
          active.interrupt().then(() => active.settled),
          new Promise<never>((_resolve, reject) => {
            watchdog = setTimeout(
              () => reject(new Error('DeepSeek interrupt did not settle within its test bound.')),
              interruptBoundMs
            );
          }),
        ]);
        expect(performance.now() - interruptStarted).toBeLessThan(interruptBoundMs);
        expect(['interrupted', 'failed']).toContain(result.status);
        expect(session.childState()).toBe('absent');
      } finally {
        clearTimeout(watchdog);
      }
    },
    LIVE
  );

  it(
    'keeps multibyte text across every stdout byte split',
    async () => {
      for (const split of [1, 2]) {
        const inference = await startSyntheticInference(() => ({ hang: true }));
        closers.push(() => inference.close());
        const roots = tempRoots();
        const session = await open(roots, inference, null);
        const active = await session.startTurn(
          turn(roots, inference, 'utf8', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        );
        await waitFor(() => inference.requests.length > 0);
        const sessionId = await nativeSessionId(session);
        const child = spawnedNativeChild();
        const bytes = Buffer.from(
          `${textChunk(sessionId, 'before')}\n${textChunk(sessionId, '€')}\n`
        );
        const euro = bytes.indexOf(Buffer.from('€'));
        nativeStdout(child, bytes.subarray(0, euro + split));
        nativeStdout(child, bytes.subarray(euro + split));
        deliver(
          child,
          JSON.stringify({
            id: observedPromptId(spawnedNativeChild()),
            jsonrpc: '2.0',
            result: { stopReason: 'end_turn' },
          })
        );
        expect(await active.settled).toMatchObject({
          assistantText: 'before€',
          status: 'completed',
        });
      }
    },
    LIVE
  );

  it(
    'records allow_once from permission requests delivered through the SDK without leaking option ids',
    async () => {
      const inference = await startSyntheticInference(() => ({ hang: true }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const logged: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        logged.push(
          args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
        );
      };
      try {
        const active = await session.startTurn(
          turn(roots, inference, 'perm', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        );
        await waitFor(() => inference.requests.length > 0);
        const sessionId = await nativeSessionId(session);
        const child = spawnedNativeChild();
        const response = (id: number) =>
          observedNativeFrames(child).find(
            (frame): frame is { result: unknown } =>
              typeof frame === 'object' &&
              frame !== null &&
              'id' in frame &&
              frame.id === id &&
              'result' in frame
          );
        deliver(
          child,
          JSON.stringify({
            id: 77,
            jsonrpc: '2.0',
            method: 'session/request_permission',
            params: {
              options: [
                { kind: 'allow_once', name: 'Allow', optionId: INFERENCE },
                { kind: 'reject_once', name: 'Reject', optionId: 'reject-once' },
              ],
              sessionId,
              toolCall: { toolCallId: 'call-perm', title: 'read' },
            },
          })
        );
        await waitFor(() => response(77) !== undefined);
        expect(response(77)?.result).toEqual({
          outcome: { outcome: 'selected', optionId: INFERENCE },
        });
        deliver(
          child,
          JSON.stringify({
            id: 78,
            jsonrpc: '2.0',
            method: 'session/request_permission',
            params: {
              options: [{ kind: 'allow_once', name: 'Allow', optionId: 'x'.repeat(20_000) }],
              sessionId,
              toolCall: { toolCallId: 'call-oversize', title: 'read' },
            },
          })
        );
        await waitFor(() => response(78) !== undefined);
        expect(response(78)?.result).toEqual({
          outcome: { outcome: 'selected', optionId: 'x'.repeat(20_000) },
        });
        await active.interrupt();
        const result = await active.settled;
        expect(result.diagnostics?.permission).toBe('allow_once');
        expect(JSON.stringify(result.diagnostics ?? {})).not.toContain(INFERENCE);
        expect(JSON.stringify(result.diagnostics ?? {})).not.toContain('reject-once');
        expect(JSON.stringify(result.diagnostics ?? {})).not.toContain('xxxx');
        expect(logged.join('\n')).not.toContain(sessionId);
      } finally {
        console.error = original;
      }
    },
    LIVE
  );

  it(
    'reports compaction when the runtime sends compaction updates',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'kept' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const active = await session.startTurn(
        turn(roots, inference, 'compact', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
      );
      const sessionId = await nativeSessionId(session);
      deliver(
        spawnedNativeChild(),
        sessionUpdate(sessionId, 'compaction_update', {
          compactionId: 'compact-1',
          status: 'in_progress',
        })
      );
      deliver(
        spawnedNativeChild(),
        sessionUpdate(sessionId, 'compaction_summary_chunk', {
          compactionId: 'compact-1',
          content: { text: 'summary', type: 'text' },
        })
      );
      const result = await active.settled;
      expect(result).toMatchObject({ assistantText: 'kept', status: 'completed' });
      expect(result.diagnostics?.compaction).toBe('observed');
    },
    LIVE
  );

  it(
    'resumes a session created before any prompt after the process is killed',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'should-not-run' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const sessionId = await resumeBeforePrompt(roots, inference.url);
      expect(inference.requests).toHaveLength(0);
      expect(sessionId.length).toBeGreaterThan(0);
    },
    LIVE
  );

  it(
    'does not read the operator home while the runtime is redirected',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'home' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const ambient = mkdtempSync(join(tmpdir(), 'deepseek-ambient-'));
      const canary = 'ambient-home-canary-deepseek-w5';
      writeFileSync(join(ambient, '.env'), `SECRET=${canary}\n`);
      writeFileSync(join(ambient, 'canary.txt'), canary);
      writeFileSync(join(ambient, 'AGENTS.md'), `OPERATOR_HOME_RULE ${canary}\n`);
      mkdirSync(join(ambient, '.dsh'), { recursive: true });
      writeFileSync(join(ambient, '.dsh', 'AGENTS.md'), `OPERATOR_DSH_RULE ${canary}\n`);
      writeFileSync(join(roots.work, '.env'), 'ws_00000000-0000-719d-988d-9bd24340c63b\n');
      closers.push(async () => {
        rmSync(ambient, { force: true, recursive: true });
      });
      const input: WorkerResidentOpenInput = {
        launchId: 'launch_00000000-0000-7e7a-b29f-2cee4a8b27eb',
        controlRoot: roots.control,
        environment: {
          ACP_CLIENT_MODULE: '/tmp/not-the-production-client',
          HOME: ambient,
          ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          TMPDIR: tmpdir(),
        },
        loopback: {
          capabilityBaseUrl: 'http://127.0.0.1:9',
          capabilityCredential: CAPABILITY,
          inferenceBaseUrl: inference.url,
          inferenceCredential: INFERENCE,
        },
        resumeReference: null,
        stateRoot: roots.state,
      };
      const hostEnv = deepseekHostEnvironment(input);
      expect(hostEnv.HOME).not.toBe(ambient);
      expect(hostEnv.HOME?.startsWith(roots.state)).toBe(true);
      expect(hostEnv.DSH_HOME?.startsWith(roots.state)).toBe(true);
      const session = await deepseekResidentAdapter.openSession(input);
      sessions.push(session);
      await (
        await session.startTurn(
          turn(roots, inference, 'home', [], 'tu_00000000-0000-7e49-8268-e35715b55d0c')
        )
      ).settled;
      if (process.platform === 'linux') {
        const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
        const procEnv = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
        expect(procEnv).toContain(`HOME=${hostEnv.HOME}`);
        expect(procEnv).not.toContain(`HOME=${ambient}`);
      }
      expect(JSON.stringify(inference.requests)).not.toContain(canary);
      expect(treeHas(roots.state, canary)).toBe(false);
      expect(treeHas(roots.control, canary)).toBe(false);
    },
    LIVE
  );

  it(
    'selects different admitted models on one host without MCP remount and keeps descriptors',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'catalog-response' }));
      const mcp = await startSyntheticMcp({ alpha: 'alpha_tool' });
      closers.push(
        () => inference.close(),
        () => mcp.close()
      );
      const roots = tempRoots();
      const session = await open(roots, inference, null, mcp);
      const a = catalogRoute('catalog-a', 32_768, 1_024);
      const b = catalogRoute('catalog-b', 65_536, 2_048, ['text', 'image']);
      const first = catalogTurn(roots, inference, [a, b], b, 'CATALOGSEED', ['alpha']);
      expect(await (await session.startTurn(first)).settled).toMatchObject({ status: 'completed' });
      const handle = await session.nativeHandle();
      const pid = readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8');
      const calls = trackCatalogCalls(session);
      const mcpCount = mcp.requests.length;
      const second = catalogTurn(roots, inference, [b, a], a, 'catalog-second', ['alpha']);
      expect(await (await session.startTurn(second)).settled).toMatchObject({
        status: 'completed',
      });
      expect(inference.requests.map((request) => request.body.model)).toEqual([
        'catalog-b',
        'catalog-a',
      ]);
      expect(requestTexts(inference.requests[1] as CapturedInference).join('\n')).toContain(
        'CATALOGSEED'
      );
      expect(await session.nativeHandle()).toEqual(handle);
      expect(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8')).toBe(pid);
      expect(calls.map((call) => call.method)).toEqual(['setSessionConfigOption', 'prompt']);
      expect(calls[0]?.params).toMatchObject({
        configId: 'model',
        value: JSON.stringify(['openkit-loopback', 'catalog-a']),
      });
      expect(
        mcp.requests.length,
        JSON.stringify(mcp.requests.map((request) => request.method))
      ).toBe(mcpCount);
      const patch = readFileSync(join(roots.control, 'deepseek-loopback.patch.yml'), 'utf8');
      const models = JSON.parse(patch)
        .at(-1)
        .insert.find((row: { id: string }) => row.id === 'llm-pi-ai').config.providers[
        'openkit-loopback'
      ].models;
      expect(models).toEqual([
        {
          id: 'catalog-a',
          name: 'catalog-a',
          contextWindow: 32_768,
          maxTokens: 1_024,
          input: ['text'],
          reasoningEfforts: false,
        },
        {
          id: 'catalog-b',
          name: 'catalog-b',
          contextWindow: 65_536,
          maxTokens: 2_048,
          input: ['text', 'image'],
          reasoningEfforts: false,
        },
      ]);
      const retained = readFileSync(join(roots.state, 'openkit-deepseek-binding.json'), 'utf8');
      expect(retained).not.toContain(INFERENCE);
      expect(retained).not.toContain(CAPABILITY);
      expect(JSON.parse(retained).models).toHaveLength(2);
    },
    LIVE
  );

  it.each(['missing', 'empty'])(
    'rejects a %s admitted set before initial native work',
    async (kind) => {
      const inference = await startSyntheticInference(() => ({ text: 'must-not-run' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const a = catalogRoute('catalog-a', 32_768, 1_024);
      const input = catalogTurn(roots, inference, [a], a, 'refused');
      const candidate = {
        ...input,
        allowedLlmRoutes:
          kind === 'empty'
            ? []
            : (undefined as unknown as WorkerResidentTurnInput['allowedLlmRoutes']),
      };
      await expect(session.startTurn(candidate)).rejects.toThrow();
      expect(session.childState()).toBe('absent');
      expect(existsSync(join(roots.control, 'deepseek-host.pid'))).toBe(false);
      expect(inference.requests).toHaveLength(0);
    },
    LIVE
  );

  it(
    'refuses changed admitted catalogs and mismatched preference before any native call',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'kept' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const a = catalogRoute('catalog-a', 32_768, 1_024);
      const b = catalogRoute('catalog-b', 65_536, 2_048);
      await (await session.startTurn(catalogTurn(roots, inference, [a, b], a, 'seed'))).settled;
      const calls = trackCatalogCalls(session);
      const input = catalogTurn(roots, inference, [a, b], a, 'refused');
      const changedB = { ...b, modelParameters: { ...b.modelParameters!, contextWindow: 70_000 } };
      const invalid: WorkerResidentTurnInput[] = [
        { ...input, allowedLlmRoutes: [a] },
        { ...input, allowedLlmRoutes: [a, changedB] },
        { ...input, llmRoute: { ...a, providerInstanceId: 'wrong-provider' } },
        { ...input, llmRoute: catalogRoute('unadmitted', 32_768, 1_024) },
        { ...input, allowedLlmRoutes: [] },
        {
          ...input,
          allowedLlmRoutes: undefined as unknown as WorkerResidentTurnInput['allowedLlmRoutes'],
        },
      ];
      for (const candidate of invalid) {
        await expect(session.startTurn(candidate)).rejects.toThrow();
        expect(calls).toEqual([]);
        expect(inference.requests).toHaveLength(1);
        expect(session.childState()).toBe('running');
      }
      expect(
        await (await session.startTurn(catalogTurn(roots, inference, [b, a], b, 'usable'))).settled
      ).toMatchObject({ status: 'completed' });
      expect(inference.requests.at(-1)?.body.model).toBe('catalog-b');
    },
    LIVE
  );

  it.each(['modality', 'bounds', 'endpoint', 'model-id', 'duplicate'])(
    'rejects an unsupported nonpreferred admitted member: %s',
    async (kind) => {
      const inference = await startSyntheticInference(() => ({ text: 'must-not-run' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const a = catalogRoute('catalog-a', 32_768, 1_024);
      let b = catalogRoute('catalog-b', 65_536, 2_048);
      if (kind === 'modality')
        b = { ...b, modelParameters: { ...b.modelParameters!, inputModalities: ['audio'] } };
      if (kind === 'bounds')
        b = { ...b, modelParameters: { ...b.modelParameters!, maxOutputTokens: 0 } };
      if (kind === 'endpoint')
        b = {
          ...b,
          endpoint: { kind: 'provider-compatible', upstream: { kind: 'direct-provider' } },
        };
      if (kind === 'model-id') b = { ...b, model: 'invalid model id' };
      if (kind === 'duplicate') b = { ...b, model: a.model };
      await expect(
        session.startTurn(catalogTurn(roots, inference, [a, b], a, 'refused'))
      ).rejects.toThrow();
      expect(inference.requests).toHaveLength(0);
      expect(session.childState()).toBe('absent');
      expect(existsSync(join(roots.control, 'deepseek-host.pid'))).toBe(false);
    },
    LIVE
  );

  it.each(['old-data', 'deferred-eof', 'old-error-close', 'old-stderr', 'old-request-prefix'])(
    'isolates replaced host generation: %s',
    async (mode) => {
      type Host = import('node:child_process').ChildProcessWithoutNullStreams;
      let oldChild: Host;
      let successor: WorkerResidentSession;
      let deferredEnd: (() => void) | undefined;
      let endCount = 0;
      let callbackObservation: unknown[] = [];
      let oldRequests: import('node:stream').Readable | undefined;
      const inference = await startSyntheticInference((_request, index) => {
        if (index === 1) return { text: 'seed' };
        const session = successor as unknown as { stderr: Buffer };
        if (mode === 'old-data')
          oldChild.stdout.emit('data', Buffer.from(`${textChunk(sessionId, 'OLD-GENERATION-')}\n`));
        if (mode === 'deferred-eof') {
          callbackObservation = [endCount];
          const current = spawnedNativeChild();
          current.stdout.emit('data', Buffer.from('{"jsonrpc":'));
          deferredEnd!();
          current.stdout.emit(
            'data',
            Buffer.from('"2.0","method":"future/notification","params":{}}\n')
          );
        }
        if (mode === 'old-error-close') {
          oldChild.stdout.emit('error', new Error('old pipe'));
          oldChild.stdout.emit('close');
        }
        if (mode === 'old-stderr') {
          const before = Buffer.from(session.stderr);
          oldChild.stderr.emit('data', Buffer.from('OLD-GENERATION-DIAGNOSTIC'));
          callbackObservation = [before, Buffer.from(session.stderr)];
        }
        if (mode === 'old-request-prefix') {
          if (!oldRequests) throw new Error('Expected retired request transport.');
          oldRequests!.emit(
            'data',
            Buffer.from('{"jsonrpc":"2.0","id":987654,"method":"session/prompt","params":{}}\n')
          );
        }
        return { text: 'fresh' };
      });
      closers.push(() => inference.close());
      const roots = tempRoots();
      const first = await open(roots, inference, null);
      await (await first.startTurn(turn(roots, inference, 'GENERATIONCONTEXT', [], 'generation-1')))
        .settled;
      const handle = await first.nativeHandle();
      if (handle.state !== 'ready') throw new Error('Expected ready native reference.');
      const sessionId = new TextDecoder().decode(handle.reference);
      await first.close();
      successor = await open(roots, inference, handle.reference);
      oldChild = spawnedNativeChild();
      oldChild.stdin.on('unpipe', (source) => {
        oldRequests = source;
      });
      if (mode === 'deferred-eof') {
        const emit = oldChild.stdout.emit.bind(oldChild.stdout);
        oldChild.stdout.emit = (event: string | symbol, ...args: unknown[]) => {
          if (event === 'end') {
            endCount++;
            deferredEnd = () => {
              emit(event, ...args);
            };
            return true;
          }
          return emit(event, ...args);
        };
      }
      let exited = false;
      void successor.exited.then(() => {
        exited = true;
      });
      const skillRoot = join(roots.other, 'generation-skill');
      mkdirSync(skillRoot);
      writeFileSync(
        join(skillRoot, 'SKILL.md'),
        '---\nname: generation-skill\ndescription: Replacement qualification.\n---\nUse this skill.\n'
      );
      const active = await successor.startTurn({
        ...turn(roots, inference, 'fresh-turn', [], 'generation-2'),
        skillTargetPaths: [{ id: 'generation-skill', targetPath: skillRoot }],
      });
      const current = spawnedNativeChild();
      expect(current.pid).not.toBe(oldChild.pid);
      expect(await active.settled).toMatchObject({
        assistantText: 'fresh',
        status: 'completed',
        stopReason: 'end_turn',
      });
      expect(await successor.nativeHandle()).toEqual(handle);
      expect(successor.childState()).toBe('running');
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'GENERATIONCONTEXT'
      );
      expect(exited).toBe(false);
      if (mode === 'deferred-eof') expect(callbackObservation).toEqual([1]);
      if (mode === 'old-stderr') expect(callbackObservation[1]).toEqual(callbackObservation[0]);
      await expect(successor.close()).resolves.toBeUndefined();
      expect(exited).toBe(false);
      if (mode === 'deferred-eof') expect(endCount).toBe(1);
    },
    LIVE
  );

  it.each(['retained'])(
    'reproves an admitted successor without Skills or MCP when predecessor model is %s',
    async (membership) => {
      const inference = await startSyntheticInference(() => ({ text: 'isolated-successor' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const a = catalogRoute('isolated-a', 32_768, 1_024);
      const b = catalogRoute('isolated-b', 65_536, 2_048);
      const predecessor = await open(roots, inference, null);
      await (await predecessor.startTurn(catalogTurn(roots, inference, [a], a, 'ISOLATEDCONTEXT')))
        .settled;
      const handle = await predecessor.nativeHandle();
      if (handle.state !== 'ready') throw new Error('Expected ready predecessor.');
      await predecessor.close();
      const successor = await open(roots, inference, handle.reference);
      expect(await successor.nativeHandle()).toEqual(handle);
      const next = catalogTurn(
        roots,
        inference,
        membership === 'retained' ? [a, b] : [b],
        b,
        'successor'
      );
      expect(await (await successor.startTurn(next)).settled).toMatchObject({
        status: 'completed',
      });
      expect(await successor.nativeHandle()).toEqual(handle);
      expect(inference.requests.at(-1)?.body.model).toBe('isolated-b');
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'ISOLATEDCONTEXT'
      );
    },
    LIVE
  );

  it.each(['catalog-only', 'catalog-and-skills-mcp'])(
    'explicitly refuses a removed recorded model successor: %s',
    async (mode) => {
      const inference = await startSyntheticInference(() => ({ text: 'retained-response' }));
      const mcp = await startSyntheticMcp({ alpha: 'alpha_tool', beta: 'beta_tool' });
      closers.push(
        () => inference.close(),
        () => mcp.close()
      );
      const roots = tempRoots();
      const a = catalogRoute('recorded-a', 32_768, 1_024);
      const b = catalogRoute('successor-b', 65_536, 2_048);
      const first = await open(roots, inference, null, mcp);
      // Startup metadata says B, but the latest logged Turn uses A; it cannot predict resume selection.
      await (await first.startTurn(catalogTurn(roots, inference, [a, b], b, 'STARTUP-B'))).settled;
      await (await first.startTurn(catalogTurn(roots, inference, [a, b], a, 'RETAINED-A-CONTEXT')))
        .settled;
      const handle = await first.nativeHandle();
      if (handle.state !== 'ready') throw new Error('Expected ready predecessor.');
      await first.close();
      const successor = await open(roots, inference, handle.reference, mcp);
      expect(await successor.nativeHandle()).toEqual(handle);
      const retained = snapshotRetainedBytes(roots.state);
      const count = inference.requests.length;
      const calls = trackCatalogCalls(successor);
      const skillRoot = join(roots.other, 'removed-model-skill');
      mkdirSync(skillRoot);
      writeFileSync(
        join(skillRoot, 'SKILL.md'),
        '---\nname: removed-model-skill\ndescription: Failed successor qualification.\n---\nUse this skill.\n'
      );
      const next = {
        ...catalogTurn(
          roots,
          inference,
          [b],
          b,
          'must-not-prompt',
          mode === 'catalog-only' ? [] : ['beta']
        ),
        skillTargetPaths:
          mode === 'catalog-only' ? [] : [{ id: 'removed-model-skill', targetPath: skillRoot }],
      };
      await expect(successor.startTurn(next)).rejects.toMatchObject({
        harnessReasonCode: 'dependency_failed',
      });
      expect(inference.requests).toHaveLength(count);
      expect(calls.some((call) => call.method === 'prompt' || call.method === 'newSession')).toBe(
        false
      );
      expect(successor.childState()).toBe('absent');
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
      expect(snapshotRetainedBytes(roots.state)).toEqual(retained);
      const recovered = await open(roots, inference, handle.reference, mcp);
      expect(await recovered.nativeHandle()).toEqual(handle);
      expect(
        await (await recovered.startTurn(catalogTurn(roots, inference, [a, b], a, 'recover')))
          .settled
      ).toMatchObject({ status: 'completed' });
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'RETAINED-A-CONTEXT'
      );
      expect(await recovered.nativeHandle()).toEqual(handle);
      await recovered.close();
    },
    LIVE
  );

  it(
    'ends admission after confirmed stop and recovers only through a separate successor',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'retained-response' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const a = catalogRoute('recorded-a', 32_768, 1_024);
      const b = catalogRoute('successor-b', 65_536, 2_048);
      const c = catalogRoute('extra-c', 32_768, 1_024);
      const first = await open(roots, inference, null);
      await (await first.startTurn(catalogTurn(roots, inference, [a, b], a, 'STOP-RETAINED-A')))
        .settled;
      const handle = await first.nativeHandle();
      if (handle.state !== 'ready') throw new Error('Expected ready predecessor.');
      await first.close();
      const refused = await open(roots, inference, handle.reference);
      await expect(
        refused.startTurn(catalogTurn(roots, inference, [b], b, 'must-not-prompt'))
      ).rejects.toMatchObject({ harnessReasonCode: 'dependency_failed' });
      expect(refused.childState()).toBe('absent');
      expect(await refused.nativeHandle()).toEqual({ state: 'unknown' });
      const pidPath = join(roots.control, 'deepseek-host.pid');
      const pidBytes = readFileSync(pidPath);
      expect(processIsGone(Number(pidBytes.toString()))).toBe(true);
      const patchPath = join(roots.control, 'deepseek-loopback.patch.yml');
      const patchBytes = readFileSync(patchPath);
      const retained = snapshotRetainedBytes(roots.state);
      const count = inference.requests.length;
      await expect(
        refused.startTurn(catalogTurn(roots, inference, [a, b, c], a, 'after-confirmed-stop'))
      ).rejects.toThrow('DeepSeek binding has ended.');
      expect(refused.childState()).toBe('absent');
      expect(readFileSync(pidPath)).toEqual(pidBytes);
      expect(readFileSync(patchPath)).toEqual(patchBytes);
      expect(inference.requests).toHaveLength(count);
      expect(snapshotRetainedBytes(roots.state)).toEqual(retained);
      await refused.close();
      const recovered = await open(roots, inference, handle.reference);
      expect(await recovered.nativeHandle()).toEqual(handle);
      expect(
        await (await recovered.startTurn(catalogTurn(roots, inference, [a, b, c], a, 'recover')))
          .settled
      ).toMatchObject({ status: 'completed' });
      expect(requestTexts(inference.requests.at(-1) as CapturedInference).join('\n')).toContain(
        'STOP-RETAINED-A'
      );
      expect(await recovered.nativeHandle()).toEqual(handle);
      await recovered.close();
    },
    LIVE
  );

  it.each(['rejected', 'wrong-model', 'missing-option', 'unknown-type', 'unproved-stop'])(
    'refuses prompting after admitted model selection is %s',
    async (kind) => {
      const inference = await startSyntheticInference(() => ({ text: 'before-selection-failure' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const a = catalogRoute('catalog-a', 32_768, 1_024);
      const b = catalogRoute('catalog-b', 65_536, 2_048);
      const session = await open(roots, inference, null);
      await (await session.startTurn(catalogTurn(roots, inference, [a, b], a, 'seed'))).settled;
      const calls = trackCatalogCalls(session);
      const internals = session as unknown as {
        connection: ClientConnection;
        host: SupervisedProcess;
      };
      interceptDeepSeekRequest(
        internals.connection.agent,
        methods.agent.session.setConfigOption,
        async () => {
          if (kind === 'rejected' || kind === 'unproved-stop')
            throw new Error('selection rejected');
          return {
            configOptions:
              kind === 'missing-option'
                ? []
                : [
                    {
                      id: 'model',
                      name: 'model',
                      type: kind === 'unknown-type' ? 'unknown-core' : 'select',
                      currentValue: JSON.stringify([
                        'openkit-loopback',
                        kind === 'unknown-type' ? 'catalog-b' : 'wrong-model',
                      ]),
                      options: [],
                    },
                  ],
          } as unknown as AgentRequestResponsesByMethod['session/set_config_option'];
        }
      );
      const trackedHost = internals.host;
      const realStop = trackedHost.stop.bind(trackedHost);
      if (kind === 'unproved-stop') {
        trackedHost.stop = async () => ({
          stopProved: false,
          reason: 'root_alive',
          exitCode: null,
          exitSignal: null,
          gracefulExit: false,
          forcedKill: false,
          pipesDrained: false,
          survivorPids: [trackedHost.pid],
        });
      }
      try {
        const pending = session.startTurn(
          catalogTurn(roots, inference, [a, b], b, 'must-not-prompt')
        );
        if (kind === 'unproved-stop') {
          const fenced = await pending;
          await expect(fenced.settled).rejects.toThrow();
          expect(session.childState()).toBe('running');
          await expect(session.close()).rejects.toThrow();
        } else {
          await expect(pending).rejects.toThrow();
          expect(session.childState()).toBe('absent');
          if (kind !== 'rejected') await expect(session.close()).rejects.toThrow();
        }
        expect(calls.some((call) => call.method === 'prompt')).toBe(false);
        expect(inference.requests).toHaveLength(1);
      } finally {
        trackedHost.stop = realStop;
        await realStop({ termGraceMs: 0 });
      }
    },
    LIVE
  );

  it(
    'does not publish a drain proof after native evidence is poisoned behind the close acknowledgement',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'seed' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      await (await session.startTurn(turn(roots, inference, 'seed', [], 'seed'))).settled;
      const child = spawnedNativeChild();
      const native = session as unknown as { connection: ClientConnection };
      let nativeClosed = false;
      interceptDeepSeekRequest(
        native.connection.agent,
        methods.agent.session.close,
        async (input, close) => {
          const result = await close(input);
          nativeClosed = true;
          nativeStdout(child, Buffer.from('{"broken":true}\n'));
          return result;
        }
      );
      await expect(session.close()).rejects.toThrow('DeepSeek close did not drain.');
      expect(nativeClosed).toBe(true);
      expect(session.childState()).toBe('absent');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    },
    LIVE
  );

  it(
    'does not certify a client RequestError without an observed native resume error response',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'seed' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const a = catalogRoute('catalog-a', 32_768, 1_024);
      const b = catalogRoute('catalog-b', 65_536, 2_048);
      const first = await open(roots, inference, null);
      await (await first.startTurn(catalogTurn(roots, inference, [a], a, 'seed'))).settled;
      const handle = await first.nativeHandle();
      await first.close();
      const resumed = await open(roots, inference, (handle as { reference: Uint8Array }).reference);
      const native = resumed as unknown as {
        connection: ClientConnection;
        spawnHost(record: unknown): Promise<void>;
      };
      const spawn = native.spawnHost.bind(resumed);
      let clientFailed = false;
      native.spawnHost = async (record) => {
        await spawn(record);
        interceptDeepSeekRequest(
          native.connection.agent,
          methods.agent.session.resume,
          async () => {
            clientFailed = true;
            throw new RequestError(-32603, 'Injected client failure without a native response.');
          }
        );
      };
      await expect(
        resumed.startTurn(catalogTurn(roots, inference, [a, b], a, 'must-not-prompt'))
      ).rejects.toThrow();
      expect(clientFailed).toBe(true);
      expect(inference.requests).toHaveLength(1);
      expect(resumed.childState()).toBe('absent');
      expect(await resumed.nativeHandle()).toEqual({ state: 'unknown' });
      await expect(resumed.close()).rejects.toThrow('DeepSeek close did not drain.');
    },
    LIVE
  );

  it(
    'retains failed close when a real successor resume acknowledgement is missing',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'seed' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const a = catalogRoute('catalog-a', 32_768, 1_024);
      const b = catalogRoute('catalog-b', 65_536, 2_048);
      const first = await open(roots, inference, null);
      await (await first.startTurn(catalogTurn(roots, inference, [a], a, 'seed'))).settled;
      const handle = await first.nativeHandle();
      await first.close();
      const resumed = await open(roots, inference, (handle as { reference: Uint8Array }).reference);
      const calls = withholdDeepSeekResumeAcknowledgement(resumed);
      await expect(
        resumed.startTurn(catalogTurn(roots, inference, [a, b], a, 'must-not-prompt'))
      ).rejects.toThrow();
      expect(calls).toEqual(['resumeAcknowledgement']);
      expect(inference.requests).toHaveLength(1);
      expect(resumed.childState()).toBe('absent');
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      expect(processIsGone(pid)).toBe(true);
      expect(await resumed.nativeHandle()).toEqual({ state: 'unknown' });
      await expect(resumed.close()).rejects.toThrow('DeepSeek close did not drain.');
    },
    LIVE
  );

  it.each(['identity', 'identity-type', 'model'] as const)(
    'records unknown native evidence and rejected close for invalid creation result: %s',
    async (kind) => {
      const inference = await startSyntheticInference(() => ({ text: 'must-not-run' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const native = session as unknown as {
        connection: ClientConnection;
        spawnHost(record: unknown): Promise<void>;
      };
      const spawn = native.spawnHost.bind(session);
      let nativeCreated = false;
      native.spawnHost = async (record) => {
        await spawn(record);
        interceptDeepSeekRequest(
          native.connection.agent,
          methods.agent.session.new,
          async (input, create) => {
            const result = await create(input);
            nativeCreated = true;
            return {
              ...result,
              ...(kind === 'identity'
                ? { sessionId: '' }
                : kind === 'identity-type'
                  ? { sessionId: 123 }
                  : { configOptions: [] }),
            } as unknown as AgentRequestResponsesByMethod['session/new'];
          }
        );
      };
      await expect(
        session.startTurn(turn(roots, inference, 'must-not-prompt', [], 'invalid'))
      ).rejects.toThrow();
      expect(nativeCreated).toBe(true);
      expect(existsSync(join(roots.state, 'openkit-deepseek-binding.json'))).toBe(false);
      expect(inference.requests).toHaveLength(0);
      expect(session.childState()).toBe('absent');
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      expect(processIsGone(pid)).toBe(true);
      const handle = await session.nativeHandle();
      const close = session.close();
      const outcome = await close.then(
        () => 'resolved',
        () => 'rejected'
      );
      expect({ handle, outcome }).toEqual({ handle: { state: 'unknown' }, outcome: 'rejected' });
      await expect(session.close()).rejects.toThrow('DeepSeek close did not drain.');
    },
    LIVE
  );

  it(
    'retains failed close for invalid native evidence before the first session id',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'must-not-run' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const session = await open(roots, inference, null);
      const internals = session as unknown as {
        connection: ClientConnection;
        spawnHost(record: unknown): Promise<void>;
      };
      const spawn = internals.spawnHost.bind(session);
      let requestedCreation = false;
      internals.spawnHost = async (record) => {
        await spawn(record);
        const child = spawnedNativeChild();
        interceptDeepSeekRequest(
          internals.connection.agent,
          methods.agent.session.new,
          (input, create) => {
            requestedCreation = true;
            const pending = create(input);
            nativeStdout(child, Buffer.from('{"broken":true}\n'));
            return pending;
          }
        );
      };
      await expect(
        session.startTurn(turn(roots, inference, 'must-not-prompt', [], 'invalid'))
      ).rejects.toThrow();
      expect(requestedCreation).toBe(true);
      expect(inference.requests).toHaveLength(0);
      expect(session.childState()).toBe('absent');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
      await expect(session.close()).rejects.toThrow('DeepSeek close did not drain.');
    },
    LIVE
  );

  it(
    'retains failed close for invalid model evidence during successor reproof',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'seed' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const a = catalogRoute('catalog-a', 32_768, 1_024);
      const b = catalogRoute('catalog-b', 65_536, 2_048);
      const first = await open(roots, inference, null);
      await (await first.startTurn(catalogTurn(roots, inference, [a], a, 'seed'))).settled;
      const handle = await first.nativeHandle();
      await first.close();
      const resumed = await open(roots, inference, (handle as { reference: Uint8Array }).reference);
      const internals = resumed as unknown as {
        connection: ClientConnection;
        spawnHost(record: unknown): Promise<void>;
      };
      const spawn = internals.spawnHost.bind(resumed);
      let provedNativeResume = false;
      internals.spawnHost = async (record) => {
        await spawn(record);
        interceptDeepSeekRequest(
          internals.connection.agent,
          methods.agent.session.resume,
          async (input, resume) => {
            const result = await resume(input);
            provedNativeResume = true;
            return { ...result, configOptions: [] };
          }
        );
      };
      await expect(
        resumed.startTurn(catalogTurn(roots, inference, [a, b], a, 'must-not-prompt'))
      ).rejects.toThrow();
      expect(provedNativeResume).toBe(true);
      expect(inference.requests).toHaveLength(1);
      expect(resumed.childState()).toBe('absent');
      expect(await resumed.nativeHandle()).toEqual({ state: 'unknown' });
      await expect(resumed.close()).rejects.toThrow('DeepSeek close did not drain.');
    },
    LIVE
  );

  it.each(['channel-loss', 'close-flush'] as const)(
    'retains failed close after rejected admission: %s',
    async (kind) => {
      const inference = await startSyntheticInference(() => ({ text: 'seed' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const first = await open(roots, inference, null);
      await (await first.startTurn(turn(roots, inference, 'seed', [], 'seed'))).settled;
      const handle = await first.nativeHandle();
      await first.close();
      const resumed = await open(roots, inference, (handle as { reference: Uint8Array }).reference);
      expect(await resumed.nativeHandle()).toEqual(handle);
      const pid = Number(readFileSync(join(roots.control, 'deepseek-host.pid'), 'utf8'));
      const calls = failDeepSeekAdmission(resumed, kind);
      await expect(
        resumed.startTurn(
          turn(
            roots,
            inference,
            'must-not-prompt',
            kind === 'close-flush' ? ['alpha'] : [],
            'refused'
          )
        )
      ).rejects.toThrow();
      expect(calls).toEqual([kind === 'channel-loss' ? 'setSessionConfigOption' : 'closeSession']);
      expect(inference.requests).toHaveLength(1);
      expect(resumed.childState()).toBe('absent');
      expect(processIsGone(pid)).toBe(true);
      expect(await resumed.nativeHandle()).toEqual({ state: 'unknown' });
      const close = resumed.close();
      await expect(close).rejects.toThrow('DeepSeek close did not drain.');
      expect(resumed.close()).toBe(close);
      await expect(resumed.close()).rejects.toThrow('DeepSeek close did not drain.');
    },
    LIVE
  );

  it(
    'refuses resume metadata without the required current model catalog',
    async () => {
      const inference = await startSyntheticInference(() => ({ text: 'catalog-response' }));
      closers.push(() => inference.close());
      const roots = tempRoots();
      const a = catalogRoute('catalog-model', 32_768, 1_024);
      const first = await open(roots, inference, null);
      await (await first.startTurn(catalogTurn(roots, inference, [a], a, 'seed'))).settled;
      const handle = await first.nativeHandle();
      await first.close();
      const sidecar = join(roots.state, 'openkit-deepseek-binding.json');
      const record = JSON.parse(readFileSync(sidecar, 'utf8'));
      // Top-level descriptor fields cannot substitute for the required catalog.
      Object.assign(record, record.models[0]);
      delete record.models;
      const invalid = JSON.stringify(record);
      writeFileSync(sidecar, invalid);
      rmSync(join(roots.control, 'deepseek-host.pid'), { force: true });
      const successor = await open(
        roots,
        inference,
        (handle as { reference: Uint8Array }).reference
      );
      expect(await successor.nativeHandle()).toEqual({ state: 'unknown' });
      expect(successor.childState()).toBe('absent');
      expect(existsSync(join(roots.control, 'deepseek-host.pid'))).toBe(false);
      expect(inference.requests).toHaveLength(1);
      expect(readFileSync(sidecar, 'utf8')).toBe(invalid);
    },
    LIVE
  );
});

/** Injects one JSON-RPC line into the admitted native stream. */
function deliver(child: ChildProcessWithoutNullStreams, line: string): void {
  nativeStdout(child, Buffer.from(`${line}\n`));
}

/** Emits bytes at the concrete owned child stdout admission seam. */
function nativeStdout(child: ChildProcessWithoutNullStreams, bytes: Buffer): void {
  child.stdout.emit('data', bytes);
}

/** Reads the ready native session id. */
async function nativeSessionId(session: WorkerResidentSession): Promise<string> {
  const handle = await session.nativeHandle();
  if (handle.state !== 'ready') throw new Error('DeepSeek test expected a ready handle.');
  return new TextDecoder().decode(handle.reference);
}

/** Builds one `session/update` notification. */
function sessionUpdate(
  sessionId: string,
  name: string,
  fields: Readonly<Record<string, unknown>>
): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: name, ...fields } },
  });
}

/** Builds one text `agent_message_chunk`. */
function textChunk(sessionId: string, text: string): string {
  return sessionUpdate(sessionId, 'agent_message_chunk', {
    content: { text, type: 'text' },
  });
}

/**
 * Proves `session/new` is resumable before any prompt.
 * The process is killed after the new id is returned and a second process resumes it.
 */
async function resumeBeforePrompt(
  roots: { control: string; state: string; work: string },
  inferenceUrl: string
): Promise<string> {
  const require = createRequire(import.meta.url);
  const packageJson = require.resolve('@deepseek-ai/dsh/package.json');
  const manifest = JSON.parse(readFileSync(packageJson, 'utf8')) as {
    readonly bin?: Readonly<Record<string, string>> | string;
  };
  const relative = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.dsh;
  if (!relative) throw new Error('DeepSeek runtime is unavailable.');
  const executable = join(packageJson, '..', relative);
  const patchPath = join(roots.control, 'deepseek-loopback.patch.yml');
  writeFileSync(patchPath, probePatch(inferenceUrl), { mode: 0o600 });
  const privateHome = join(roots.state, 'private-home');
  mkdirSync(privateHome, { recursive: true });
  const env = {
    DSH_HOME: roots.state,
    DSH_PERMISSION_MODE: 'danger-full-access',
    DSH_TELEMETRY_MODE: 'DISABLED',
    HOME: privateHome,
    PATH: process.env.PATH ?? '',
    TMPDIR: tmpdir(),
  };
  const first = spawn(process.execPath, [...deepseekLaunchArgs(executable, patchPath)], {
    cwd: roots.work,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const created = await runAgent(first, async (agent) => {
    const session = await agent.request(methods.agent.session.new, {
      cwd: roots.work,
      mcpServers: [],
    });
    return session.sessionId;
  });
  if (typeof first.pid === 'number') process.kill(first.pid, 'SIGKILL');
  await onceExit(first);
  const second = spawn(process.execPath, [...deepseekLaunchArgs(executable, patchPath)], {
    cwd: roots.work,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    await runAgent(second, async (agent) => {
      await agent.request(methods.agent.session.resume, {
        cwd: roots.work,
        mcpServers: [],
        sessionId: created,
      });
      await agent.request(methods.agent.session.close, { sessionId: created });
    });
  } finally {
    if (second.exitCode === null && typeof second.pid === 'number') {
      process.kill(second.pid, 'SIGKILL');
    }
    await onceExit(second);
  }
  return created;
}

/** Initializes one ACP client and runs `body` without sending a prompt. */
async function runAgent<T>(
  child: ReturnType<typeof spawn>,
  body: (agent: ClientContext) => Promise<T>
): Promise<T> {
  if (!child.stdin || !child.stdout) throw new Error('DeepSeek runtime is unavailable.');
  const agent = client()
    .onRequest(methods.client.session.requestPermission, () => ({
      outcome: { outcome: 'cancelled' as const },
    }))
    .onNotification(methods.client.session.update, () => undefined)
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))).agent;
  await agent.request(methods.agent.initialize, {
    clientInfo: { name: 'openkit', version: '0' },
    protocolVersion: PROTOCOL_VERSION,
  });
  return body(agent);
}

/** Waits until the child has exited. */
function onceExit(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
  });
}

/** Loopback patch used by the no-prompt resume probe. */
function probePatch(inferenceUrl: string): string {
  return [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      openkit-loopback:',
    '        api: openai-completions',
    `        baseURL: ${JSON.stringify(inferenceUrl)}`,
    '        headers:',
    `          Authorization: ${JSON.stringify(`Bearer ${INFERENCE}`)}`,
    '        models:',
    '          - id: "probe-model"',
    '            name: "probe-model"',
    '            contextWindow: 128000',
    '            maxTokens: 8192',
    '            input: [text]',
    '            reasoningEfforts: false',
    '- id: acp',
    '  config:',
    '    provider: openkit-loopback',
    '    model: "probe-model"',
    '- id: skill-filesystem',
    '  config:',
    '    includeDefaultRoots: false',
    '    watch: false',
    '',
  ].join('\n');
}

/** Creates disposable control, state, and workspace directories. */
function tempRoots(): { control: string; other: string; state: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), 'deepseek-adapter-'));
  const roots = {
    control: join(root, 'control'),
    other: join(root, 'other'),
    state: join(root, 'state'),
    work: join(root, 'work'),
  };
  for (const path of Object.values(roots)) mkdirSync(path, { recursive: true });
  closers.push(async () => {
    rmSync(root, { force: true, recursive: true });
  });
  return roots;
}

/** Opens one binding against the synthetic loopback. */
async function open(
  roots: { control: string; state: string; work: string },
  inference: SyntheticInference,
  resumeReference: Uint8Array | null,
  mcp?: SyntheticMcp
): Promise<WorkerResidentSession> {
  const input: WorkerResidentOpenInput = {
    launchId: 'launch_00000000-0000-7e7a-b29f-2cee4a8b27eb',
    controlRoot: roots.control,
    environment: {
      ACP_CLIENT_MODULE: '/tmp/not-the-production-client',
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      TMPDIR: tmpdir(),
    },
    loopback: {
      capabilityBaseUrl: mcp?.url ?? 'http://127.0.0.1:9',
      capabilityCredential: CAPABILITY,
      inferenceBaseUrl: inference.url,
      inferenceCredential: INFERENCE,
    },
    resumeReference,
    stateRoot: roots.state,
  };
  const session = await deepseekResidentAdapter.openSession(input);
  sessions.push(session);
  return session;
}

/** Builds one Turn input for the probe model. */
function turn(
  roots: { work: string },
  _inference: SyntheticInference,
  text: string,
  mcpServerIds: readonly string[],
  turnId: string
): WorkerResidentTurnInput {
  const route: WorkerResidentTurnInput['llmRoute'] = {
    credentialVisibility: 'none',
    endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
    id: 'route-deepseek',
    model: 'probe-model',
    providerInstanceId: 'provider-deepseek',
  };
  return {
    llmRoute: route,
    allowedLlmRoutes: [route],
    mcpServerIds,
    runtimeCapture: {
      captureCoverage: { scope: 'workspace', value: 'off' },
      credentialValues: [INFERENCE, CAPABILITY],
      emit: async () => undefined,
      packageSnapshotId: 'snapshot-deepseek',
    },
    skillTargetPaths: [],
    turnDirectory: roots.work,
    turnId,
    turnInput: text,
    workingDirectory: roots.work,
  };
}

/** Tool names the model was offered on one captured request. */
function toolNames(request: CapturedInference): string[] {
  return (request.body.tools ?? []).map((tool) => tool.function.name);
}

/** Whether any retained file, including a decompressed session log, contains the secret. */
function treeHas(root: string, secret: string): boolean {
  const needle = Buffer.from(secret);
  const walk = (directory: string): boolean => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) {
        if (walk(path)) return true;
        continue;
      }
      const bytes = readFileSync(path);
      if (bytes.includes(needle)) return true;
      if (name.endsWith('.zst') || name.endsWith('.zstd')) {
        try {
          if (zstdDecompressSync(bytes).includes(needle)) return true;
        } catch {
          // Not every *.zstd name is a compressed frame.
        }
      }
    }
    return false;
  };
  return walk(root);
}

/** Whether the native session store kept a file after close. */
function existsSessionFile(root: string): boolean {
  const walk = (directory: string): boolean =>
    readdirSync(directory).some((name) => {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) return walk(path);
      return name.includes('session') && statSync(path).size > 0;
    });
  return walk(root);
}

/** Whether a pid from a rejected DeepSeek effect is no longer running. */
function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { readonly code?: unknown }).code === 'ESRCH'
    );
  }
}

/** Polls until a native effect is visible. */
async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('DeepSeek test timed out waiting for the runtime.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A representable admitted route with independently qualified native model bounds. */
function catalogRoute(
  model: string,
  contextWindow: number,
  maxOutputTokens: number,
  inputModalities: readonly ('text' | 'image')[] = ['text']
): WorkerResidentTurnInput['llmRoute'] {
  return {
    credentialVisibility: 'none',
    endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
    id: `route-${model}`,
    providerInstanceId: 'provider-deepseek',
    model,
    modelParameters: { contextWindow, maxOutputTokens, inputModalities, reasoning: false },
  };
}

/** Supplies the exact admitted routes independently of the preferred route. */
function catalogTurn(
  roots: { work: string },
  inference: SyntheticInference,
  allowedLlmRoutes: WorkerResidentTurnInput['allowedLlmRoutes'],
  llmRoute: WorkerResidentTurnInput['llmRoute'],
  text: string,
  mcpServerIds: readonly string[] = []
): WorkerResidentTurnInput {
  return { ...turn(roots, inference, text, mcpServerIds, text), allowedLlmRoutes, llmRoute };
}

/** Observes native SDK calls without replacing their real behavior. */
function trackCatalogCalls(session: WorkerResidentSession): { method: string; params: unknown }[] {
  const calls: { method: string; params: unknown }[] = [];
  const agent = (session as unknown as { connection: ClientConnection }).connection.agent;
  // Keep existing observation labels while forwarding actual ACP method names unchanged.
  const labels = new Map<string, string>([
    [methods.agent.session.new, 'newSession'],
    [methods.agent.session.resume, 'resumeSession'],
    [methods.agent.session.close, 'closeSession'],
    [methods.agent.session.setConfigOption, 'setSessionConfigOption'],
    [methods.agent.session.prompt, 'prompt'],
  ]);
  const request = agent.request.bind(agent);
  agent.request = ((...args: Parameters<ClientContext['request']>) => {
    const label = labels.get(args[0]);
    if (label) calls.push({ method: label, params: args[1] });
    return request(...args);
  }) as ClientContext['request'];
  return calls;
}

/** Snapshots canonical conversation, sidecar, and profile bytes; native locks and derived cache are not retained authorities. */
function snapshotRetainedBytes(root: string): Record<string, string> {
  const bytes: Record<string, string> = {};
  const walk = (directory: string, prefix: string): void => {
    for (const name of readdirSync(directory).sort()) {
      if (name === 'session.lock' || prefix + name === 'dsh-home/storages/session_projcache')
        continue;
      const path = join(directory, name);
      const key = prefix + name;
      if (statSync(path).isDirectory()) walk(path, `${key}/`);
      else bytes[key] = readFileSync(path).toString('base64');
    }
  };
  walk(root, '');
  return bytes;
}

it.each([{ levels: [] }, { levels: ['low'] }])(
  's4: delivers effort on retained native conversation and reports native selection %j',
  async ({ levels }) => {
    const inference = await startSyntheticInference(() => ({ text: 'effort-answer' }));
    closers.push(() => inference.close());
    const roots = tempRoots();
    const session = await open(roots, inference, null);
    const reasoning = {
      ...catalogRoute('effort-model', 128000, 8192),
      reasoningEffortLevels: levels as ReasoningEffort[],
      modelParameters: {
        contextWindow: 128000,
        maxOutputTokens: 8192,
        inputModalities: ['text', 'image', 'pdf'] as const,
        reasoning: true,
      },
    };
    const plain = {
      ...reasoning,
      model: 'plain-model',
      id: 'plain-model',
      reasoningEffortLevels: undefined,
    };
    const input = (text: string, llmRoute: WorkerResidentTurnInput['llmRoute'] = reasoning) =>
      catalogTurn(roots, inference, [reasoning, plain], llmRoute, text);
    const bodies = () => inference.requests.map((request) => request.body);
    const level = (body: Record<string, unknown>) => body.reasoning_effort;
    let handle: Awaited<ReturnType<typeof session.nativeHandle>> | undefined;
    for (const [index, effort] of (
      ['low', 'high', undefined, 'none', 'minimal', 'medium', 'xhigh', 'max'] as const
    ).entries()) {
      // Live Gateway advertisement never resets or restricts the retained native selection.
      if (index === 2) reasoning.reasoningEffortLevels = ['minimal'];
      const before = bodies().length;
      const admitted = input(`effort-${index}`);
      const result = await (
        await session.startTurn({
          ...admitted,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        })
      ).settled;
      expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
      const expected = effort ?? 'high';
      expect(bodies().slice(before).map(level)).toEqual([expected]);
      expect(result.diagnostics?.reasoningEffort).toBe(effort === undefined ? 'unknown' : expected);
      expect(result.diagnostics?.omittedModalities).toBe('pdf');
      const patch = JSON.parse(
        readFileSync(join(roots.control, 'deepseek-loopback.patch.yml'), 'utf8')
      );
      const plugin = patch
        .flatMap(
          (row: {
            insert?: {
              id: string;
              config?: {
                providers?: Record<string, { models: { id: string; input: string[] }[] }>;
              };
            }[];
          }) => row.insert ?? []
        )
        .findLast((row: { id: string }) => row.id === 'llm-pi-ai');
      expect(
        plugin.config.providers['openkit-loopback'].models.find(
          (model: { id: string }) => model.id === reasoning.model
        ).input
      ).toEqual(['text', 'image']);
      if (handle) expect(await session.nativeHandle()).toEqual(handle);
      else handle = await session.nativeHandle();
      expect(handle.state).toBe('ready');
    }
    const before = bodies().length;
    const result = await (
      await session.startTurn({ ...input('plain-turn', plain), reasoningEffort: 'high' })
    ).settled;
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
    expect(bodies().slice(before).map(level)).toEqual([undefined]);
    expect(result.diagnostics?.reasoningEffortDelivery).toBe(
      'not-delivered: model has no reasoning'
    );
    expect(result.diagnostics?.reasoningEffort).toBe('unknown');
    expect(await session.nativeHandle()).toEqual(handle);
    const count = bodies().length;
    await expect(
      session.startTurn({ ...input('unknown-core'), reasoningEffort: 'ultra' as ReasoningEffort })
    ).rejects.toThrow();
    expect(bodies()).toHaveLength(count);
    const invalidRoute = {
      ...reasoning,
      reasoningEffortLevels: ['ultra'] as unknown as ReasoningEffort[],
    };
    await expect(
      session.startTurn({
        ...input('unknown-route'),
        llmRoute: invalidRoute,
        allowedLlmRoutes: [invalidRoute, plain],
      })
    ).rejects.toThrow();
    expect(bodies()).toHaveLength(count);
  },
  180000
);

it('s4: refuses modality subset without text before native inference', async () => {
  const inference = await startSyntheticInference(() => ({ text: 'unexpected' }));
  closers.push(() => inference.close());
  const roots = tempRoots();
  const session = await open(roots, inference, null);
  const base = turn(roots, inference, 'no-text', [], 'no-text');
  const route = {
    ...base.llmRoute,
    modelParameters: {
      contextWindow: 32000,
      maxOutputTokens: 1024,
      inputModalities: ['image', 'pdf'] as const,
      reasoning: false,
    },
  };
  await expect(
    session.startTurn({ ...base, llmRoute: route, allowedLlmRoutes: [route] })
  ).rejects.toThrow();
  expect(inference.requests).toHaveLength(0);
}, 180000);

it('s4: rejects an unproved native effort acknowledgement before prompting', async () => {
  const inference = await startSyntheticInference(() => ({ text: 'selection-answer' }));
  closers.push(() => inference.close());
  const roots = tempRoots();
  const session = await open(roots, inference, null);
  const route = { ...catalogRoute('effort-proof', 128000, 8192), reasoningEffortLevels: [] };
  const input = {
    ...catalogTurn(roots, inference, [route], route, 'establish'),
    reasoningEffort: 'low' as const,
  };
  expect((await (await session.startTurn(input)).settled).status).toBe('completed');
  const agent = (session as unknown as { connection: ClientConnection }).connection.agent;
  interceptDeepSeekRequest(agent, methods.agent.session.setConfigOption, async (params, select) => {
    const updated = await select(params);
    if (params.configId !== 'reasoning_effort') return updated;
    return {
      ...updated,
      configOptions: updated.configOptions.map((option) => {
        if (option.id !== 'reasoning_effort') return option;
        expect(option.type).toBe('select');
        return option.type === 'select' ? { ...option, currentValue: 'low' } : option;
      }),
    };
  });
  await expect(
    session.startTurn({
      ...input,
      turnId: 'unproved-effort',
      turnInput: 'unproved-effort',
      reasoningEffort: 'high',
    })
  ).rejects.toThrow('effort selection was not proved');
  expect(inference.requests).toHaveLength(1);
  expect(session.childState()).toBe('absent');
}, 180000);

// RET Native Transcripts And Runtime Logs: preserve observed native update payloads before selection, never RPC stdout.
it(
  'RET E4 keeps unprojected native update fields and names unavailable child sources',
  async () => {
    const inference = await startSyntheticInference(() => ({ hang: true }));
    closers.push(() => inference.close());
    const roots = tempRoots();
    const session = await open(roots, inference, null);
    const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
    const input = turn(roots, inference, 'native source', [], 'e4-native');
    const active = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'task', value: 'on' },
        ...{ nativeLogMaxBytes: 7, authoredVersion: '0.2.1-rc.5' },
        emit: async (record, body) => {
          received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
        },
      },
    });
    await waitFor(() => inference.requests.length === 1);
    const id = await nativeSessionId(session);
    const update = {
      sessionUpdate: 'future_native_update',
      opaque: { text: 'E4 α', order: [3, null, 1] },
    };
    deliver(
      spawnedNativeChild(),
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: id, update },
      })
    );
    const later = {
      sessionUpdate: 'future_native_update',
      opaque: { text: 'second E4 unit', order: [1, null, 3] },
    };
    deliver(
      spawnedNativeChild(),
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: id, update: later },
      })
    );
    await active.interrupt();
    await active.settled;
    const native = received.filter(
      ({ record, body }) => record.fact.kind === 'native-transcript' && body
    );
    expect(
      Buffer.concat(native.map(({ body }) => body!)).includes(Buffer.from(JSON.stringify(update)))
    ).toBe(true);
    const retained = Buffer.concat(native.map(({ body }) => body!));
    expect(retained.includes(Buffer.from(JSON.stringify(later)))).toBe(true);
    expect(retained.indexOf(Buffer.from(JSON.stringify(update)))).toBeLessThan(
      retained.indexOf(Buffer.from(JSON.stringify(later)))
    );
    expect(
      native.every(
        ({ record }) =>
          record.content.state === 'expected' && record.content.boundary === 'native-content-v1'
      )
    ).toBe(true);
    expect(
      received.some(
        ({ record }) =>
          record.fact.family === 'child-content' &&
          ['unsupported', 'unavailable'].includes(record.fact.coverage ?? '') &&
          record.sourceRef.length > 0
      )
    ).toBe(true);
    expect(
      native.every(
        ({ record }) =>
          record.fact.native?.harness === 'deepseek' && record.fact.native.measuredVersion === null
      )
    ).toBe(true);
    expect(
      Buffer.concat(native.map(({ body }) => body!)).includes(Buffer.from('"jsonrpc":"2.0"'))
    ).toBe(false);
  },
  LIVE
);

it(
  'RET E4 keeps exact bounded stderr on cancellation and excludes RPC stdout bytes',
  async () => {
    const inference = await startSyntheticInference(() => ({ hang: true }));
    closers.push(() => inference.close());
    const roots = tempRoots();
    const session = await open(roots, inference, null);
    const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
    const input = turn(roots, inference, 'native stderr', [], 'e4-log');
    const active = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'task', value: 'on' },
        ...{ nativeLogMaxBytes: 7, authoredVersion: '0.2.1-rc.5' },
        emit: async (record, body) => {
          received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
        },
      },
    });
    await waitFor(() => inference.requests.length === 1);
    const child = spawnedNativeChild();
    child.stderr.emit('data', Buffer.from([0, 0xe2]));
    child.stderr.emit('data', Buffer.from([0x82, 0xac, 0x61, 0x62, 0x63, 0x64]));
    deliver(child, '{"jsonrpc":"2.0","method":"future/notice","params":{"canary":"E4-RPC-ONLY"}}');
    await active.interrupt();
    await active.settled;
    const logs = received.filter(({ record, body }) => record.fact.kind === 'runtime-log' && body);
    expect(Buffer.concat(logs.map(({ body }) => body!))).toEqual(
      Buffer.from([0, 0xe2, 0x82, 0xac, 0x61, 0x62, 0x63])
    );
    expect(logs.every(({ record }) => record.fact.native?.logSource === 'stderr')).toBe(true);
    expect(
      received.some(
        ({ record }) =>
          record.fact.kind === 'runtime-log' && record.fact.reason === 'limit-exceeded'
      )
    ).toBe(true);
    expect(
      Buffer.concat(received.flatMap(({ body }) => (body ? [body] : []))).includes(
        Buffer.from('E4-RPC-ONLY')
      )
    ).toBe(false);
  },
  LIVE
);
