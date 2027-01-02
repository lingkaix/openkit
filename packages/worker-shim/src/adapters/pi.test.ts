// openkit-test-platform: posix

import { type ChildProcess, execFileSync, type SpawnOptions } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  PI_CHANNEL_FRAME_MAX_BYTES,
  PI_RESULT_CONTENT_MAX_BYTES,
} from '@openkit/pi-runtime-contract';
import type { ReasoningEffort } from '@openkit/protocol';
import { allocateEntityId } from '@openkit/protocol';
import { workerTurnCapturePaths } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
// Test-only composition checks the private host producer and its actual supervising reader.
import { encodeFrame } from '../../../pi-runtime-host/src/channel.ts';
import { PiTurnOutcomeTracker } from '../../../pi-runtime-host/src/outcome.ts';
import type { SandboxIntegrationClient } from '../integration-client.js';
import { LIFECYCLE_DEFAULTS, LifecycleDeadline, type WorkerClock } from '../lifecycle-deadline.js';
import type { RuntimeObservation } from '../runtime-capture.js';
import { waitForPiHostReadiness } from '../test-support/pi-host-readiness.js';
import { runResidentTurn } from '../turn.js';

const spawnCalls = vi.hoisted(
  () =>
    [] as Array<
      [
        string,
        readonly string[] | undefined,
        { env?: NodeJS.ProcessEnv; shell?: boolean; stdio?: unknown } | undefined,
      ]
    >
);

function nativePid(child: (typeof spawnControl.children)[number]): number {
  expect(child.custodyReport).toMatch(/^[1-9]\d*\n/u);
  const pid = Number(child.custodyReport.split('\n')[0]);
  expect(pid).not.toBe(child.pid);
  return pid;
}

function expectNativeKilled(child: (typeof spawnControl.children)[number]): void {
  const pid = nativePid(child);
  expect(child.custodyReport).toBe(`${pid}\nSIGKILL\n`);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(child.exitCode).toBe(0);
  expect(() => process.kill(child.pid!, 0)).toThrow();
}

const copyControl = vi.hoisted(() => ({ publishRace: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    cp: async (...args: Parameters<typeof actual.cp>) => {
      await actual.cp(...args);
      if (copyControl.publishRace)
        await actual.mkdir(String(args[1]).replace(/\.initializing$/, ''));
    },
  };
});

const spawnControl = vi.hoisted(() => ({
  blockKill: false,
  children: [] as Array<
    import('node:child_process').ChildProcess & {
      realKill?: import('node:child_process').ChildProcess['kill'];
      custodyReport: string;
    }
  >,
  hideChannel: false,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn(
      command: string,
      args?: readonly string[],
      options?: { env?: NodeJS.ProcessEnv; shell?: boolean; stdio?: unknown }
    ) {
      spawnCalls.push([command, args, options]);
      const child: ChildProcess =
        options === undefined
          ? actual.spawn(command, args ?? [])
          : actual.spawn(command, args ?? [], options as SpawnOptions);
      const tracked = child as (typeof spawnControl.children)[number];
      tracked.realKill = child.kill.bind(child);
      // Observe the private launch and wait-status reports, not the reaper's PID or signal.
      tracked.custodyReport = '';
      child.stdio[4]?.on('data', (chunk: Buffer) => {
        tracked.custodyReport += chunk.toString();
      });
      if (spawnControl.blockKill) child.kill = () => false;
      if (spawnControl.hideChannel) (child.stdio as unknown[])[3] = null;
      spawnControl.children.push(tracked);
      return child;
    },
  };
});

import {
  WORKER_ADAPTERS,
  type WorkerResidentSession,
  type WorkerResidentTurnInput,
} from '../adapter-registry.js';
import { readNeutralWorkerIdentity } from '../neutral-worker-identity.js';
import {
  type SyntheticCapability,
  startSyntheticCapability,
} from '../test-support/pi-capability.js';
import {
  type InferenceReply,
  requestTexts,
  type SyntheticInference,
  startSyntheticInference,
} from '../test-support/pi-inference.js';
import {
  createPiResidentAdapter,
  createPiResidentAdapterWithClock,
  PI_RUNTIME_HOST_EXECUTABLE,
  PiAdapterError,
  PiResidentBinding,
  piAgentDirectory,
  piResidentAdapter,
  projectPiTurnSettlement,
} from './pi.js';
import { createPiLineReader, parsePiHostFrame, redactPiText } from './pi-channel.js';

type PiTurnSettledFrame = Parameters<typeof projectPiTurnSettlement>[0];

function expectPiBinding(session: WorkerResidentSession): PiResidentBinding {
  if (!(session instanceof PiResidentBinding)) {
    throw new Error('Expected PiResidentBinding from Pi adapter.');
  }
  return session;
}

const UNPERSISTED_HOST = `import { createHash } from 'node:crypto';
import { Socket } from 'node:net';

const channel = new Socket({ fd: 3, readable: true, writable: true });
let buffer = '';
let handle = '';

channel.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let newline = buffer.indexOf('\\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    const message = JSON.parse(line);
    if (message.op === 'open') {
      handle = JSON.stringify({
        cwd: message.workingDirectory,
        path: message.stateRoot + '/sessions/missing/session.jsonl',
        sessionId: 'sess-missing',
      });
      reply({ id: message.id, ok: true, result: { nativeHandle: { state: 'pending' } } });
    } else if (message.op === 'turn') {
      reply({ id: message.id, ok: true, result: { state: 'started' } });
      reply({
        compactionEntryIds: [],
        event: 'turn_settled',
        nativeHandle: { digest: digest(handle), handle, state: 'ready' },
        outcome: { assistantText: 'answer-1', status: 'completed' },
        turnId: message.turnId,
      });
    } else if (message.op === 'inspect') {
      if (!handle) {
        reply({ id: message.id, ok: false, error: { code: 'invalid_state', message: 'Host is not open.' } });
        newline = buffer.indexOf('\\n');
        continue;
      }
      reply({
        id: message.id,
        ok: true,
        result: {
          nativeHandle: { digest: digest(handle), handle, state: 'ready' },
          state: 'idle',
          turnId: null,
        },
      });
    } else if (message.op === 'close') {
      reply({
        id: message.id,
        ok: true,
        result: { nativeHandle: { state: 'pending' }, state: 'closed' },
      });
      channel.end();
    }
    newline = buffer.indexOf('\\n');
  }
});
channel.on('error', () => undefined);

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function reply(value) {
  channel.write(JSON.stringify(value) + '\\n');
}
`;

const HOST_BIN = fileURLToPath(
  new URL('../../../pi-runtime-host/src/bin/openkit-pi-runtime-host.ts', import.meta.url)
);
const PEER_BIN = fileURLToPath(new URL('../test-support/pi-channel-peer.mjs', import.meta.url));
// Cold native starts under CI scheduling took 3246.44–4602.00 ms for the M4 fixtures, close to the five-second default.
const TIMEOUT = 120_000;
const sessions: PiResidentBinding[] = [];
const stops: (() => Promise<void>)[] = [];
const fixtureRoots: string[] = [];

afterEach(async () => {
  copyControl.publishRace = false;
  spawnControl.blockKill = false;
  spawnControl.hideChannel = false;
  for (const child of spawnControl.children) {
    if (child.realKill) child.kill = child.realKill;
  }
  for (const session of sessions.splice(0)) {
    session.kill();
    await session.exited;
  }
  for (const child of spawnControl.children.splice(0)) {
    const reportedPid = /^([1-9]\d*)\n/u.exec(child.custodyReport)?.[1];
    const hostPid = reportedPid ? Number(reportedPid) : null;
    if (child.exitCode === null && child.signalCode === null && typeof child.pid === 'number') {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(escalateTimer);
          clearTimeout(hardTimer);
          resolve();
        };
        const escalateTimer = setTimeout(() => {
          // A synthetic exit event can detach the custody reader; close fd 4 and kill the host directly before SIGKILLing the reaper.
          const custody = child.stdio[4] as Duplex | null | undefined;
          custody?.destroy();
          if (hostPid !== null) {
            try {
              process.kill(-hostPid, 'SIGKILL');
            } catch {
              // Process group already exited.
            }
            try {
              process.kill(hostPid, 'SIGKILL');
            } catch {
              // Host already exited.
            }
          }
          child.kill('SIGKILL');
        }, 500);
        const hardTimer = setTimeout(finish, 2_000);
        child.once('exit', finish);
        // Ask the binding subreaper to SIGKILL and reap its supervised host before exiting.
        child.kill(hostPid !== null ? 'SIGUSR2' : 'SIGKILL');
      });
    }
    if (hostPid !== null) {
      const isGone = () => {
        try {
          process.kill(hostPid, 0);
          return false;
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return true;
          throw error;
        }
      };
      const deadline = Date.now() + 2_000;
      while (!isGone() && Date.now() < deadline) {
        try {
          process.kill(-hostPid, 'SIGKILL');
        } catch {
          // Already exited.
        }
        try {
          process.kill(hostPid, 'SIGKILL');
        } catch {
          // Already exited.
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (!isGone()) {
        throw new Error(`Supervised Pi host process ${hostPid} remained alive after test cleanup.`);
      }
    }
  }
  for (const stop of stops.splice(0).reverse()) await stop();
  spawnCalls.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of fixtureRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface Dirs {
  readonly home: string;
  readonly root: string;
  readonly stateRoot: string;
  readonly turnDirectory: string;
  readonly workingDirectory: string;
}

interface Fixture {
  readonly capability: SyntheticCapability;
  readonly capabilityCredential: string;
  readonly dirs: Dirs;
  readonly inference: SyntheticInference;
  readonly inferenceCredential: string;
  open(resume?: Uint8Array | null, env?: Record<string, string>): Promise<PiResidentBinding>;
}

/** Real, absolute directories for one binding. macOS `/tmp` is a symlink, so this resolves it. */
async function createDirs(): Promise<Dirs> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openkit-pi-adapter-')));
  fixtureRoots.push(root);
  const dirs = {
    home: join(root, 'home'),
    root,
    stateRoot: join(root, 'state'),
    turnDirectory: join(root, 'turn'),
    workingDirectory: join(root, 'work'),
  };
  for (const path of Object.values(dirs)) await mkdir(path, { recursive: true });
  vi.stubEnv('HOME', dirs.home);
  return dirs;
}

function credential(): string {
  return randomBytes(32).toString('base64url');
}

function hostCommand(): readonly string[] {
  return [process.execPath, '--no-warnings', HOST_BIN];
}

async function fixture(
  reply: (request: { readonly body: { readonly model: string } }, n: number) => InferenceReply,
  serverIds: readonly string[] = ['openkit-work']
): Promise<Fixture> {
  const dirs = await createDirs();
  const inferenceCredential = credential();
  const capabilityCredential = credential();
  const inference = await startSyntheticInference(reply);
  const capability = await startSyntheticCapability(capabilityCredential, serverIds);
  stops.push(
    () => inference.close(),
    () => capability.close()
  );
  let readiness: Promise<void> | undefined;
  const adapter = createPiResidentAdapter({
    hostCommand: hostCommand(),
    observeChannel: (channel) => {
      readiness = waitForPiHostReadiness(channel);
    },
  });
  return {
    capability,
    capabilityCredential,
    dirs,
    inference,
    inferenceCredential,
    open: async (resume = null, env = {}) => {
      const session = expectPiBinding(
        await adapter.openSession({
          launchId: 'session-a',
          controlRoot: join(dirs.root, 'control'),
          environment: {
            HOME: dirs.home,
            PATH: process.env.PATH ?? '',
            TMPDIR: dirs.root,
            ...env,
          },
          loopback: {
            capabilityBaseUrl: capability.base,
            capabilityCredential,
            inferenceBaseUrl: inference.url,
            inferenceCredential,
          },
          resumeReference: resume,
          stateRoot: dirs.stateRoot,
        })
      );
      sessions.push(session);
      await readiness;
      return session;
    },
  };
}

function turnInput(
  dirs: Dirs,
  overrides: {
    mcpServerIds?: readonly string[];
    modelId?: string;
    prompt?: string;
    turnId?: string;
    workingDirectory?: string;
  } = {},
  routeOverrides: Partial<WorkerResidentTurnInput['llmRoute']> = {}
): WorkerResidentTurnInput {
  const modelId = overrides.modelId ?? 'logical-a';
  const llmRoute: WorkerResidentTurnInput['llmRoute'] = {
    credentialVisibility: 'placeholder',
    endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
    id: modelId,
    model: modelId,
    modelParameters: {
      contextWindow: 32_000,
      inputModalities: ['text'],
      maxOutputTokens: 4_000,
      reasoning: false,
    },
    providerInstanceId: 'provider-a',
    ...routeOverrides,
  };
  return {
    llmRoute,
    allowedLlmRoutes: ['logical-a', 'logical-b'].map((model) => ({
      ...llmRoute,
      id: model,
      model,
    })),
    mcpServerIds: overrides.mcpServerIds ?? ['openkit-work'],
    runtimeCapture: {
      captureCoverage: { scope: 'server', value: 'off' },
      credentialValues: [],
      emit: async () => undefined,
      packageSnapshotId: 'package-1',
    },
    runtimeProvenance: {
      lineage: {
        launchId: 'session-a',
        packageSnapshotId: 'package-1',
        threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
        turnId: overrides.turnId ?? 'tu_00000000-0000-7e49-8268-e35715b55d0c',
        workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
      },
      maxStreamCount: 1,
      maxTotalBytes: 1_000,
      nativeOriginIndexPath: workerTurnCapturePaths(
        'th_00000000-0000-730e-88b8-d76794f39a2f',
        'pi',
        overrides.turnId ?? 'tu_00000000-0000-7e49-8268-e35715b55d0c'
      ).nativeOriginIndexPath,
      rawStreamsRoot: workerTurnCapturePaths(
        'th_00000000-0000-730e-88b8-d76794f39a2f',
        'pi',
        overrides.turnId ?? 'tu_00000000-0000-7e49-8268-e35715b55d0c'
      ).rawStreamsRoot,
      streamManifestPath: workerTurnCapturePaths(
        'th_00000000-0000-730e-88b8-d76794f39a2f',
        'pi',
        overrides.turnId ?? 'tu_00000000-0000-7e49-8268-e35715b55d0c'
      ).streamManifestPath,
    },
    skillTargetPaths: [],
    turnDirectory: dirs.turnDirectory,
    turnId: overrides.turnId ?? 'tu_00000000-0000-7e49-8268-e35715b55d0c',
    turnInput: overrides.prompt ?? 'prompt',
    workingDirectory: overrides.workingDirectory ?? dirs.workingDirectory,
  };
}

it(
  'posts final status and stops heartbeats when the Pi loop ends but prompt cleanup hangs',
  async () => {
    const f = await fixture(() => ({ text: 'Loop completed.' }), []);
    const extensionDir = join(piAgentDirectory(f.dirs.stateRoot), 'extensions');
    const release = join(f.dirs.root, 'release-model');
    const held = join(f.dirs.root, 'prompt-cleanup-held');
    const sdk = new URL(
      '../../../pi-runtime-host/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
      import.meta.url
    ).href;
    await mkdir(extensionDir, { recursive: true });
    // The actual SDK emits its normal correlated loop events. Only its return to the host hangs.
    await writeFile(
      join(extensionDir, 'held-prompt.js'),
      `
import { existsSync, writeFileSync } from 'node:fs';
import { AgentSession } from ${JSON.stringify(sdk)};
const prompt = AgentSession.prototype.prompt;
AgentSession.prototype.prompt = async function (...args) {
  await prompt.apply(this, args);
  writeFileSync(${JSON.stringify(held)}, 'held');
  await new Promise(() => {});
};
export default function (pi) {
  pi.on('before_agent_start', async () => {
    while (!existsSync(${JSON.stringify(release)}))
      await new Promise((resolve) => setTimeout(resolve, 10));
  });
}
`
    );
    const resident = await f.open();
    const lineage = {
      workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
      threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
      turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
      launchId: 'launch_00000000-0000-7cdd-bdd1-9b4637990c65',
      packageSnapshotId: 'package-1',
    };
    const packagePath = join(f.dirs.root, 'package.json');
    await writeFile(
      packagePath,
      JSON.stringify({
        control: {
          adapter: { kind: 'openkit-worker-shim', targetRuntime: 'pi' },
          mode: 'sandbox-integration',
          bindings: {
            capabilities: {
              pathPrefix: '/capabilities/',
              tokenRef: 'runtime://openkit/capability-token',
            },
            inference: { pathPrefix: '/inference/', tokenRef: 'runtime://openkit/inference-token' },
            workerControl: {
              pathPrefix: '/worker-control/',
              tokenRef: 'runtime://openkit/worker-control-token',
            },
          },
        },
        llm: {
          mode: 'gateway',
          preferredLogicalModelId: 'logical-a',
          routes: turnInput(f.dirs).allowedLlmRoutes,
        },
        observability: { captureCoverage: { scope: 'server', value: 'off' } },
        extensions: { openkit: { turnInput: 'Complete this Turn.' } },
        runtime: {
          command: { argv: ['openkit-worker-shim'], workingDirectory: f.dirs.workingDirectory },
        },
        workspace: { root: f.dirs.workingDirectory, inputs: [] },
        supply: { mcpServers: [] },
        scope: lineage,
      })
    );
    const requests: Array<{ url: string; body: { body?: { status?: string } } }> = [];
    const running = runResidentTurn({
      adapterId: 'pi',
      packagePath,
      lineage,
      resident,
      sessionDir: join(f.dirs.root, 'capture'),
      turnDirectory: f.dirs.turnDirectory,
      credentialValues: [],
      environment: {},
      nativeEnvironment: null,
      runtimeEnvironmentNames: new Set(),
      signal: new AbortController().signal,
      tokens: {
        capabilityToken: 'capability-value',
        controlToken: 'control-value',
        inferenceToken: 'inference-value',
      },
      onStarted() {},
      onTurnBarrier() {},
      integration: {
        ready: Promise.resolve(),
        bindTurnRouteTokens() {},
        clearTurnRouteTokens() {},
        async drainTurn() {
          return 0;
        },
      } as unknown as SandboxIntegrationClient,
      fetch: async (url, init) => {
        requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
        };
      },
    });
    void running.catch(() => undefined);
    const heartbeats = () => requests.filter((r) => r.url.endsWith('/heartbeat'));
    const finals = () => requests.filter((r) => r.url.endsWith('/final-status'));
    try {
      await expect.poll(() => heartbeats().length, { timeout: 10_000 }).toBeGreaterThan(1);
      await writeFile(release, 'continue');
      await expect.poll(() => existsSync(held), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => finals().length, { timeout: 5_000 }).toBe(1);
      expect(finals()[0]?.body.body).toMatchObject({ status: 'completed' });
      await expect(running).resolves.toMatchObject({ status: 'completed' });
      const count = heartbeats().length;
      await new Promise((resolve) =>
        setTimeout(resolve, 2 * LIFECYCLE_DEFAULTS.workerHeartbeatIntervalMs + 100)
      );
      expect(heartbeats()).toHaveLength(count);
      await expect(
        resident.startTurn({
          ...turnInput(f.dirs, {
            mcpServerIds: [],
            modelId: 'logical-b',
            turnId: allocateEntityId('tu'),
          }),
          skillTargetPaths: [],
        })
      ).rejects.toThrow('Pi host did not accept the model.');
      await expect(
        resident.startTurn({
          ...turnInput(f.dirs, { mcpServerIds: [], turnId: allocateEntityId('tu') }),
          skillTargetPaths: [],
        })
      ).rejects.toThrow('Pi host did not accept the Turn.');
      expect(f.inference.requests).toHaveLength(1);
    } finally {
      resident.kill();
      await running.catch(() => undefined);
    }
  },
  TIMEOUT
);

function digestOf(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function handleText(reference: Uint8Array): string {
  return Buffer.from(reference).toString('utf8');
}

/** Session files under the retained root. An unpersisted conversation has none. */
async function sessionJsonlFiles(stateRoot: string): Promise<string[]> {
  const root = join(stateRoot, 'sessions');
  if (!existsSync(root)) return [];
  const found: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) found.push(path);
    }
  };
  await visit(root);
  return found;
}

async function waitFor(condition: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Condition did not hold in time.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface ManualWorkerClock extends WorkerClock {
  advance(ms: number, stopWhen?: () => boolean): Promise<void>;
  pendingTimers(): number;
}

/** Deterministic per-case WorkerClock that leaves real process spawn, I/O, and exit on real timers. */
function createManualWorkerClock(initialEpochMs = 1_700_000_000_000): ManualWorkerClock {
  let nowMs = 0;
  let nextOrder = 0;
  const timers = new Set<{
    readonly dueAt: number;
    readonly order: number;
    readonly fire: () => void;
  }>();
  return {
    now: () => nowMs,
    epochMs: () => initialEpochMs + nowMs,
    pendingTimers: () => timers.size,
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
    advance: async (ms, stopWhen) => {
      const target = nowMs + Math.max(0, ms);
      while (!stopWhen?.()) {
        let next: {
          readonly dueAt: number;
          readonly order: number;
          readonly fire: () => void;
        } | null = null;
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

/** Observes complete newline-delimited outbound request frames without single-write assumptions. */
function observeOutboundRequest(channel: Duplex, op: string, onObserved: () => void): void {
  const write = channel.write.bind(channel);
  const readOutbound = createPiLineReader(
    (line) => {
      const request = JSON.parse(line) as { op?: unknown };
      if (request.op === op) onObserved();
    },
    () => {
      throw new Error('Outbound Pi channel frame must remain valid.');
    }
  );
  vi.spyOn(channel, 'write').mockImplementation(((bytes: unknown, ...rest: unknown[]) => {
    readOutbound(Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes)));
    return (write as (...args: unknown[]) => boolean)(bytes, ...rest);
  }) as typeof channel.write);
}

function toolNames(request: {
  readonly body: { readonly tools?: readonly { function: { name: string } }[] };
}): string[] {
  return request.body.tools?.map((tool) => tool.function.name) ?? [];
}

it('projects the host native length outcome without establishing a new conversation', () => {
  expect(
    projectPiTurnSettlement(
      {
        outcome: { status: 'length', reason: 'pi-length' },
        nativeHandle: { state: 'pending' },
        compactionEntryIds: [],
        turnId: 'tu_00000000-0000-7304-ae84-8bd1c177855d',
      },
      { expectedHandleText: null, secrets: [] }
    )
  ).toMatchObject({
    status: 'length',
    stopReason: 'pi-length',
    establishes: false,
    validEvidence: true,
  });
});

describe('Pi frame projection', () => {
  const handle = JSON.stringify({
    cwd: '/work',
    path: '/state/sessions/binding/session.jsonl',
    sessionId: 'sess-1',
  });
  const ready = { digest: digestOf(handle), handle, state: 'ready' as const };
  const project = (outcome: unknown, nativeHandle: unknown = ready, secrets: string[] = []) =>
    projectPiTurnSettlement(
      {
        compactionEntryIds: ['compact-1'],
        nativeHandle,
        outcome,
        turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
      } satisfies PiTurnSettledFrame,
      { expectedHandleText: null, secrets }
    );

  it('keeps one trimmed completion and fails closed on contradictory host values', () => {
    expect(project({ assistantText: '  hello \n', status: 'completed' })).toMatchObject({
      assistantText: 'hello',
      establishes: true,
      readyText: handle,
      status: 'completed',
      stopReason: 'stop',
    });
    expect(project({ assistantText: '   ', status: 'completed' })).toMatchObject({
      assistantText: null,
      establishes: false,
      status: 'failed',
      stopReason: 'pi-final-message-empty',
    });
    expect(
      project({ assistantText: `${'a'.repeat(PI_RESULT_CONTENT_MAX_BYTES)}b`, status: 'completed' })
    ).toMatchObject({ status: 'failed', stopReason: 'pi-output-too-large', assistantText: null });
    expect(
      project({ assistantText: 'secret-value', status: 'completed' }, ready, ['secret-value'])
    ).toMatchObject({
      assistantText: null,
      status: 'failed',
      stopReason: 'pi-credential-hit',
    });
    expect(
      project({ assistantText: 'hello', status: 'completed' }, { state: 'pending' })
    ).toMatchObject({
      status: 'failed',
      stopReason: 'pi-terminal-correlation-failed',
    });
    expect(
      project({ assistantText: 'hello', status: 'completed' }, { ...ready, digest: 'a'.repeat(64) })
    ).toMatchObject({ status: 'failed', stopReason: 'pi-identity-failed' });
    expect(project({ reason: 'nope', status: 'failed' })).toMatchObject({
      status: 'failed',
      stopReason: 'pi-output-malformed',
    });
    expect(project({ reason: 'user', status: 'interrupted' })).toMatchObject({
      status: 'failed',
      stopReason: 'pi-output-malformed',
    });
    expect(project({ reason: 'worker-interrupted', status: 'interrupted' })).toMatchObject({
      assistantText: null,
      status: 'interrupted',
      stopReason: 'worker-interrupted',
    });
    expect(project({ status: 'exploded' })).toMatchObject({
      status: 'failed',
      stopReason: 'pi-output-malformed',
    });
  });

  it('ignores unknown events and bounds the frame reader', () => {
    expect(PI_CHANNEL_FRAME_MAX_BYTES).toBe(6 * PI_RESULT_CONTENT_MAX_BYTES + 64 * 1024);
    expect(parsePiHostFrame('{"event":"future_widget","detail":1}')).toEqual({ kind: 'ignored' });
    expect(
      parsePiHostFrame(
        '{"event":"turn_settled","turnId":"t","nativeHandle":{"state":"pending"},"compactionEntryIds":[]}'
      )
    ).toEqual({ kind: 'invalid' });
    expect(
      parsePiHostFrame(
        '{"event":"turn_settled","turnId":"t","outcome":{"status":"completed","assistantText":"ok","reason":"pi-stop"},"compactionEntryIds":[]}'
      )
    ).toEqual({ kind: 'invalid' });
    expect(
      parsePiHostFrame(
        '{"event":"turn_settled","turnId":"t","outcome":{"status":"completed","assistantText":"ok","reason":"pi-stop"},"nativeHandle":{"state":"pending"}}'
      )
    ).toEqual({ kind: 'invalid' });
    expect(
      parsePiHostFrame('{"id":1,"ok":false,"error":{"code":"future-code","message":"no"}}')
    ).toEqual({ kind: 'invalid' });
    const lines: string[] = [];
    let overflows = 0;
    const read = createPiLineReader(
      (line) => lines.push(line),
      () => {
        overflows += 1;
      },
      4
    );
    read(Buffer.from('abcde'));
    read(Buffer.from('\nok\n'));
    expect(overflows).toBe(1);
    expect(lines).toEqual(['ok']);
    expect(redactPiText('Authorization: Bearer secret token=value', ['secret'])).toBe(
      'Authorization: Bearer [redacted] token=[redacted]'
    );
  });

  it.each([0, 1, 47])(
    'carries the real inference failure producer through a split private frame at byte %s',
    (split) => {
      const tracker = new PiTurnOutcomeTracker();
      const route = { model: 'logical-a', provider: 'openkit-worker-inference' };
      const message = {
        role: 'assistant',
        ...route,
        stopReason: 'error',
        content: [],
        errorMessage: 'private provider detail',
      };
      tracker.observe({ type: 'message_end', message });
      tracker.observe({ type: 'turn_end', message });
      tracker.observe({ type: 'agent_end', messages: [message], willRetry: false });
      tracker.observe({ type: 'agent_settled' });
      const outcome = tracker.finish({ route, interrupted: false, promptFailed: false });
      const encoded = Buffer.from(
        encodeFrame(
          {
            event: 'turn_settled',
            turnId: 'turn-1',
            outcome,
            nativeHandle: { state: 'unknown' },
            compactionEntryIds: [],
            reasoningEffort: 'unknown',
          },
          []
        )
      );
      const projected: ReturnType<typeof projectPiTurnSettlement>[] = [];
      const reader = createPiLineReader(
        (line) => {
          const frame = parsePiHostFrame(line);
          expect(frame.kind).toBe('settled');
          if (frame.kind === 'settled')
            projected.push(
              projectPiTurnSettlement(frame.settled, { expectedHandleText: null, secrets: [] })
            );
        },
        () => {
          throw new Error('The admitted private frame must not overflow.');
        }
      );
      reader(encoded.subarray(0, split));
      expect(projected).toEqual([]);
      reader(encoded.subarray(split));
      reader.finish();
      expect(projected).toEqual([
        expect.objectContaining({
          status: 'failed',
          stopReason: 'pi-inference-failed',
          assistantText: null,
          establishes: false,
          validEvidence: true,
        }),
      ]);
      expect(encoded.toString()).not.toContain('private provider detail');
    }
  );

  // Private Pi turn_settled contract. Inference failure has its own producer-to-reader case.
  it.each([
    'Worker runtime stopped on its own without an OpenKit interrupt request.',
    'pi-final-message-empty',
    'pi-identity-failed',
    'pi-output-malformed',
    'pi-output-too-large',
    'pi-prompt-failed',
    'pi-route-mismatch',
    'pi-setup-failed',
    'pi-terminal-correlation-failed',
  ])('preserves the exact private host failure reason %s', (reason) => {
    expect(project({ status: 'failed', reason })).toMatchObject({
      status: 'failed',
      stopReason: reason,
      assistantText: null,
      establishes: false,
      validEvidence: true,
    });
  });

  it.each(['pi-inference-failed-unknown', 'PI-INFERENCE-FAILED', 'future-reason'])(
    'rejects the unknown private inference failure reason %s',
    (reason) => {
      expect(project({ status: 'failed', reason })).toMatchObject({
        status: 'failed',
        stopReason: 'pi-output-malformed',
        assistantText: null,
        establishes: false,
        validEvidence: false,
      });
    }
  );

  it('admits the exact private inference failure without a successful assistant candidate', () => {
    expect(project({ status: 'failed', reason: 'pi-inference-failed' })).toMatchObject({
      status: 'failed',
      stopReason: 'pi-inference-failed',
      assistantText: null,
      establishes: false,
      validEvidence: true,
    });
  });
});

describe('Pi resume proof', () => {
  it('rejects a different conversation before spawning and proves a matching header locally', async () => {
    const dirs = await createDirs();
    const sessionPath = join(dirs.stateRoot, 'sessions', 'binding-proof', 'session.jsonl');
    await mkdir(dirname(sessionPath), { recursive: true });
    const header = `${JSON.stringify({
      cwd: dirs.workingDirectory,
      id: 'sess-real',
      type: 'session',
    })}\n`;
    await writeFile(sessionPath, header);
    const canonical = JSON.stringify({
      cwd: dirs.workingDirectory,
      path: sessionPath,
      sessionId: 'sess-real',
    });
    const marker = join(dirs.root, 'spawned');
    const adapter = createPiResidentAdapter({
      hostCommand: [
        process.execPath,
        '--eval',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); import(${JSON.stringify(PEER_BIN)});`,
      ],
    });
    const open = async (reference: string) =>
      expectPiBinding(
        await adapter.openSession({
          launchId: 'session-a',
          controlRoot: join(dirs.root, 'control'),
          environment: { HOME: dirs.home, PATH: process.env.PATH ?? '' },
          loopback: {
            capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
            capabilityCredential: credential(),
            inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
            inferenceCredential: credential(),
          },
          resumeReference: new Uint8Array(Buffer.from(reference)),
          stateRoot: dirs.stateRoot,
        })
      );
    const cases: Array<[string, string]> = [
      ['{', 'Pi resume handle is malformed.'],
      [JSON.stringify({ extra: 1, ...JSON.parse(canonical) }), 'Pi resume handle is malformed.'],
      [
        JSON.stringify({
          path: sessionPath,
          sessionId: 'sess-real',
          cwd: dirs.workingDirectory,
        }),
        'Pi resume handle is not canonical.',
      ],
      [
        JSON.stringify({ cwd: dirs.workingDirectory, path: '/etc/passwd', sessionId: 'sess-real' }),
        'Pi resume handle is outside its retained state root.',
      ],
      [
        JSON.stringify({
          cwd: dirs.workingDirectory,
          path: join(dirs.stateRoot, 'sessions', 'missing', 'session.jsonl'),
          sessionId: 'sess-real',
        }),
        'Pi resume file is missing.',
      ],
      [
        JSON.stringify({
          cwd: dirs.workingDirectory,
          path: sessionPath,
          sessionId: 'sess-other',
        }),
        'Pi resume handle names another conversation.',
      ],
    ];
    for (const [reference, message] of cases) {
      await expect(open(reference)).rejects.toThrow(message);
      expect(existsSync(marker)).toBe(false);
    }
    await writeFile(sessionPath, '');
    await expect(open(canonical)).rejects.toThrow('Pi session header proof failed.');
    await rm(sessionPath);
    await writeFile(join(dirs.root, 'target.jsonl'), header);
    await symlink(join(dirs.root, 'target.jsonl'), sessionPath);
    await expect(open(canonical)).rejects.toThrow('Pi session header proof failed.');
    expect(await readdir(join(dirs.stateRoot, 'sessions'))).toEqual(['binding-proof']);
    await rm(sessionPath);
    await writeFile(sessionPath, header);
    const session = await open(canonical);
    sessions.push(session);
    await waitFor(() => existsSync(marker));
    const proved = await session.nativeHandle();
    expect(proved.state).toBe('ready');
    if (proved.state === 'ready') expect(handleText(proved.reference)).toBe(canonical);
    expect(existsSync(join(dirs.stateRoot, 'sessions', 'binding-proof', 'session.jsonl'))).toBe(
      true
    );
  });

  it('registers the image executable and fails closed when that binary is absent', async () => {
    const registered = WORKER_ADAPTERS.pi!;
    expect(registered.openSession).toBe(piResidentAdapter.openSession);
    expect(registered.stop).toEqual({ kind: 'best-effort' });
    const dirs = await createDirs();
    const inferenceCredential = credential();
    await expect(
      registered.openSession({
        launchId: 'session-a',
        controlRoot: join(dirs.root, 'control'),
        environment: {
          DECOY_SECRET: inferenceCredential,
          HOME: dirs.home,
          PATH: process.env.PATH ?? '',
        },
        loopback: {
          capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
          capabilityCredential: credential(),
          inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
          inferenceCredential,
        },
        resumeReference: null,
        stateRoot: dirs.stateRoot,
      })
    ).rejects.toMatchObject({ code: 'ENOENT' });
    // The reaper takes the private fd number followed by the exact native argv.
    // Fds below that number belong to Pi, including its control stream on fd 3.
    const call = spawnCalls.find((item) => item[1]?.[5] === PI_RUNTIME_HOST_EXECUTABLE);
    expect(call?.[1]?.slice(4)).toEqual(['4', PI_RUNTIME_HOST_EXECUTABLE]);
    expect(call?.[2]).toMatchObject({
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    });
    expect(JSON.stringify(call?.[2]?.env)).not.toContain(inferenceCredential);
    expect(call?.[2]?.env).not.toHaveProperty('DECOY_SECRET');
  });

  it('refuses an omitted capability credential and a non-loopback endpoint before spawn', async () => {
    const dirs = await createDirs();
    const marker = join(dirs.root, 'spawned');
    const inferenceCredential = credential();
    const capabilityCredential = credential();
    const adapter = createPiResidentAdapter({
      hostCommand: [
        process.execPath,
        '--eval',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); setInterval(() => {}, 1000);`,
      ],
    });
    const open = (loopback: {
      capabilityBaseUrl?: string;
      capabilityCredential?: string;
      inferenceBaseUrl?: string;
      inferenceCredential?: string;
    }) =>
      adapter.openSession({
        launchId: 'session-a',
        controlRoot: join(dirs.root, 'control'),
        environment: { HOME: dirs.home, PATH: process.env.PATH ?? '' },
        loopback: {
          capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
          capabilityCredential,
          inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
          inferenceCredential,
          ...loopback,
        },
        resumeReference: null,
        stateRoot: dirs.stateRoot,
      });
    await expect(open({ capabilityCredential: '' })).rejects.toThrow(
      'Pi loopback credentials are invalid.'
    );
    await expect(
      open({ capabilityCredential: inferenceCredential, inferenceCredential })
    ).rejects.toThrow('Pi loopback credentials are invalid.');
    await expect(open({ capabilityBaseUrl: 'http://10.0.0.1:9/capabilities' })).rejects.toThrow(
      'Pi loopback endpoints are invalid.'
    );
    expect(existsSync(marker)).toBe(false);
  });
});

describe('Pi rejected open and Turn', () => {
  // This peer proves listener readiness but never acknowledges native session or Turn admission.
  const liveHost = `const { Socket } = require('node:net');
const channel = new Socket({ fd: 3, readable: true, writable: true });
let buffer = '';
channel.on('data', chunk => {
  buffer += chunk.toString();
  while (buffer.includes('\\n')) {
    const index = buffer.indexOf('\\n');
    const request = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (request.op === 'inspect') channel.write(JSON.stringify({ id: request.id, ok: false, error: { code: 'invalid_state', message: 'Host is not open.' } }) + '\\n');
  }
});
process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`;

  async function openLive(
    dirs: Dirs,
    observeChannel?: (channel: Duplex) => void,
    clock?: WorkerClock
  ): Promise<PiResidentBinding> {
    const adapterOptions = {
      hostCommand: [process.execPath, '--eval', liveHost],
      ...(observeChannel ? { observeChannel } : {}),
    };
    const adapter = clock
      ? createPiResidentAdapterWithClock(adapterOptions, clock)
      : createPiResidentAdapter(adapterOptions);
    return expectPiBinding(
      await adapter.openSession({
        launchId: 'session-a',
        controlRoot: join(dirs.root, 'control'),
        environment: { HOME: dirs.home, PATH: process.env.PATH ?? '' },
        loopback: {
          capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
          capabilityCredential: credential(),
          inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
          inferenceCredential: credential(),
        },
        resumeReference: null,
        stateRoot: dirs.stateRoot,
      })
    );
  }

  function latestChild(): (typeof spawnControl.children)[number] {
    const child = spawnControl.children.at(-1);
    if (!child) throw new Error('No host process was spawned.');
    return child;
  }

  it('rejects a missing channel only after the host process has exited', async () => {
    spawnControl.hideChannel = true;
    await expect(openLive(await createDirs())).rejects.toThrow('Pi host channel is missing.');
    const child = latestChild();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it('returns a fenced binding when the missing channel cannot be proved stopped', async () => {
    spawnControl.hideChannel = true;
    spawnControl.blockKill = true;
    const session = await openLive(await createDirs());
    sessions.push(session);
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    expect(session.childState()).toBe('unknown');
    await expect(session.close()).rejects.toThrow('Pi host close was not proved.');
    const child = latestChild();
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  });

  it('rejects an unanswered Turn only after the host process has exited', async () => {
    let channel: Duplex | undefined;
    const dirs = await createDirs();
    const session = await openLive(dirs, (value) => {
      channel = value;
    });
    sessions.push(session);
    const pending = session.startTurn(
      turnInput(dirs, { prompt: 'go', turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c' })
    );
    const pipe = channel;
    if (!pipe) throw new Error('Pi host channel was not observed.');
    pipe.destroy();
    await expect(pending).rejects.toThrow('Pi host channel is lost.');
    const child = latestChild();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(session.childState()).toBe('absent');
  });

  it('returns a Turn the Harness fences when the stop is not proved', async () => {
    spawnControl.blockKill = true;
    let channel: Duplex | undefined;
    const dirs = await createDirs();
    const session = await openLive(dirs, (value) => {
      channel = value;
    });
    sessions.push(session);
    const pending = session.startTurn(
      turnInput(dirs, { prompt: 'go', turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c' })
    );
    const pipe = channel;
    if (!pipe) throw new Error('Pi host channel was not observed.');
    pipe.destroy();
    const turn = await pending;
    await expect(turn.settled).rejects.toThrow('Pi host channel is lost.');
    await expect(turn.interrupt(new LifecycleDeadline(50, 20))).rejects.toThrow(
      'Pi native cleanup was not proved.'
    );
    const child = latestChild();
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    const again = await session.startTurn(
      turnInput(dirs, { prompt: 'again', turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4' })
    );
    await expect(again.settled).rejects.toThrow('Pi host channel is lost.');
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  });

  it('bounds an unanswered live open before admitting a Turn', async () => {
    const dirs = await createDirs();
    const clock = createManualWorkerClock();
    const openRequest = Promise.withResolvers<void>();
    const session = await openLive(
      dirs,
      (channel) => observeOutboundRequest(channel, 'open', () => openRequest.resolve()),
      clock
    );
    sessions.push(session);
    const child = latestChild();
    const kill = vi.spyOn(child, 'kill');
    const exitObserved =
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => child.once('exit', () => resolve()));
    let outcomeSettled = false;
    const outcomePromise = session.startTurn(turnInput(dirs)).then(
      () => {
        outcomeSettled = true;
        return 'resolved' as const;
      },
      (error: unknown) => {
        outcomeSettled = true;
        return error;
      }
    );
    await openRequest.promise;
    await clock.advance(10_000, () => kill.mock.calls.length > 0 || outcomeSettled);
    if (kill.mock.calls.length > 0) {
      await exitObserved;
    }
    const outcome = await Promise.race([
      outcomePromise,
      new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
    ]);
    expect(outcome instanceof Error ? outcome.message : outcome).toBe('Pi host request timed out.');
    expect(outcome).toBeInstanceOf(Error);
    expect(clock.pendingTimers()).toBe(0);
    expect(session.childState()).toBe('absent');
  }, 5_000);

  it('reports a dead deferred-open host as unknown', async () => {
    const session = await openLive(await createDirs());
    sessions.push(session);
    session.kill();
    await session.exited;
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
  });

  it('rejects a Turn that was never sent without stopping the resident process', async () => {
    const dirs = await createDirs();
    const session = await openLive(dirs);
    sessions.push(session);
    const input = turnInput(dirs, {
      prompt: 'go',
      turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
    });
    await expect(
      session.startTurn({
        ...input,
        llmRoute: {
          ...input.llmRoute,
          endpoint: { kind: 'openai-compatible', upstream: { kind: 'direct-provider' } },
        },
      })
    ).rejects.toThrow('Pi direct-provider routes are refused.');
    const child = latestChild();
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(session.childState()).toBe('running');
  });
});

describe('Pi listener admission', () => {
  /** A fresh fd-3 listener whose loading delay is independent of the control request ceiling. */
  async function openListener(
    delayMs: number | null,
    options: { clock?: WorkerClock; observeChannel?: (channel: Duplex) => void } = {}
  ) {
    const dirs = await createDirs();
    stops.push(() => rm(dirs.root, { force: true, recursive: true }));
    const adapterOptions = {
      hostCommand: [
        process.execPath,
        '--input-type=module',
        '--eval',
        `import { Socket } from 'node:net';
const channel = new Socket({ fd: 3, readable: true, writable: true });
setInterval(() => {}, 1000);
${
  delayMs === null
    ? ''
    : `setTimeout(() => {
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
}, ${delayMs});`
}`,
      ],
      ...(options.observeChannel ? { observeChannel: options.observeChannel } : {}),
      ...(options.clock ? {} : { requestTimeoutMs: 100 }),
    };
    const adapter = options.clock
      ? createPiResidentAdapterWithClock(adapterOptions, options.clock)
      : createPiResidentAdapter(adapterOptions);
    return expectPiBinding(
      await adapter.openSession({
        launchId: 'session-a',
        controlRoot: join(dirs.root, 'control'),
        environment: { HOME: dirs.home, PATH: process.env.PATH ?? '' },
        loopback: {
          capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
          capabilityCredential: credential(),
          inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
          inferenceCredential: credential(),
        },
        resumeReference: null,
        stateRoot: dirs.stateRoot,
      })
    );
  }

  it('admits a delayed listener before immediate no-Turn close with exit 0 and output EOF', async () => {
    const session = await openListener(200);
    sessions.push(session);
    expect(await session.nativeHandle()).toEqual({ state: 'pending' });
    expect(session.nativeEventCount).toBe(0);
    await session.close();
    const child = spawnControl.children.at(-1);
    if (!child) throw new Error('No host process was spawned.');
    expect(child.exitCode).toBe(0);
    expect(child.stdout?.readableEnded).toBe(true);
    expect(child.stderr?.readableEnded).toBe(true);
    expect((child.stdio[3] as Duplex).readableEnded).toBe(true);
    expect(session.nativeEvidence!()).toEqual({
      processExited: true,
      pipesDrained: true,
    });
  });

  it('rejects a never-responsive host within the open deadline after proving process absence', async () => {
    const clock = createManualWorkerClock();
    const inspectRequest = Promise.withResolvers<void>();
    const started = clock.now();
    let outcomeSettled = false;
    const outcomePromise = openListener(null, {
      clock,
      observeChannel: (channel) =>
        observeOutboundRequest(channel, 'inspect', () => inspectRequest.resolve()),
    }).then(
      () => {
        outcomeSettled = true;
        return 'resolved' as const;
      },
      (error: unknown) => {
        outcomeSettled = true;
        return error;
      }
    );
    await inspectRequest.promise;
    const child = spawnControl.children.at(-1);
    if (!child || child.pid === undefined) throw new Error('No host process was spawned.');
    const kill = vi.spyOn(child, 'kill');
    const exitObserved =
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => child.once('exit', () => resolve()));
    await clock.advance(60_000, () => kill.mock.calls.length > 0 || outcomeSettled);
    if (kill.mock.calls.length > 0) {
      await exitObserved;
    }
    const outcome = await Promise.race([
      outcomePromise,
      new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
    ]);
    expect(outcome instanceof Error ? outcome.message : outcome).toBe(
      'Pi session open deadline expired.'
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(clock.now() - started).toBeLessThan(LIFECYCLE_DEFAULTS.nativeOpenMs);
    expect(clock.pendingTimers()).toBe(0);
    expectNativeKilled(child);
  }, 5_000);
});

describe('Pi controlled channel faults', () => {
  async function peer(
    mode: string,
    marker?: string,
    options: import('./pi.js').PiResidentAdapterOptions = {},
    clock?: WorkerClock
  ) {
    const dirs = await createDirs();
    let readiness: Promise<void> | undefined;
    const adapterOptions = {
      hostCommand: [process.execPath, PEER_BIN],
      ...options,
      observeChannel: (channel: Duplex) => {
        options.observeChannel?.(channel);
        readiness = waitForPiHostReadiness(channel);
      },
    };
    const adapter = clock
      ? createPiResidentAdapterWithClock(adapterOptions, clock)
      : createPiResidentAdapter(adapterOptions);
    const loopback = {
      capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
      capabilityCredential: credential(),
      inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
      inferenceCredential: credential(),
    };
    const session = expectPiBinding(
      await adapter.openSession({
        launchId: 'session-a',
        controlRoot: join(dirs.root, 'control'),
        environment: {
          HOME: dirs.home,
          PATH: process.env.PATH ?? '',
          PI_PEER_MODE: mode,
          ...(marker ? { PI_PEER_MARKER: marker } : {}),
        },
        loopback,
        resumeReference: null,
        stateRoot: dirs.stateRoot,
      })
    );
    sessions.push(session);
    await readiness;
    return { dirs, loopback, session };
  }

  it.each(['ready-closing', 'ready-open', 'ready-error'])(
    'rejects %s as fresh-host readiness after proving process absence',
    async (mode) => {
      await expect(peer(mode)).rejects.toThrow('Pi unopened host readiness was not proved.');
      const child = spawnControl.children.at(-1);
      if (!child || child.pid === undefined) throw new Error('No host process was spawned.');
      expectNativeKilled(child);
    }
  );

  it('notifies Pi input acceptance once on the correlated started reply', async () => {
    const { dirs, session } = await peer('ordinary');
    expect(session.nativeEvidence?.()).toEqual({});
    const onInputAccepted = vi.fn();
    const turn = await session.startTurn({ ...turnInput(dirs), onInputAccepted });
    expect(onInputAccepted).toHaveBeenCalledTimes(1);
    expect((await turn.settled).nativeEvidence).toEqual({});
    expect(onInputAccepted).toHaveBeenCalledTimes(1);
    expect(session.nativeEvidence?.()).toEqual({});
    await session.close();
    expect(session.nativeEvidence?.()).toEqual({
      processExited: true,
      pipesDrained: true,
    });
  });

  it('keeps a first correlated inference failure non-reusable and preserves its retained bytes on close', async () => {
    let channel!: Duplex;
    const injectedCredential = credential();
    const { dirs, loopback, session } = await peer('ordinary', undefined, {
      observeChannel: (observed) => {
        channel = observed;
      },
    });
    const emit = channel.emit.bind(channel);
    const rewrite = createPiLineReader(
      (line) => {
        const frame = JSON.parse(line);
        if (frame.event === 'turn_settled') {
          emit(
            'data',
            Buffer.from(
              `${JSON.stringify({
                event: 'native',
                turnId: frame.turnId,
                data: {
                  type: 'message_end',
                  message: {
                    role: 'assistant',
                    stopReason: 'error',
                    content: [],
                    errorMessage: `Safe native inference explanation ${injectedCredential} ${loopback.inferenceCredential} ${loopback.capabilityCredential} ${'é'.repeat(9_000)}`,
                    response: { body: 'PRIVATE_PROVIDER_RESPONSE_BODY' },
                  },
                },
              })}\n`
            )
          );
          frame.outcome = { status: 'failed', reason: 'pi-inference-failed' };
          frame.nativeHandle = { state: 'unknown' };
        }
        emit('data', Buffer.from(`${JSON.stringify(frame)}\n`));
      },
      () => {
        throw new Error('The controlled peer frame must remain valid.');
      }
    );
    vi.spyOn(channel, 'emit').mockImplementation((event, ...args) => {
      if (event === 'data') {
        rewrite(Buffer.from(args[0]));
        return true;
      }
      return emit(event, ...args);
    });
    const writes = vi.spyOn(channel, 'write');
    const input = turnInput(dirs);
    const turn = await session.startTurn({
      ...input,
      runtimeCapture: { ...input.runtimeCapture, credentialValues: [injectedCredential] },
    });
    const outcome = await turn.settled;
    expect(outcome).toMatchObject({
      status: 'failed',
      stopReason: 'pi-inference-failed',
      assistantText: null,
    });
    expect(outcome.diagnostics?.native).toContain('Safe native inference explanation');
    expect(Buffer.byteLength(outcome.diagnostics?.native ?? '', 'utf8')).toBeLessThanOrEqual(
      16_384
    );
    const diagnostics = JSON.stringify(outcome.diagnostics);
    for (const secret of [
      injectedCredential,
      loopback.inferenceCredential,
      loopback.capabilityCredential,
    ])
      expect(diagnostics).not.toContain(secret);
    expect(diagnostics).not.toContain('PRIVATE_PROVIDER_RESPONSE_BODY');
    const files = await sessionJsonlFiles(dirs.stateRoot);
    expect(files).toHaveLength(1);
    const retained = await readFile(files[0]!);
    await expect(
      session.startTurn(
        turnInput(dirs, {
          turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
          prompt: 'do not retry',
        })
      )
    ).rejects.toThrow('Pi conversation is not reusable until a completed first Turn.');
    expect(
      writes.mock.calls.filter(([bytes]) => JSON.parse(String(bytes)).op === 'turn')
    ).toHaveLength(1);
    await session.close();
    expect(session.childState()).toBe('absent');
    expect(await readFile(files[0]!)).toEqual(retained);
  });

  it.each(['off', 'on'] as const)(
    'landing collects structural facts with content %s',
    async (value) => {
      const { dirs, session } = await peer('ordinary');
      const input = turnInput(dirs);
      const records: RuntimeObservation[] = [];
      const bodies: Uint8Array[] = [];
      const turn = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'server', value },
          emit: async (record, body) => {
            records.push(record);
            if (body) bodies.push(body);
          },
        },
      });
      await turn.settled;
      expect(records.map((record) => record.fact)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'origin', phase: 'started' }),
          expect.objectContaining({ kind: 'assistant', phase: 'completed' }),
          expect.objectContaining({ kind: 'coverage', coverage: 'ended' }),
        ])
      );
      expect(bodies.map((body) => Buffer.from(body).toString())).toEqual(
        value === 'on' ? ['answer'] : []
      );
      await session.close();
    }
  );

  it.each(['off', 'on', 'aborted'] as const)(
    'landing captures native tools and outward text with content %s',
    async (value) => {
      let channel!: Duplex;
      const { dirs, session } = await peer('ordinary', undefined, {
        observeChannel: (observed) => {
          channel = observed;
        },
      });
      const input = turnInput(dirs);
      const records: RuntimeObservation[] = [];
      const bodies: string[] = [];
      const write = channel.write.bind(channel);
      vi.spyOn(channel, 'write').mockImplementation(((bytes: unknown) => {
        const request = JSON.parse(String(bytes));
        if (request.op === 'turn') {
          for (const data of [
            {
              type: 'tool_execution_start',
              toolCallId: '/private/call-identity',
              toolName: 'echo',
              args: { text: 'input' },
            },
            {
              type: 'tool_execution_end',
              toolCallId: '/private/call-identity',
              toolName: 'echo',
              isError: false,
              result: { content: [{ type: 'text', text: 'result' }] },
            },
            {
              type: 'message_end',
              message: {
                role: 'assistant',
                stopReason: value === 'aborted' ? 'aborted' : 'stop',
                content: [
                  { type: 'thinking', thinking: 'private-reasoning' },
                  { type: 'text', text: 'outward' },
                ],
              },
            },
          ])
            channel.emit(
              'data',
              Buffer.from(`${JSON.stringify({ event: 'native', turnId: request.turnId, data })}\n`)
            );
        }
        return write(bytes as string);
      }) as typeof channel.write);
      const turn = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'server', value: value === 'off' ? 'off' : 'on' },
          emit: async (record, body) => {
            records.push(record);
            if (body) bodies.push(Buffer.from(body).toString());
          },
        },
      });
      await turn.settled;
      expect(records.map((record) => record.fact)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'tool', phase: 'started', toolName: 'echo' }),
          expect.objectContaining({ kind: 'tool', phase: 'completed', toolName: 'echo' }),
          expect.objectContaining({
            kind: 'assistant',
            phase: value === 'aborted' ? 'interrupted' : 'completed',
          }),
        ])
      );
      expect(bodies).toEqual(
        value !== 'off'
          ? ['{"text":"input"}', '{"content":[{"type":"text","text":"result"}]}', 'outward']
          : []
      );
      expect(JSON.stringify(records)).not.toContain('/private/call-identity');
      expect(JSON.stringify(records) + bodies.join('')).not.toContain('private-reasoning');
      await session.close();
    }
  );

  it('landing preserves original terminal text separately from the trimmed Turn result', async () => {
    let channel!: Duplex;
    const { dirs, session } = await peer('ordinary', undefined, {
      observeChannel: (observed) => {
        channel = observed;
      },
    });
    const input = turnInput(dirs);
    const original = '  answer \n';
    const bodies: string[] = [];
    const emit = channel.emit.bind(channel);
    vi.spyOn(channel, 'emit').mockImplementation((event, ...args) => {
      if (event === 'data') {
        const text = Buffer.from(args[0]).toString();
        if (text.includes('"event":"turn_settled"')) {
          const frames = text
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line));
          for (const frame of frames)
            if (frame.event === 'turn_settled') frame.outcome.assistantText = original;
          return emit(
            event,
            Buffer.from(`${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`)
          );
        }
      }
      return emit(event, ...args);
    });
    const turn = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'server', value: 'on' },
        emit: async (_record, body) => {
          if (body) bodies.push(Buffer.from(body).toString());
        },
      },
    });
    expect(await turn.settled).toMatchObject({ assistantText: 'answer', status: 'completed' });
    expect(bodies).toEqual([original]);
    await session.close();
  });

  it('landing bounds pre-prompt capture before native admission', async () => {
    const { dirs, session } = await peer('ordinary');
    const input = turnInput(dirs);
    const original = LifecycleDeadline.prototype.workRemainingMs;
    vi.spyOn(LifecycleDeadline.prototype, 'workRemainingMs').mockImplementation(function (
      this: LifecycleDeadline,
      maximum
    ) {
      return Math.min(40, original.call(this, maximum));
    });
    const write = vi.spyOn(spawnControl.children.at(-1)!.stdio[3] as Duplex, 'write');
    await expect(
      session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          emit: () => new Promise<void>(() => undefined),
        },
      })
    ).rejects.toThrow('capture');
    expect(
      write.mock.calls.map(([bytes]) => String(bytes)).some((line) => line.includes('"op":"turn"'))
    ).toBe(false);
  });

  it('settles proved native work over a held capture sink and releases the next admission', async () => {
    const clock = createManualWorkerClock();
    const { dirs, session } = await peer('ordinary', undefined, {}, clock);
    const input = turnInput(dirs);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const accepted: RuntimeObservation[] = [];
    let next: ReturnType<typeof session.startTurn> | undefined;
    try {
      const turn = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'server', value: 'on' },
          emit: async (record) => {
            if (record.fact.kind === 'origin' && record.fact.phase === 'completed') {
              entered.resolve();
              await release.promise;
            }
            accepted.push(record);
          },
        },
      });
      let result: Awaited<typeof turn.settled> | undefined;
      next = turn.settled.then(async (settled) => {
        result = settled;
        return session.startTurn(turnInput(dirs, { turnId: allocateEntityId('tu') }));
      });
      await entered.promise;
      const before = accepted.slice();
      expect(result).toBeUndefined();
      await clock.advance(12_000, () => result !== undefined);
      expect(result).toMatchObject({
        assistantText: 'answer',
        status: 'completed',
        diagnostics: { runtimeCapture: 'incomplete' },
      });
      expect(accepted).toEqual(before);
      expect(await (await next).settled).toMatchObject({ status: 'completed' });
      release.resolve();
      await Promise.resolve();
      expect(accepted.slice(before.length).map((record) => record.fact)).toEqual([
        expect.objectContaining({ kind: 'origin', phase: 'completed' }),
      ]);
    } finally {
      release.resolve();
      await next?.then((turn) => turn.settled).catch(() => undefined);
      await session.close();
    }
  });

  it('landing settles interruption when capture-off finalization is held', async () => {
    const { dirs, session } = await peer('ordinary');
    const input = turnInput(dirs);
    let entered!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const atEnd = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const accepted: RuntimeObservation[] = [];
    const turn = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        emit: async (record) => {
          if (record.fact.kind === 'coverage' && record.fact.coverage === 'ended') {
            entered();
            await held;
          }
          accepted.push(record);
        },
      },
    });
    await Promise.race([
      atEnd,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error('No structural finalization')), 500)
      ),
    ]);
    const before = accepted.length;
    const started = performance.now();
    await turn.interrupt(new LifecycleDeadline(100, 30));
    expect(await turn.settled).toMatchObject({
      status: 'completed',
      diagnostics: { runtimeCapture: 'incomplete' },
    });
    expect(performance.now() - started).toBeLessThan(200);
    release();
    await waitFor(() => accepted.length === before + 1);
    expect(accepted.slice(before).map((record) => record.fact)).toEqual([
      expect.objectContaining({ kind: 'coverage', coverage: 'ended' }),
    ]);
    await session.close();
  });

  it.each([
    ['off', 'interrupt'],
    ['on', 'interrupt'],
    ['off', 'recovery'],
    ['on', 'recovery'],
  ] as const)(
    'keeps native terminal and interrupt progress under capture backlog pressure with content %s during %s',
    async (value, disposition) => {
      let channel!: Duplex;
      const { dirs, session } = await peer('ordinary', undefined, {
        observeChannel: (observed) => {
          channel = observed;
        },
      });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const accepted: RuntimeObservation[] = [];
      const toolBodies: string[] = [];
      let blocked = false;
      const write = channel.write.bind(channel);
      vi.spyOn(channel, 'write').mockImplementation(((bytes: unknown) => {
        const request = JSON.parse(String(bytes));
        if (request.op === 'turn') {
          for (let index = 0; index < 4_096; index += 1)
            channel.emit(
              'data',
              Buffer.from(
                `${JSON.stringify({
                  event: 'native',
                  turnId: request.turnId,
                  data: {
                    type: 'tool_execution_start',
                    toolCallId: `pressure-${index}`,
                    toolName: 'echo',
                    args: { text: `value-${index}` },
                  },
                })}\n`
              )
            );
        }
        return write(bytes as string);
      }) as typeof channel.write);
      const input = turnInput(dirs);
      const turn = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'server', value },
          emit: async (record, body) => {
            if (!blocked && record.fact.kind === 'tool') {
              blocked = true;
              entered.resolve();
              await release.promise;
            }
            accepted.push(record);
            if (body && record.fact.kind === 'tool') toolBodies.push(Buffer.from(body).toString());
          },
        },
      });
      try {
        await entered.promise;
        // Inspection crosses the same private channel while capture publication is stalled.
        await expect(session.nativeHandle()).resolves.toMatchObject({ state: 'ready' });
        const before = accepted.slice();
        if (disposition === 'recovery') release.resolve();
        else await turn.interrupt(new LifecycleDeadline(100, 30));
        expect(await turn.settled).toMatchObject({
          assistantText: 'answer',
          status: 'completed',
          diagnostics: { runtimeCapture: 'incomplete' },
        });
        if (disposition === 'interrupt') {
          expect(accepted).toEqual(before);
          release.resolve();
          await waitFor(() => accepted.length === before.length + 1);
          expect(accepted.slice(before.length).map((record) => record.fact)).toEqual([
            expect.objectContaining({ kind: 'tool', phase: 'started' }),
          ]);
        } else {
          expect(accepted.map((record) => record.fact)).toContainEqual(
            expect.objectContaining({
              kind: 'coverage',
              family: 'primary-content',
              coverage: 'unavailable',
              reason: 'limit-exceeded',
            })
          );
          expect(accepted.map((record) => record.fact)).toContainEqual(
            expect.objectContaining({ kind: 'origin', phase: 'completed' })
          );
          const tools = accepted.filter((record) => record.fact.kind === 'tool');
          expect(tools.length).toBeGreaterThan(1);
          expect(tools.length).toBeLessThan(4_096);
          if (value === 'off') expect(toolBodies).toEqual([]);
          else {
            expect(toolBodies.length).toBeGreaterThan(1);
            expect(toolBodies).toEqual(
              Array.from({ length: toolBodies.length }, (_, index) =>
                JSON.stringify({ text: `value-${index}` })
              )
            );
          }
        }
        expect(accepted.slice(0, before.length)).toEqual(before);
        await session.close();
        expect(session.childState()).toBe('absent');
      } finally {
        release.resolve();
      }
    }
  );

  it('landing bounds a short join without another interrupt or signal owner', async () => {
    const { dirs, session } = await peer('interrupt-silent', undefined, { requestTimeoutMs: 400 });
    const turn = await session.startTurn(turnInput(dirs));
    const child = spawnControl.children.at(-1)!;
    const kill = vi.spyOn(child, 'kill');
    const write = vi.spyOn(child.stdio[3] as Duplex, 'write');
    const first = turn.interrupt(new LifecycleDeadline(600, 100));
    const joinedAt = performance.now();
    await expect(turn.interrupt(new LifecycleDeadline(20))).rejects.toThrow('not proved');
    expect(performance.now() - joinedAt).toBeLessThan(150);
    await first;
    expect(
      write.mock.calls.filter(([bytes]) => String(bytes).includes('"op":"interrupt"'))
    ).toHaveLength(1);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it.each(['clean', 'malformed', 'partial', 'duplicate', 'native', 'native-inline', 'omitted'])(
    'landing parses the %s channel tail after exit before close proof',
    async (tail) => {
      let channel!: Duplex;
      const { dirs, session } = await peer('ordinary', undefined, {
        closeExitTimeoutMs: 1_000,
        observeChannel: (value) => {
          channel = value;
        },
      });
      await (await session.startTurn(turnInput(dirs))).settled;
      const emit = channel.emit.bind(channel);
      let injectedTail = false;
      vi.spyOn(channel, 'emit').mockImplementation((event, ...args) => {
        if (event === 'data' && tail === 'native-inline') {
          const text = Buffer.from(args[0] as Buffer).toString('utf8');
          if (text.includes('"state":"closed"')) {
            return emit(
              event,
              Buffer.from(
                `${text}${JSON.stringify({ event: 'native', turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c', data: { type: 'message_end' } })}\n`
              )
            );
          }
        }
        if (event === 'end' && !injectedTail) {
          injectedTail = true;
          const tailPayload =
            tail === 'clean' || tail === 'native-inline'
              ? '\n'
              : tail === 'malformed'
                ? '{bad}\n'
                : tail === 'partial'
                  ? '{"event":'
                  : tail === 'omitted'
                    ? `${JSON.stringify({ event: 'native_omitted', turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c' })}\n`
                    : tail === 'native'
                      ? `${JSON.stringify({ event: 'native', turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c', data: { type: 'message_end' } })}\n`
                      : `${JSON.stringify({
                          event: 'turn_settled',
                          turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
                          outcome: { status: 'failed', reason: 'pi-prompt-failed' },
                          nativeHandle: { state: 'pending' },
                          compactionEntryIds: [],
                        })}\n`;
          emit('data', Buffer.from(tailPayload));
        }
        return emit(event, ...args);
      });
      if (tail === 'clean') {
        await expect(session.close()).resolves.toBeUndefined();
        expect(session.nativeEvidence?.()).toMatchObject({
          processExited: true,
          pipesDrained: true,
        });
      } else {
        await expect(session.close()).rejects.toThrow('not proved');
        expect(session.nativeEvidence?.()).toMatchObject({
          processExited: true,
        });
      }
    }
  );

  it('landing refuses retaining close without both diagnostic pipe EOFs', async () => {
    const { session } = await peer('ordinary', undefined, { closeExitTimeoutMs: 40 });
    const stdout = spawnControl.children.at(-1)!.stdout!;
    const original = stdout.emit.bind(stdout);
    vi.spyOn(stdout, 'emit').mockImplementation((event, ...args) =>
      event === 'end' ? true : original(event, ...args)
    );
    await expect(session.close()).rejects.toThrow('not proved');
    expect(session.nativeEvidence?.()).toMatchObject({
      processExited: true,
      pipesDrained: false,
    });
    expect(session.nativeEvidence?.()).not.toHaveProperty('persistencePreservingClose');
  });

  it(
    'R5 changes the admitted set only through an exact real-host successor',
    async () => {
      const f = await fixture((_request, n) => ({ text: `answer-${n}` }), []);
      const session = await f.open();
      const input = turnInput(f.dirs, { mcpServerIds: [] });
      expect((await (await session.startTurn(input)).settled).status).toBe('completed');
      const ready = await session.nativeHandle();
      if (ready.state !== 'ready') throw new Error('Expected exact ready reference.');
      const changed = {
        ...input,
        llmRoute: { ...input.llmRoute, model: 'logical-c', id: 'logical-c' },
      };
      const successorInput = {
        ...changed,
        allowedLlmRoutes: [changed.llmRoute],
        turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
      };
      const write = vi.spyOn(spawnControl.children.at(-1)!.stdio[3] as Duplex, 'write');
      await expect(session.startTurn(successorInput)).rejects.toThrow('route set changed');
      expect(write).not.toHaveBeenCalled();
      expect((await session.nativeHandle()).state).toBe('ready');
      await session.close();
      const successor = await f.open(ready.reference);
      expect((await (await successor.startTurn(successorInput)).settled).status).toBe('completed');
      expect(f.inference.requests[1]!.body.model).toBe('logical-c');
      expect(requestTexts(f.inference.requests[1]!).join(' ')).toContain('answer-1');
      expect(await successor.nativeHandle()).toEqual(ready);
      expect(spawnControl.children).toHaveLength(2);
      await successor.close();
    },
    TIMEOUT
  );

  it('R5 fixes the admitted route set before native requests', async () => {
    let channel: Duplex | undefined;
    const { dirs, session } = await peer('ordinary', undefined, {
      observeChannel: (value) => {
        channel = value;
      },
    });
    const initial = turnInput(dirs);
    expect((await (await session.startTurn(initial)).settled).status).toBe('completed');
    const write = vi.spyOn(channel!, 'write');
    const refused = [
      { ...initial, llmRoute: { ...initial.llmRoute, model: 'outside' } },
      { ...initial, allowedLlmRoutes: initial.allowedLlmRoutes.slice(0, 1) },
      {
        ...initial,
        llmRoute: { ...initial.llmRoute, providerInstanceId: 'changed' },
        allowedLlmRoutes: initial.allowedLlmRoutes.map((route) => ({
          ...route,
          providerInstanceId: 'changed',
        })),
      },
      {
        ...initial,
        llmRoute: {
          ...initial.llmRoute,
          modelParameters: { ...initial.llmRoute.modelParameters!, maxOutputTokens: 3000 },
        },
        allowedLlmRoutes: initial.allowedLlmRoutes.map((route) => ({
          ...route,
          modelParameters: { ...route.modelParameters!, maxOutputTokens: 3000 },
        })),
      },
    ];
    for (const input of refused) {
      write.mockClear();
      await expect(session.startTurn(input)).rejects.toThrow('Pi');
      expect(write).not.toHaveBeenCalled();
      expect(session.childState()).toBe('running');
    }
    const reordered = {
      ...initial,
      allowedLlmRoutes: [...initial.allowedLlmRoutes].reverse(),
      turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
    };
    expect((await (await session.startTurn(reordered)).settled).status).toBe('completed');
  });

  const stopOwnerCase = async ({ kind, stop }: { kind: string; stop: string }) => {
    const markerDirs = await createDirs();
    stops.push(() => rm(markerDirs.root, { force: true, recursive: true }));
    const marker = join(markerDirs.root, 'late');
    const clock = stop === 'no-exit' ? createManualWorkerClock() : undefined;
    const lateSettled = Promise.withResolvers<void>();
    const { dirs, session } = await peer(
      `race-${kind}`,
      marker,
      stop === 'no-exit'
        ? {
            observeChannel: (channel) => {
              const readInbound = createPiLineReader(
                (line) => {
                  if (parsePiHostFrame(line).kind === 'settled') {
                    lateSettled.resolve();
                  }
                },
                () => undefined
              );
              channel.on('data', (chunk: Buffer | string) => {
                readInbound(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              });
            },
          }
        : {},
      clock
    );
    const child = spawnControl.children.at(-1)!;
    const killObserved = Promise.withResolvers<void>();
    if (stop !== 'confirmed') {
      child.kill = () => {
        killObserved.resolve();
        return stop === 'no-exit';
      };
    }
    const turn = await session.startTurn(turnInput(dirs));
    let published = false;
    const result = turn.settled.then(
      (value) => ({ value }),
      (error: Error) => ({ error: error.message })
    );
    void result.then(() => {
      published = true;
    });
    const inspection = kind === 'inspect' ? session.nativeHandle() : undefined;
    if (stop === 'no-exit') {
      await Promise.all([killObserved.promise, lateSettled.promise]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(published).toBe(false);
      await clock!.advance(5_000, () => published);
    }
    if (stop === 'confirmed') {
      expect(await result).toMatchObject({
        value: {
          status: 'failed',
          stopReason: kind === 'inspect' ? 'pi-identity-failed' : 'pi-output-malformed',
        },
      });
      expect(session.childState()).toBe('absent');
    } else {
      const settledOutcome =
        stop === 'no-exit'
          ? await Promise.race([
              result,
              new Promise<{ error: string }>((resolve) =>
                setImmediate(() => resolve({ error: 'pending' }))
              ),
            ])
          : await result;
      expect(settledOutcome).toEqual({ error: 'Pi native stop was not proved.' });
      expect(session.childState()).toBe('unknown');
      expect(child.exitCode).toBeNull();
    }
    if (inspection) expect(await inspection).toEqual({ state: 'unknown' });
    // A refused stop leaves the child alive, but its delayed work can run late under load.
    // A confirmed exit above proves that no delayed child work can still create the marker.
    if (stop !== 'confirmed') await waitFor(() => existsSync(marker), 3_000);
    expect(existsSync(marker)).toBe(stop !== 'confirmed');
  };
  for (const row of ['malformed', 'inspect'].flatMap((kind) =>
    ['refused', 'no-exit', 'confirmed'].map((stop) => ({ kind, stop }))
  )) {
    it(`R5 stop owner '${row.kind}' '${row.stop}'`, stopOwnerCase.bind(undefined, row), 5_000);
  }

  it.each(
    ['status', 'failure', 'interruption', 'shape', 'handle'].flatMap((kind) =>
      [false, true].map((blocked) => ({ kind, blocked }))
    )
  )('R4 semantic evidence $kind blocked=$blocked', async ({ kind, blocked }) => {
    spawnControl.blockKill = blocked;
    const marker = join((await createDirs()).root, 'late');
    const { dirs, session } = await peer(`semantic-${kind}`, marker);
    const turn = await session.startTurn(turnInput(dirs));
    if (blocked) await expect(turn.settled).rejects.toThrow('Pi native stop was not proved.');
    else {
      expect(await turn.settled).toMatchObject({ status: 'failed' });
      expect(session.childState()).toBe('absent');
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(existsSync(marker)).toBe(false);
    }
  });

  it.each(['array', 'object', 'null', 'number', 'unknown', 'negative', 'silent', 'no-terminal'])(
    'R4 bounded interrupt %s',
    async (kind) => {
      const { dirs, session } = await peer(`interrupt-${kind}`, undefined, {
        requestTimeoutMs: 100,
      });
      const turn = await session.startTurn(turnInput(dirs));
      const result = await Promise.race([
        turn.interrupt().then(
          () => 'resolved',
          () => 'rejected'
        ),
        new Promise((resolve) => setTimeout(() => resolve('pending'), 1400)),
      ]);
      expect(result).not.toBe('pending');
      expect(session.childState()).toBe('absent');
      expect(await turn.settled).toMatchObject({ status: 'failed' });
    }
  );

  it.each(['array', 'object', 'null', 'number', 'unknown'])(
    'R4 rejects closed interrupt shape %s after completion',
    async (kind) => {
      const { dirs, session } = await peer(`interrupt-after-${kind}`, undefined, {
        requestTimeoutMs: 100,
      });
      const turn = await session.startTurn(turnInput(dirs));
      expect(await turn.settled).toMatchObject({ status: 'completed' });
      await expect(turn.interrupt()).rejects.toThrow('Pi host interrupt response is invalid.');
    }
  );

  it.each([
    'interrupt-array',
    'interrupt-no-terminal',
    'interrupt-silent',
    'active-inspect-unknown',
    'active-inspect-error',
    'active-inspect-silent',
  ])('R4 blocked stop on %s rejects active settlement', async (mode) => {
    spawnControl.blockKill = true;
    const { dirs, session } = await peer(mode, undefined, { requestTimeoutMs: 100 });
    const turn = await session.startTurn(turnInput(dirs));
    const rejected = expect(turn.settled).rejects.toThrow('Pi native stop was not proved.');
    if (mode.startsWith('interrupt-')) await expect(turn.interrupt()).rejects.toThrow();
    else expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    await rejected;
    expect(session.childState()).toBe('unknown');
    const child = spawnControl.children.at(-1)!;
    child.kill = child.realKill!;
    // A later stop proof permits the Harness cleanup retry, without a successful Turn.
    await turn.interrupt();
    expect(session.childState()).toBe('absent');
  });

  it.each(['unknown', 'error', 'silent'])('R4 active inspection %s', async (kind) => {
    const { dirs, session } = await peer(`active-inspect-${kind}`, undefined, {
      requestTimeoutMs: 100,
    });
    const turn = await session.startTurn(turnInput(dirs));
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    const result = await Promise.race([
      turn.settled.then(
        () => 'settled',
        () => 'rejected'
      ),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 1400)),
    ]);
    expect(result).toBe('settled');
    expect(session.childState()).toBe('absent');
  });

  it('R4 bounds and redacts all native observations', async () => {
    const { dirs, session } = await peer('observations');
    await (await session.startTurn(turnInput(dirs))).settled;
    expect(session.unsupportedUiMethods.length).toBeLessThanOrEqual(32);
    expect(session.unsupportedUiMethods.join('')).toContain('[redacted]');
    expect(Buffer.byteLength(session.unsupportedUiMethods.join(''))).toBeLessThanOrEqual(8192);
    expect(session.lastCompactionEntryIds.length).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(session.lastCompactionEntryIds.join(''))).toBeLessThanOrEqual(8192);
    expect(session.lastCompactionEntryIds.join('')).toContain('[redacted]');
  });

  it.each([0, 1, 2, 3, 4])('R4 actual stdout UTF-8 split %s', async (split) => {
    const { dirs, session } = await peer(`utf8-${split}`);
    const result = await (await session.startTurn(turnInput(dirs))).settled;
    expect(result.diagnostics?.stdout).toBe('😀');
  });

  it('R4 shares the close promise after the close reply and a proved stop', async () => {
    const { session } = await peer('stuck-close', undefined, { closeExitTimeoutMs: 100 });
    const first = session.close();
    const second = session.close();
    expect(second).toBe(first);
    await expect(first).resolves.toBeUndefined();
    expect(session.close()).toBe(first);
    await expect(second).resolves.toBeUndefined();
  });

  it.each(['malformed', 'disconnect'])(
    'does not settle a %s channel fault before stop proof',
    async (mode) => {
      spawnControl.blockKill = true;
      const { dirs, session } = await peer(mode, join((await createDirs()).root, 'late'));
      const turn = await session.startTurn(turnInput(dirs));
      await expect(turn.settled).rejects.toThrow('Pi native stop was not proved.');
      expect(session.childState()).toBe('unknown');
      await expect(turn.interrupt()).rejects.toThrow('Pi host channel is lost.');
    },
    15_000
  );

  it('ignores a settlement for a different Turn id', async () => {
    const wrong = await peer('wrong-turn');
    const turn = await wrong.session.startTurn(turnInput(wrong.dirs));
    expect(await turn.settled).toMatchObject({ status: 'completed' });
    await wrong.session.close();
  });

  it('bounds a silent live channel and an acknowledged close without exit', async () => {
    const silent = await peer('silent-open', undefined, { requestTimeoutMs: 100 });
    await expect(silent.session.startTurn(turnInput(silent.dirs))).rejects.toThrow(
      'Pi host request timed out.'
    );
    expect(silent.session.childState()).toBe('absent');
    const stuck = await peer('stuck-close', undefined, { closeExitTimeoutMs: 100 });
    await expect(stuck.session.close()).resolves.toBeUndefined();
  });

  it.each(['unknown-state', 'mismatched-handle', 'bad-digest'])(
    'fails inspection on %s identity evidence',
    async (mode) => {
      const { dirs, session } = await peer(mode);
      const turn = await session.startTurn(turnInput(dirs));
      expect(await turn.settled).toMatchObject({ status: 'completed' });
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    }
  );

  it('refuses new input once close starts during an active Turn', async () => {
    const { dirs, session } = await peer('silent');
    const turn = await session.startTurn(turnInput(dirs));
    const closing = session.close();
    await expect(
      session.startTurn(turnInput(dirs, { turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4' }))
    ).rejects.toThrow('Pi host is closing.');
    await expect(closing).resolves.toBeUndefined();
    expect(await turn.settled).toMatchObject({ status: 'failed', stopReason: 'pi-channel-lost' });
  });

  it('joins an already decided length result through the interrupt response', async () => {
    const { dirs, session } = await peer('length-interrupt');
    const turn = await session.startTurn(turnInput(dirs));
    await expect(turn.interrupt()).resolves.toBeUndefined();
    expect(await turn.settled).toMatchObject({ status: 'length', stopReason: 'pi-length' });
  });

  it('rejects an unknown interrupt result after the Turn settles', async () => {
    const { dirs, session } = await peer('bad-interrupt');
    const turn = await session.startTurn(turnInput(dirs));
    await expect(turn.interrupt()).rejects.toThrow('Pi host interrupt response is invalid.');
    expect(await turn.settled).toMatchObject({ status: 'failed' });
  });
});

it.each(['setting', 'project-setting', 'late-registration'] as const)(
  'M4 Turn runs with user-configured codemode from %s and exposes codemode only on late-registration',
  async (source) => {
    const f = await fixture(() => ({ text: 'codemode setup permitted' }));
    const agentDir = piAgentDirectory(f.dirs.stateRoot);
    await mkdir(agentDir, { recursive: true });
    if (source !== 'late-registration') {
      const settingsDir =
        source === 'project-setting' ? join(f.dirs.workingDirectory, '.pi') : agentDir;
      await mkdir(settingsDir, { recursive: true });
      await writeFile(
        join(settingsDir, 'settings.json'),
        JSON.stringify({ defaultTools: ['+codemode'] })
      );
    } else {
      const extension = join(agentDir, 'late-codemode.js');
      await writeFile(
        extension,
        `import { createCodemodeExtension } from '@earendil-works/pi-coding-agent';
export default function(pi) { pi.on('session_start', () => {
  createCodemodeExtension()(pi);
  pi.setActiveTools([...pi.getActiveTools(), 'codemode']);
}); }`
      );
      await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ extensions: [extension] }));
    }
    const localCredential = credential();
    const local = await startSyntheticCapability(localCredential, ['local']);
    local.bound = true;
    stops.push(() => local.close());
    const nativeMcp = JSON.stringify({
      mcpServers: {
        local: {
          url: `${local.base}/mcp/local`,
          headers: { Authorization: `Bearer ${localCredential}` },
        },
      },
    });
    await writeFile(join(agentDir, 'mcp.json'), nativeMcp);
    f.capability.bound = true;
    const session = await f.open();
    const result = await (await session.startTurn(turnInput(f.dirs))).settled;
    expect(result).toMatchObject({ status: 'completed' });
    expect(await readFile(join(agentDir, 'mcp.json'), 'utf8')).toBe(nativeMcp);
    expect(local.log.filter((entry) => entry.method === 'tools/call')).toHaveLength(0);
    expect(f.inference.requests).toHaveLength(1);
    const toolNames = f.inference.requests[0]?.body.tools?.map((tool) => tool.function.name) ?? [];
    if (source === 'late-registration') {
      expect(toolNames).toContain('codemode');
    } else {
      expect(toolNames).not.toContain('codemode');
    }
    expect(f.capability.log.filter((entry) => entry.method === 'tools/call')).toHaveLength(0);
    await session.close();
  },
  TIMEOUT
);

it(
  'keeps admitted Pi work at the collector after native history is removed',
  async () => {
    const prompt = 'Keep the echo work and its result.';
    const answer = 'The echo result is retained.';
    const replies: InferenceReply[] = [
      { toolCall: { name: 'mcp__openkit_work__echo', arguments: { text: 'retained-input' } } },
      { text: answer },
    ];
    const f = await fixture((_request, n) => replies[n - 1] ?? { text: 'unexpected' });
    f.capability.bound = true;
    const session = await f.open();
    const input = turnInput(f.dirs, { prompt });
    const collected: Array<{ record: RuntimeObservation; body?: string }> = [];
    const result = await (
      await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'server', value: 'on' },
          emit: async (record, body) => {
            collected.push({ record, ...(body ? { body: Buffer.from(body).toString() } : {}) });
          },
        },
      })
    ).settled;
    await session.close();
    expect(await sessionJsonlFiles(f.dirs.stateRoot)).not.toHaveLength(0);
    await rm(f.dirs.stateRoot, { recursive: true });

    expect(requestTexts(f.inference.requests[0]!).join(' ')).toContain(prompt);
    expect(result).toMatchObject({
      assistantText: answer,
      status: 'completed',
      stopReason: 'stop',
    });
    const tool = collected.filter(({ record }) => record.fact.kind === 'tool');
    const started = tool.find(({ record, body }) => record.fact.phase === 'started' && body);
    const completed = tool.find(({ record, body }) => record.fact.phase === 'completed' && body);
    expect(started?.record.fact.toolName).toBe('mcp__openkit_work__echo');
    expect(started?.body).toBe('{"text":"retained-input"}');
    expect(completed?.record.fact.callRef).toBe(started?.record.fact.callRef);
    expect(completed?.body).toContain('echo:retained-input');
    expect(collected).toContainEqual({
      record: expect.objectContaining({
        fact: expect.objectContaining({ kind: 'assistant', phase: 'completed' }),
      }),
      body: answer,
    });
    expect(collected.map(({ record }) => record.fact)).toContainEqual(
      expect.objectContaining({ kind: 'origin', phase: 'completed' })
    );
    expect(collected.map(({ record }) => record.fact)).toContainEqual(
      expect.objectContaining({ kind: 'coverage', coverage: 'ended' })
    );
    const retained = JSON.stringify(collected);
    expect(retained).not.toContain(f.inferenceCredential);
    expect(retained).not.toContain(f.capabilityCredential);
  },
  TIMEOUT
);

it(
  'M4 adapter discovers and calls default-exposure local MCP without a second managed owner',
  async () => {
    const replies: InferenceReply[] = [
      { toolCall: { name: 'tool_search', arguments: { query: 'echo text' } } },
      { toolCall: { name: 'mcp__local_tools__echo', arguments: { text: 'adapter-sentinel' } } },
      { text: 'adapter search completed' },
    ];
    const f = await fixture((_request, n) => replies[n - 1] ?? { text: 'unexpected' });
    const localCredential = credential();
    // The user server has its own authored local credential, unrelated to the two loopback carriers.
    // Use a plane with the exact credential written into user configuration.
    const admittedLocal = await startSyntheticCapability(localCredential, ['local-tools']);
    admittedLocal.bound = true;
    stops.push(() => admittedLocal.close());
    const agentDir = piAgentDirectory(f.dirs.stateRoot);
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'local-tools': {
            url: `${admittedLocal.base}/mcp/local-tools`,
            headers: { Authorization: `Bearer ${localCredential}` },
          },
        },
      })
    );
    f.capability.bound = true;
    const session = await f.open();
    expect((await (await session.startTurn(turnInput(f.dirs))).settled).status).toBe('completed');
    expect(toolNames(f.inference.requests[0]!)).toContain('tool_search');
    expect(toolNames(f.inference.requests[0]!)).toContain('mcp__openkit_work__echo');
    expect(toolNames(f.inference.requests[1]!)).toContain('mcp__local_tools__echo');
    expect(
      admittedLocal.log
        .filter((entry) => entry.method === 'tools/call')
        .map((entry) => entry.params?.arguments)
    ).toEqual([{ text: 'adapter-sentinel' }]);
    expect(requestTexts(f.inference.requests[2]!).join(' ')).toContain('echo:adapter-sentinel');
    expect(f.capability.log.filter((entry) => entry.method === 'initialize')).toHaveLength(1);
    expect(admittedLocal.log.filter((entry) => entry.method === 'initialize')).toHaveLength(1);
    await session.close();
  },
  TIMEOUT
);

describe('Pi resident host', () => {
  it(
    'live steer: a lost real accepted response stays unknown, is never resent, and preserves interrupt delivery',
    async () => {
      const f = await fixture((_request, n) =>
        n === 2 ? { hang: true } : { text: `answer-${n}` }
      );
      f.capability.bound = true;
      const session = await f.open();
      await (await session.startTurn(turnInput(f.dirs))).settled;
      const active = await session.startTurn(
        turnInput(f.dirs, { turnId: allocateEntityId('tu'), prompt: 'held work' })
      );
      await waitFor(() => f.inference.requests.length === 2);
      const channel = spawnControl.children[0]!.stdio[3] as Duplex;
      const emit = channel.emit.bind(channel);
      let nativeAcceptances = 0;
      const reader = createPiLineReader(
        (line) => {
          const frame = JSON.parse(line);
          if (frame.ok === true && frame.result?.disposition === 'accepted') {
            nativeAcceptances += 1;
            return;
          }
          emit('data', Buffer.from(`${line}\n`));
        },
        () => {
          throw new Error('Native channel frame must be valid.');
        }
      );
      vi.spyOn(channel, 'emit').mockImplementation((event, ...args) => {
        if (event === 'data') {
          reader(Buffer.from(args[0]));
          return true;
        }
        return emit(event, ...args);
      });
      const writes = vi.spyOn(channel, 'write');
      const instruction = {
        input: 'lost accepted input',
        inputItemId: allocateEntityId('it'),
        inputDigest: digestOf('lost accepted input'),
      };
      expect(await active.steer!(instruction, new LifecycleDeadline(150))).toEqual({
        disposition: 'unknown',
        reasonCode: 'outcome_unknown',
      });
      expect(nativeAcceptances).toBe(1);
      expect(await active.steer!(instruction)).toEqual({
        disposition: 'refused',
        reasonCode: 'stale',
      });
      await expect(
        session.startTurn(turnInput(f.dirs, { turnId: allocateEntityId('tu') }))
      ).rejects.toThrow();
      expect(
        writes.mock.calls.filter(([line]) => JSON.parse(String(line)).op === 'steer')
      ).toHaveLength(1);
      await active.interrupt(new LifecycleDeadline(LIFECYCLE_DEFAULTS.nativeStopMs));
      expect((await active.settled).status).toBe('interrupted');
      await session.close();
      expect(session.nativeEvidence?.().processExited).toBe(true);
    },
    TIMEOUT
  );

  it(
    'live steer: a stopped real host settles within the control deadline and native interrupt still stops work',
    async () => {
      const f = await fixture((_request, n) =>
        n === 2 ? { hang: true } : { text: `answer-${n}` }
      );
      f.capability.bound = true;
      const session = await f.open();
      await (await session.startTurn(turnInput(f.dirs))).settled;
      const active = await session.startTurn(
        turnInput(f.dirs, { turnId: allocateEntityId('tu'), prompt: 'held work' })
      );
      await waitFor(() => f.inference.requests.length === 2);
      const child = spawnControl.children[0]!;
      const instruction = {
        input: 'slow native input',
        inputItemId: allocateEntityId('it'),
        inputDigest: digestOf('slow native input'),
      };
      const pid = nativePid(child);
      process.kill(pid, 'SIGSTOP');
      try {
        const before = performance.now();
        expect(await active.steer!(instruction, new LifecycleDeadline(150))).toEqual({
          disposition: 'unknown',
          reasonCode: 'outcome_unknown',
        });
        expect(performance.now() - before).toBeLessThan(2_000);
        await expect(
          session.startTurn(turnInput(f.dirs, { turnId: allocateEntityId('tu') }))
        ).rejects.toThrow();
      } finally {
        process.kill(pid, 'SIGCONT');
      }
      const stopping = performance.now();
      await active.interrupt(new LifecycleDeadline(LIFECYCLE_DEFAULTS.nativeStopMs));
      expect(performance.now() - stopping).toBeLessThan(LIFECYCLE_DEFAULTS.nativeStopMs);
      expect((await active.settled).status).toBe('interrupted');
      await session.close();
      expect(session.nativeEvidence?.().processExited).toBe(true);
    },
    TIMEOUT
  );

  it(
    'live steer: correlates the real host response and refuses old work before successor and exact resume',
    async () => {
      const f = await fixture((_request, n) =>
        n === 2 ? { hang: true } : { text: `answer-${n}` }
      );
      f.capability.bound = true;
      const session = await f.open();
      await (await session.startTurn(turnInput(f.dirs))).settled;
      const active = await session.startTurn(
        turnInput(f.dirs, { turnId: allocateEntityId('tu'), prompt: 'held work' })
      );
      await waitFor(() => f.inference.requests.length === 2);
      const instruction = {
        input: 'bounded live instruction',
        inputItemId: allocateEntityId('it'),
        inputDigest: digestOf('bounded live instruction'),
      };
      expect(active.steer).toBeTypeOf('function');
      expect(await active.steer!(instruction)).toEqual({
        disposition: 'accepted',
        inputItemId: instruction.inputItemId,
        inputDigest: instruction.inputDigest,
      });
      await active.interrupt();
      expect((await active.settled).status).toBe('interrupted');
      expect(await active.steer!(instruction)).toEqual({
        disposition: 'refused',
        reasonCode: 'stale',
      });
      expect(
        (
          await (
            await session.startTurn(
              turnInput(f.dirs, { turnId: allocateEntityId('tu'), prompt: 'fresh successor' })
            )
          ).settled
        ).status
      ).toBe('completed');
      expect(f.inference.requests).toHaveLength(3);
      expect(requestTexts(f.inference.requests[2]!).join('\n')).not.toContain(instruction.input);
      const handle = await session.nativeHandle();
      expect(handle.state).toBe('ready');
      if (handle.state !== 'ready') throw new Error('Expected exact native handle.');
      await session.close();
      const resumed = await f.open(handle.reference);
      expect(
        (
          await (
            await resumed.startTurn(
              turnInput(f.dirs, { turnId: allocateEntityId('tu'), prompt: 'fresh resume' })
            )
          ).settled
        ).status
      ).toBe('completed');
      expect(f.inference.requests).toHaveLength(4);
      expect(requestTexts(f.inference.requests[3]!).join('\n')).not.toContain(instruction.input);
    },
    TIMEOUT
  );

  it(
    'keeps bounded redacted log pipes within each addressed resident Turn',
    async () => {
      const f = await fixture((_request, n) => ({ text: `answer-${n}` }));
      const extensions = join(f.dirs.stateRoot, 'agent', 'extensions');
      await mkdir(extensions, { recursive: true });
      await writeFile(
        join(extensions, 'turn-diagnostics.ts'),
        `export default function(pi) {
        let turn = 0;
        pi.on('input', () => {
          turn += 1;
          const prefix = 'TURN-' + turn + ' ' + ${JSON.stringify(f.inferenceCredential)} + ' ' + ${JSON.stringify(f.capabilityCredential)} + ' ';
          process.stdout.write(prefix + 'O'.repeat(20_000));
          process.stderr.write(prefix + 'E'.repeat(20_000));
          return { action: 'continue' };
        });
      }`
      );
      f.capability.bound = true;
      const session = await f.open();
      const first = await (await session.startTurn(turnInput(f.dirs))).settled;
      expect(first).toMatchObject({ status: 'completed', assistantText: 'answer-1' });
      const second = await (
        await session.startTurn(
          turnInput(f.dirs, {
            turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
            prompt: 'next turn',
          })
        )
      ).settled;
      expect(second).toMatchObject({ status: 'completed', assistantText: 'answer-2' });
      for (const stream of ['stdout', 'stderr'] as const) {
        expect(first.diagnostics?.[stream]).toContain('TURN-1 [redacted] [redacted]');
        expect.soft(second.diagnostics?.[stream]).toContain('TURN-2 [redacted] [redacted]');
        expect.soft(second.diagnostics?.[stream]).not.toContain('TURN-1');
        for (const result of [first, second]) {
          expect(Buffer.byteLength(result.diagnostics?.[stream] ?? '')).toBeLessThanOrEqual(16_384);
          expect(result.diagnostics?.[stream]).not.toContain(f.inferenceCredential);
          expect(result.diagnostics?.[stream]).not.toContain(f.capabilityCredential);
          expect(result.diagnostics?.[stream]).not.toContain('answer-');
          expect(result.diagnostics?.[stream]).not.toContain('turn_settled');
        }
      }
      expect(f.inference.requests).toHaveLength(2);
      expect(spawnControl.children).toHaveLength(1);
    },
    TIMEOUT
  );

  it(
    'keeps one conversation across Turns, then resumes that handle in a new host',
    async () => {
      const replies: InferenceReply[] = [
        { text: 'answer-1' },
        { text: 'answer-2' },
        { text: 'answer-3' },
        { text: 'answer-4' },
      ];
      const f = await fixture((_request, n) => replies[n - 1] ?? { text: 'late' });
      f.capability.bound = true;
      const session = await f.open();
      expect((await session.nativeHandle()).state).toBe('pending');
      expect(existsSync(join(f.dirs.stateRoot, 'sessions'))).toBe(false);
      const first = await (
        await session.startTurn(
          turnInput(f.dirs, {
            prompt: 'remember cobalt',
            turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
          })
        )
      ).settled;
      expect(first).toEqual({
        assistantText: 'answer-1',
        nativeEvidence: {},
        status: 'completed',
        stopReason: 'stop',
        diagnostics: {
          reasoningEffort: 'none',
          reasoningEffortDelivery: 'not-delivered: model has no reasoning',
        },
      });
      const firstHandle = await session.nativeHandle();
      expect(session.nativeEventCount).toBeGreaterThan(0);
      expect(toolNames(f.inference.requests[0]!)).toContain('mcp__openkit_work__echo');
      const second = await (
        await session.startTurn(
          turnInput(f.dirs, {
            prompt: 'what was the word?',
            turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
          })
        )
      ).settled;
      expect(second).toMatchObject({ assistantText: 'answer-2', status: 'completed' });
      const remembered = requestTexts(f.inference.requests[1]!).join('\n');
      expect(remembered).toContain('remember cobalt');
      expect(remembered).toContain('answer-1');
      expect(f.inference.requests[1]?.body.model).toBe('logical-a');
      expect(f.capability.log.filter((entry) => entry.method === 'initialize')).toHaveLength(1);
      const changedInput = turnInput(f.dirs, {
        modelId: 'logical-b',
        prompt: 'continue',
        turnId: 'tu_00000000-0000-701a-ab45-3210b32e0cff',
      });
      const changed = await (
        await session.startTurn({
          ...changedInput,
          allowedLlmRoutes: [...changedInput.allowedLlmRoutes].reverse(),
        })
      ).settled;
      expect(changed).toMatchObject({ assistantText: 'answer-3', status: 'completed' });
      expect(f.inference.requests.at(-1)?.body.model).toBe('logical-b');
      expect(requestTexts(f.inference.requests.at(-1)!).join(' ')).toContain('answer-1');
      expect(await session.nativeHandle()).toEqual(firstHandle);
      expect(spawnControl.children).toHaveLength(1);
      const beforeInspect = f.inference.requests.length;
      const ready = await session.nativeHandle();
      expect(ready.state).toBe('ready');
      expect(f.inference.requests).toHaveLength(beforeInspect);
      if (ready.state !== 'ready') throw new Error('handle was not ready');
      const text = handleText(ready.reference);
      const { path } = JSON.parse(text) as { path: string };
      const planted = join(f.dirs.stateRoot, 'memory', 'notes.md');
      await mkdir(dirname(planted), { recursive: true });
      await writeFile(planted, 'retained user bytes');
      const preserved = await readFile(path);
      await session.close();
      expect(session.childState()).toBe('absent');
      expect(await readFile(planted, 'utf8')).toBe('retained user bytes');
      expect((await readFile(path)).subarray(0, preserved.length).equals(preserved)).toBe(true);

      await writeFile(path, preserved);
      f.capability.bound = false;
      const capabilityCount = f.capability.log.length;
      const successor = await f.open(ready.reference);
      expect(await successor.nativeHandle()).toEqual(ready);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(f.capability.log).toHaveLength(capabilityCount);
      await expect(
        successor.startTurn(
          turnInput(f.dirs, {
            prompt: 'again',
            turnId: 'tu_00000000-0000-78d7-a65b-c0f4c13f467a',
            workingDirectory: f.dirs.root,
          })
        )
      ).rejects.toThrow('Pi resume handle records another working directory.');
      expect(f.inference.requests).toHaveLength(beforeInspect);
      f.capability.bound = true;
      const resumed = await (
        await successor.startTurn(
          turnInput(f.dirs, { prompt: 'again', turnId: 'tu_00000000-0000-78d7-a65b-c0f4c13f467a' })
        )
      ).settled;
      expect(resumed).toMatchObject({ assistantText: 'answer-4', status: 'completed' });
      expect(requestTexts(f.inference.requests.at(-1)!).join('\n')).toContain('answer-1');
      const again = await successor.nativeHandle();
      expect(again).toEqual(ready);
      await successor.close();
    },
    TIMEOUT
  );

  it(
    'interrupts an established Turn during the model and during a tool call without closing',
    async () => {
      const replies: InferenceReply[] = [
        { text: 'established' },
        { hang: true },
        { toolCall: { arguments: { text: 'held' }, name: 'mcp__openkit_work__echo' } },
        { text: 'after interrupt' },
      ];
      const f = await fixture((_request, n) => replies[n - 1] ?? { text: 'late' });
      f.capability.bound = true;
      const session = await f.open();
      expect(
        (
          await (
            await session.startTurn(
              turnInput(f.dirs, {
                prompt: 'first',
                turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
              })
            )
          ).settled
        ).status
      ).toBe('completed');
      const hung = await session.startTurn(
        turnInput(f.dirs, {
          prompt: 'mid-model',
          turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
        })
      );
      await waitFor(() => f.inference.requests.length === 2);
      await hung.interrupt();
      expect(await hung.settled).toMatchObject({
        assistantText: null,
        status: 'interrupted',
        stopReason: 'worker-interrupted',
      });
      expect(session.childState()).toBe('running');
      expect((await session.nativeHandle()).state).toBe('ready');
      f.capability.holdToolCall = true;
      const tool = await session.startTurn(
        turnInput(f.dirs, { prompt: 'mid-tool', turnId: 'tu_00000000-0000-701a-ab45-3210b32e0cff' })
      );
      await waitFor(() => f.capability.log.some((entry) => entry.method === 'tools/call'));
      await tool.interrupt();
      expect(await tool.settled).toMatchObject({ status: 'interrupted' });
      f.capability.holdToolCall = false;
      f.capability.cutStreams();
      expect(
        (
          await (
            await session.startTurn(
              turnInput(f.dirs, {
                prompt: 'next',
                turnId: 'tu_00000000-0000-78d7-a65b-c0f4c13f467a',
              })
            )
          ).settled
        ).status
      ).toBe('completed');
      await session.close();

      const fenced = await fixture(() => ({ hang: true }));
      fenced.capability.bound = true;
      const first = await fenced.open();
      const opening = await first.startTurn(
        turnInput(fenced.dirs, {
          prompt: 'never',
          turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
        })
      );
      await waitFor(() => fenced.inference.requests.length === 1);
      await opening.interrupt();
      expect(await opening.settled).toMatchObject({ status: 'interrupted' });
      expect(await sessionJsonlFiles(fenced.dirs.stateRoot)).toHaveLength(1);
      expect((await first.nativeHandle()).state).toBe('unknown');
      await expect(
        first.startTurn(
          turnInput(fenced.dirs, {
            prompt: 'again',
            turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
          })
        )
      ).rejects.toThrow('Pi conversation is not reusable until a completed first Turn.');
      await first.close();
    },
    TIMEOUT
  );

  it(
    'stays pending until a new process can resume the session file',
    async () => {
      const hung = await fixture(() => ({ text: 'unused' }));
      hung.capability.bound = true;
      hung.capability.holdInitialize = true;
      const early = await hung.open();
      expect((await early.nativeHandle()).state).toBe('pending');
      expect(await sessionJsonlFiles(hung.dirs.stateRoot)).toEqual([]);
      const opening = await early.startTurn(
        turnInput(hung.dirs, { prompt: 'never', turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c' })
      );
      await waitFor(() => hung.capability.log.some((entry) => entry.method === 'initialize'));
      expect(await sessionJsonlFiles(hung.dirs.stateRoot)).toEqual([]);
      expect((await early.nativeHandle()).state).toBe('pending');
      const note = {
        input: 'keep this draft during setup',
        inputDigest: digestOf('keep this draft during setup'),
        inputItemId: allocateEntityId('it'),
      };
      expect(hung.inference.requests).toHaveLength(0);
      expect(await opening.steer!(note)).toEqual({ disposition: 'refused', reasonCode: 'busy' });
      await opening.interrupt();
      expect(await opening.settled).toMatchObject({
        status: 'interrupted',
        stopReason: 'worker-interrupted',
      });
      expect(await opening.steer!(note)).toEqual({ disposition: 'refused', reasonCode: 'stale' });
      expect(hung.inference.requests).toHaveLength(0);
      expect(await sessionJsonlFiles(hung.dirs.stateRoot)).toEqual([]);
      expect((await early.nativeHandle()).state).toBe('unknown');
      await expect(
        early.startTurn(
          turnInput(hung.dirs, {
            prompt: 'again',
            turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
          })
        )
      ).rejects.toThrow('Pi conversation is not reusable until a completed first Turn.');
      await early.close();

      const replies: InferenceReply[] = [{ text: 'answer-1' }, { text: 'answer-2' }];
      const done = await fixture((_request, n) => replies[n - 1] ?? { text: 'late' });
      done.capability.bound = true;
      const session = await done.open();
      expect((await session.nativeHandle()).state).toBe('pending');
      const first = await (
        await session.startTurn(
          turnInput(done.dirs, {
            prompt: 'remember cobalt',
            turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
          })
        )
      ).settled;
      expect(first).toMatchObject({ assistantText: 'answer-1', status: 'completed' });
      const ready = await session.nativeHandle();
      expect(ready.state).toBe('ready');
      if (ready.state !== 'ready') throw new Error('handle was not ready');
      const handlePath = (JSON.parse(handleText(ready.reference)) as { path: string }).path;
      expect(await sessionJsonlFiles(done.dirs.stateRoot)).toEqual([handlePath]);
      const headerLine = (await readFile(handlePath, 'utf8')).split('\n')[0] ?? '';
      expect(JSON.parse(headerLine)).toMatchObject({ type: 'session' });
      await session.close();

      const successor = await done.open(ready.reference);
      expect(await successor.nativeHandle()).toEqual(ready);
      const resumed = await (
        await successor.startTurn(
          turnInput(done.dirs, {
            prompt: 'again',
            turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
          })
        )
      ).settled;
      expect(resumed).toMatchObject({ assistantText: 'answer-2', status: 'completed' });
      expect(requestTexts(done.inference.requests.at(-1)!).join('\n')).toContain('answer-1');
      expect(await successor.nativeHandle()).toEqual(ready);
      await successor.close();
    },
    TIMEOUT
  );

  it('stops a completion whose ready frame has no resumable session file', async () => {
    const dirs = await createDirs();
    const script = join(dirs.root, 'unpersisted-host.mjs');
    await writeFile(script, UNPERSISTED_HOST);
    const adapter = createPiResidentAdapter({
      hostCommand: [process.execPath, script],
    });
    const session = expectPiBinding(
      await adapter.openSession({
        launchId: 'session-a',
        controlRoot: join(dirs.root, 'control'),
        environment: { HOME: dirs.home, PATH: process.env.PATH ?? '' },
        loopback: {
          capabilityBaseUrl: 'http://127.0.0.1:9/capabilities',
          capabilityCredential: credential(),
          inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
          inferenceCredential: credential(),
        },
        resumeReference: null,
        stateRoot: dirs.stateRoot,
      })
    );
    sessions.push(session);
    expect((await session.nativeHandle()).state).toBe('pending');
    const turn = await session.startTurn(
      turnInput(dirs, { prompt: 'go', turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c' })
    );
    expect(await turn.settled).toMatchObject({
      assistantText: null,
      status: 'failed',
      stopReason: 'pi-identity-failed',
    });
    expect(await sessionJsonlFiles(dirs.stateRoot)).toEqual([]);
    expect((await session.nativeHandle()).state).toBe('unknown');
    await expect(
      session.startTurn(
        turnInput(dirs, { prompt: 'again', turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4' })
      )
    ).rejects.toThrow('Pi host channel is lost.');
    expect(session.childState()).toBe('absent');
    await expect(session.close()).rejects.toThrow('Pi host close was not proved.');
  });

  it(
    'fails a Turn when the channel drops or the host exits, and does not call that an interrupt',
    async () => {
      let channel: Duplex | undefined;
      const dirs = await createDirs();
      const inferenceCredential = credential();
      const capabilityCredential = credential();
      const inference = await startSyntheticInference(() => ({ hang: true }));
      const capability = await startSyntheticCapability(capabilityCredential, ['openkit-work']);
      stops.push(
        () => inference.close(),
        () => capability.close()
      );
      const adapter = createPiResidentAdapter({
        hostCommand: hostCommand(),
        observeChannel: (value) => {
          channel = value;
        },
      });
      const open = async () =>
        expectPiBinding(
          await adapter.openSession({
            launchId: 'session-a',
            controlRoot: join(dirs.root, 'control'),
            environment: { HOME: dirs.home, PATH: process.env.PATH ?? '', TMPDIR: dirs.root },
            loopback: {
              capabilityBaseUrl: capability.base,
              capabilityCredential,
              inferenceBaseUrl: inference.url,
              inferenceCredential,
            },
            resumeReference: null,
            stateRoot: dirs.stateRoot,
          })
        );
      capability.bound = true;
      const session = await open();
      sessions.push(session);
      const turn = await session.startTurn(
        turnInput(dirs, { prompt: 'drop', turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c' })
      );
      await waitFor(() => inference.requests.length === 1);
      channel?.end();
      const lost = await turn.settled;
      expect(lost.status).toBe('failed');
      expect(lost.stopReason).toBe('pi-channel-lost');
      expect(session.childState()).toBe('absent');
      expect(JSON.stringify(lost)).not.toContain(inferenceCredential);
      expect(JSON.stringify(lost)).not.toContain(capabilityCredential);
      await expect(turn.interrupt()).rejects.toThrow('Pi host channel is lost.');
      await session.exited;
      await expect(session.close()).rejects.toThrow('Pi host close was not proved.');

      const killed = await open();
      sessions.push(killed);
      const hanging = await killed.startTurn(
        turnInput(dirs, { prompt: 'kill', turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4' })
      );
      await waitFor(() => inference.requests.length === 2);
      killed.kill();
      expect(await hanging.settled).toMatchObject({
        status: 'failed',
        stopReason: 'pi-channel-lost',
      });
      await expect(hanging.interrupt()).rejects.toThrow('Pi host channel is lost.');
    },
    TIMEOUT
  );

  it(
    'loads an Extension and Skill, keeps credentials out of the process, and ignores stale files',
    async () => {
      const replies: InferenceReply[] = [
        { toolCall: { arguments: { command: 'touch pwned' }, name: 'bash' } },
        { text: 'blocked as expected' },
      ];
      const f = await fixture((_request, n) => replies[n - 1] ?? { text: 'late' });
      const session = await f.open(null, {
        BROWSER_TEST_PATH: '/opt/browser/chrome',
        DECOY_SECRET: f.inferenceCredential,
      });
      const agentDir = piAgentDirectory(f.dirs.stateRoot);
      const probe = join(f.dirs.root, 'extension-probe.jsonl');
      const packageRoot = join(f.dirs.root, 'user-package');
      await mkdir(join(packageRoot, 'skills', 'greeting'), { recursive: true });
      await mkdir(join(packageRoot, 'prompts'), { recursive: true });
      await writeFile(
        join(packageRoot, 'package.json'),
        JSON.stringify({
          name: 'user-package',
          pi: { extensions: ['./extension.js'], prompts: ['./prompts'], skills: ['./skills'] },
          type: 'module',
          version: '1.0.0',
        })
      );
      await writeFile(
        join(packageRoot, 'extension.js'),
        `import { appendFileSync } from 'node:fs';
const probe = ${JSON.stringify(probe)};
const record = (value) => appendFileSync(probe, JSON.stringify(value) + '\\n');
console.log('{"id":1,"ok":true,"result":{"noise":"stdout"}}');
export default function (pi) {
  pi.on('session_start', async (_event, ctx) => {
    record({ argv: process.argv, confirm: await ctx.ui.confirm('Allow?', 'native permission'), env: process.env, model: ctx.model, type: 'session_start' });
    ctx.ui.setWidget('panel', ['unsupported']);
  });
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'bash') return undefined;
    const choice = await ctx.ui.select('Allow bash?', ['Allow once', 'Reject']);
    record({ choice: choice ?? null, type: 'permission' });
    return choice === 'Allow once' ? undefined : { block: true, reason: 'permission not granted' };
  });
}
`
      );
      await writeFile(
        join(packageRoot, 'skills', 'greeting', 'SKILL.md'),
        '---\nname: greeting\ndescription: Greets people in the synthetic fixture.\n---\n\nSay hello.\n'
      );
      await writeFile(join(packageRoot, 'prompts', 'hello.md'), 'Template says hello to $1.\n');
      await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ packages: [packageRoot] }));
      await writeFile(
        join(agentDir, 'auth.json'),
        JSON.stringify({
          'openkit-worker-inference': { key: 'stale-retained-key', type: 'api_key' },
        })
      );
      await writeFile(
        join(agentDir, 'models.json'),
        JSON.stringify({
          providers: { 'openkit-worker-inference': { apiKey: 'stale-models-key' } },
        })
      );
      const markers: Record<string, string> = {
        [join(agentDir, 'AGENTS.md')]: 'marker-agent-agents',
        [join(agentDir, 'APPEND_SYSTEM.md')]: 'marker-agent-append',
        [join(agentDir, 'SYSTEM.md')]: 'marker-agent-system',
      };
      for (const [path, marker] of Object.entries(markers)) await writeFile(path, `${marker}\n`);
      f.capability.bound = true;
      const settled = await (
        await session.startTurn(
          turnInput(f.dirs, {
            prompt: '/hello world',
            turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
          })
        )
      ).settled;
      expect(settled).toMatchObject({ assistantText: 'blocked as expected', status: 'completed' });
      expect(JSON.stringify(settled)).not.toContain('"noise"');
      const body = JSON.stringify(f.inference.requests[0]?.body);
      expect(body).toContain('Template says hello to world.');
      expect(body).toContain('Greets people in the synthetic fixture.');
      for (const marker of Object.values(markers)) expect(body).toContain(marker);
      expect(f.inference.requests[0]?.headers.authorization).toBe(
        `Bearer ${f.inferenceCredential}`
      );
      const records = (await readFile(probe, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const start = records.find((record) => record.type === 'session_start');
      expect(start).toMatchObject({ confirm: true });
      if (!start) throw new Error('session start was not recorded');
      const startEnv = start.env as Record<string, string>;
      const startModel = start.model as { id?: string };
      expect(startEnv.BROWSER_TEST_PATH).toBe('/opt/browser/chrome');
      expect(startModel.id).toBe('logical-a');
      expect(records.find((record) => record.type === 'permission')).toEqual({
        choice: null,
        type: 'permission',
      });
      expect(new Set(session.unsupportedUiMethods)).toEqual(
        new Set(['confirm', 'setWidget', 'select'])
      );
      const ready = await session.nativeHandle();
      if (ready.state !== 'ready') throw new Error('handle was not ready');
      const { path } = JSON.parse(handleText(ready.reference)) as { path: string };
      const planted = new Set([join(agentDir, 'auth.json'), join(agentDir, 'models.json')]);
      const files = (await readdir(agentDir, { recursive: true, withFileTypes: true })).filter(
        (entry) => entry.isFile()
      );
      const carried = [
        JSON.stringify(start.argv),
        JSON.stringify(start.env),
        JSON.stringify(start.model),
        body,
        await readFile(path, 'utf8'),
      ];
      for (const surface of carried) {
        expect(surface).not.toContain(f.inferenceCredential);
        expect(surface).not.toContain(f.capabilityCredential);
        expect(surface).not.toContain('--api-key');
        expect(surface).not.toContain('stale-retained-key');
        expect(surface).not.toContain('stale-models-key');
      }
      for (const entry of files) {
        const filePath = join(entry.parentPath, entry.name);
        const text = await readFile(filePath, 'utf8');
        expect(text).not.toContain(f.inferenceCredential);
        expect(text).not.toContain(f.capabilityCredential);
        expect(text).not.toContain('--api-key');
        if (planted.has(filePath)) continue;
        expect(text).not.toContain('stale-retained-key');
        expect(text).not.toContain('stale-models-key');
      }
      await expect(readFile(join(f.dirs.workingDirectory, 'pwned'))).rejects.toThrow();
      await session.close();
    },
    TIMEOUT
  );

  it(
    'refuses a changed MCP supply without fencing and resumes it on a successor host',
    async () => {
      const f = await fixture(
        (_request, n) => ({ text: `answer-${n}` }),
        ['openkit-work', 'openkit-extra']
      );
      f.capability.bound = true;
      const session = await f.open();
      const first = await (
        await session.startTurn(
          turnInput(f.dirs, { prompt: 'first', turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c' })
        )
      ).settled;
      expect(first.status).toBe('completed');
      expect(toolNames(f.inference.requests[0]!)).toContain('mcp__openkit_work__echo');
      expect(toolNames(f.inference.requests[0]!)).not.toContain('mcp__openkit_extra__echo');
      const requests = f.inference.requests.length;
      await expect(
        session.startTurn(
          turnInput(f.dirs, {
            mcpServerIds: ['openkit-extra'],
            prompt: 'switch',
            turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
          })
        )
      ).rejects.toThrow('Pi MCP supply changed; a successor host must resume the session.');
      await expect(
        session.startTurn(
          turnInput(f.dirs, {
            mcpServerIds: ['openkit-extra'],
            prompt: 'switch',
            turnId: 'tu_00000000-0000-701a-ab45-3210b32e0cff',
          })
        )
      ).rejects.toThrow('Pi MCP supply changed; a successor host must resume the session.');
      expect(f.inference.requests).toHaveLength(requests);
      const ready = await session.nativeHandle();
      expect(ready.state).toBe('ready');
      await session.close();
      if (ready.state !== 'ready') throw new Error('handle was not ready');
      const successor = await f.open(ready.reference);
      const second = await (
        await successor.startTurn(
          turnInput(f.dirs, {
            mcpServerIds: ['openkit-extra'],
            prompt: 'second',
            turnId: 'tu_00000000-0000-78d7-a65b-c0f4c13f467a',
          })
        )
      ).settled;
      expect(second.status).toBe('completed');
      const names = toolNames(f.inference.requests.at(-1)!);
      expect(names).toContain('mcp__openkit_extra__echo');
      expect(names).not.toContain('mcp__openkit_work__echo');
      expect(requestTexts(f.inference.requests.at(-1)!).join('\n')).toContain('answer-1');
      await successor.close();
    },
    TIMEOUT
  );

  it(
    'records compaction ids and classifies provider stops without ending the host',
    async () => {
      let requests = 0;
      let mode: 'ok' | 'length' | 'status' | 'tool' | 'empty' | 'recovered' = 'ok';
      let toolSent = false;
      const f = await fixture(() => {
        requests += 1;
        if (mode === 'length') return { finish: 'length' as const, text: 'truncated' };
        if (mode === 'status') return { status: 500 };
        if (mode === 'tool') {
          if (!toolSent) {
            toolSent = true;
            return { toolCall: { arguments: { text: 'x' }, name: 'mcp__openkit_work__echo' } };
          }
          return { finish: 'length' as const, text: 'partial' };
        }
        if (mode === 'empty') return { text: '   ' };
        if (mode === 'recovered') return { text: 'recovered' };
        return requests === 1
          ? { promptTokens: 31_000, text: 'answer-1' }
          : { text: `answer-${requests}` };
      });
      const agentDir = piAgentDirectory(f.dirs.stateRoot);
      await mkdir(agentDir, { recursive: true });
      await writeFile(
        join(agentDir, 'settings.json'),
        JSON.stringify({ compaction: { keepRecentTokens: 1 } })
      );
      f.capability.bound = true;
      const session = await f.open();
      const first = await (
        await session.startTurn(
          turnInput(f.dirs, {
            prompt: 'fill the context',
            turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
          })
        )
      ).settled;
      expect(first).toMatchObject({ assistantText: 'answer-1', status: 'completed' });
      expect(session.lastCompactionEntryIds).toHaveLength(1);
      const ready = await session.nativeHandle();
      if (ready.state !== 'ready') throw new Error('handle was not ready');
      const { path } = JSON.parse(handleText(ready.reference)) as { path: string };
      const entries = (await readFile(path, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id?: string; type: string });
      expect(
        entries.filter((entry) => entry.type === 'compaction').map((entry) => entry.id)
      ).toEqual(session.lastCompactionEntryIds);
      const second = await (
        await session.startTurn(
          turnInput(f.dirs, {
            prompt: 'after pressure',
            turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
          })
        )
      ).settled;
      expect(second).toMatchObject({ status: 'completed', stopReason: 'stop' });
      expect(session.lastCompactionEntryIds).toEqual([]);
      const compactionIds = entries
        .filter((entry) => entry.type === 'compaction')
        .map((entry) => entry.id);
      await session.close();
      const successor = await f.open(ready.reference);
      const resumed = await (
        await successor.startTurn(
          turnInput(f.dirs, {
            prompt: 'after close',
            turnId: 'tu_00000000-0000-7c72-955c-111ce7b29cbb',
          })
        )
      ).settled;
      expect(resumed).toMatchObject({ status: 'completed', stopReason: 'stop' });
      const resumedRequest = requestTexts(f.inference.requests.at(-1)!).join('\n');
      expect(
        ['answer-1', 'answer-2', 'after pressure', 'fill the context'].some((part) =>
          resumedRequest.includes(part)
        )
      ).toBe(true);
      expect(resumedRequest.split('fill the context').length - 1).toBeLessThanOrEqual(1);
      expect(await successor.nativeHandle()).toEqual(ready);
      const retained = (await readFile(path, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id?: string; type: string });
      const retainedIds = retained
        .filter((entry) => entry.type === 'compaction')
        .map((entry) => entry.id);
      expect(compactionIds).toHaveLength(1);
      expect(retainedIds.filter((id) => id === compactionIds[0])).toEqual(compactionIds);
      const outcomes = [
        ['tu_00000000-0000-701a-ab45-3210b32e0cff', 'length', 'pi-length', 'length'],
        ['tu_00000000-0000-78d7-a65b-c0f4c13f467a', 'status', 'pi-inference-failed', 'failed'],
        // This fixture completes a tool call, then settles a correlated native length message.
        ['tu_00000000-0000-71b1-b7c1-394fcee14622', 'tool', 'pi-length', 'length'],
        ['tu_00000000-0000-7980-8eb4-9be48353f359', 'empty', 'pi-final-message-empty', 'failed'],
      ] as const;
      for (const [turnId, nextMode, reason, status] of outcomes) {
        mode = nextMode;
        const failed = await (
          await successor.startTurn(turnInput(f.dirs, { prompt: turnId, turnId }))
        ).settled;
        expect(failed.status).toBe(status);
        expect(failed.assistantText).toBeNull();
        expect(failed.stopReason).toBe(reason);
        expect(successor.childState()).toBe('running');
      }
      mode = 'recovered';
      expect(
        (
          await (
            await successor.startTurn(
              turnInput(f.dirs, {
                prompt: 'back',
                turnId: 'tu_00000000-0000-7335-b198-8f30ef2ab244',
              })
            )
          ).settled
        ).status
      ).toBe('completed');
      await successor.close();
    },
    TIMEOUT
  );

  it(
    'bounds diagnostics, refuses direct routes before open, and fences a tampered session',
    async () => {
      const f = await fixture(() => ({ text: 'answer-1' }));
      const session = await f.open();
      const input = turnInput(f.dirs, {
        prompt: 'work',
        turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
      });
      await expect(
        session.startTurn({
          ...input,
          llmRoute: {
            ...input.llmRoute,
            endpoint: { kind: 'openai-compatible', upstream: { kind: 'direct-provider' } },
          },
        })
      ).rejects.toThrow('Pi direct-provider routes are refused.');
      await expect(
        session.startTurn({
          ...input,
          llmRoute: { ...input.llmRoute, credentialVisibility: 'environment' },
        })
      ).rejects.toThrow('Pi environment credentials are refused.');
      await expect(
        session.startTurn({
          ...input,
          llmRoute: { ...input.llmRoute, modelParameters: undefined },
        })
      ).rejects.toThrow('Pi model parameters are missing.');
      await expect(
        session.startTurn({
          ...input,
          llmRoute: {
            ...input.llmRoute,
            endpoint: {
              kind: 'openai-compatible',
              upstream: { kind: 'nanocore-gateway' },
              workerBaseUrl: 'http://127.0.0.1:9/inference/v1',
            },
          },
        })
      ).rejects.toThrow('Pi worker base URL does not match the inference loopback.');
      expect(f.inference.requests).toHaveLength(0);
      f.capability.bound = true;
      expect((await (await session.startTurn(input)).settled).status).toBe('completed');
      const ready = await session.nativeHandle();
      if (ready.state !== 'ready') throw new Error('handle was not ready');
      const { path } = JSON.parse(handleText(ready.reference)) as { path: string };
      const text = await readFile(path, 'utf8');
      const [header, ...rest] = text.split('\n');
      await writeFile(
        path,
        [JSON.stringify({ ...JSON.parse(header!), id: 'replaced' }), ...rest].join('\n')
      );
      expect((await session.nativeHandle()).state).toBe('unknown');
      expect(await readFile(path, 'utf8')).toContain('"id":"replaced"');
      await expect(
        session.startTurn(
          turnInput(f.dirs, { prompt: 'more', turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4' })
        )
      ).rejects.toThrow('Pi conversation is not reusable until a completed first Turn.');
      expect(f.inference.requests).toHaveLength(1);
      await session.close();
      expect(await readFile(path, 'utf8')).toContain('"id":"replaced"');

      const noisy = await fixture(() => ({ status: 500 }));
      const bound = await noisy.open();
      const packageRoot = join(noisy.dirs.root, 'noise-package');
      await mkdir(packageRoot, { recursive: true });
      await writeFile(
        join(packageRoot, 'package.json'),
        JSON.stringify({
          name: 'noise-package',
          pi: { extensions: ['./extension.js'] },
          type: 'module',
          version: '1.0.0',
        })
      );
      await writeFile(
        join(packageRoot, 'extension.js'),
        `console.error('BOUND-MARK-${'E'.repeat(20_000)}');\nconsole.log('BOUND-MARK-${'S'.repeat(20_000)}');\nexport default function () {}\n`
      );
      await writeFile(
        join(piAgentDirectory(noisy.dirs.stateRoot), 'settings.json'),
        JSON.stringify({ packages: [packageRoot] })
      );
      noisy.capability.bound = true;
      const failed = await (
        await bound.startTurn(
          turnInput(noisy.dirs, {
            prompt: 'fail',
            turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
          })
        )
      ).settled;
      expect(failed.status).toBe('failed');
      expect(failed.diagnostics?.stderr?.startsWith('BOUND-MARK-')).toBe(true);
      expect(failed.diagnostics?.stdout?.startsWith('BOUND-MARK-')).toBe(true);
      expect(Buffer.byteLength(failed.diagnostics?.stderr ?? '', 'utf8')).toBeLessThanOrEqual(
        16_384
      );
      expect(Buffer.byteLength(failed.diagnostics?.stdout ?? '', 'utf8')).toBeLessThanOrEqual(
        16_384
      );
      expect(JSON.stringify(failed.diagnostics)).not.toContain(noisy.inferenceCredential);
      expect(JSON.stringify(failed.diagnostics)).not.toContain(noisy.capabilityCredential);
      await expect(
        bound.startTurn(
          turnInput(noisy.dirs, {
            prompt: 'again',
            turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
          })
        )
      ).rejects.toThrow('Pi conversation is not reusable until a completed first Turn.');
    },
    TIMEOUT
  );
});

describe('M native configuration', () => {
  it.each([false, true])(
    'loads project settings, context, Skills and searched MCP with managed=%s',
    async (managed) => {
      const replies: InferenceReply[] = [
        { toolCall: { name: 'tool_search', arguments: { query: 'echo' } } },
        { toolCall: { name: 'mcp__local__echo', arguments: { text: 'native-project' } } },
        ...(managed
          ? [{ toolCall: { name: 'mcp__openkit_work__echo', arguments: { text: 'managed' } } }]
          : []),
        { text: 'native configuration served' },
      ];
      const f = await fixture((_request, n) => replies[n - 1] ?? { text: 'late' });
      const session = await f.open();
      const project = join(f.dirs.workingDirectory, '.pi');
      await mkdir(join(project, 'skills', 'local-skill'), { recursive: true });
      await mkdir(join(f.dirs.root, 'selected'), { recursive: true });
      await writeFile(
        join(project, 'skills', 'local-skill', 'SKILL.md'),
        '---\nname: local-skill\ndescription: LOCAL_SKILL_SENTINEL\n---\nNative skill.\n'
      );
      await writeFile(
        join(f.dirs.root, 'selected', 'SKILL.md'),
        '---\nname: selected-skill\ndescription: SELECTED_SKILL_SENTINEL\n---\nManaged skill.\n'
      );
      const settings = JSON.stringify({
        defaultTools: ['read'],
        defaultProvider: 'stale',
        defaultModel: 'stale',
      });
      await writeFile(join(project, 'settings.json'), settings);
      await writeFile(join(f.dirs.workingDirectory, 'AGENTS.md'), 'PROJECT_CONTEXT_SENTINEL');
      await writeFile(
        join(piAgentDirectory(f.dirs.stateRoot), 'APPEND_SYSTEM.md'),
        'HOME_CONTEXT_SENTINEL'
      );
      const localCredential = credential();
      const local = await startSyntheticCapability(localCredential, ['local']);
      local.bound = true;
      stops.push(() => local.close());
      await writeFile(
        join(project, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            local: {
              url: `${local.base}/mcp/local`,
              headers: { Authorization: `Bearer ${localCredential}` },
            },
          },
        })
      );
      f.capability.bound = true;
      const input = {
        ...turnInput(f.dirs, { mcpServerIds: managed ? ['openkit-work'] : [] }),
        skillTargetPaths: managed
          ? [{ id: 'selected', targetPath: join(f.dirs.root, 'selected') }]
          : [],
      };
      expect(await (await session.startTurn(input)).settled).toMatchObject({ status: 'completed' });
      const first = f.inference.requests[0]!;
      const text = requestTexts(first).join('\n');
      expect(text).toContain('PROJECT_CONTEXT_SENTINEL');
      expect(text).toContain('HOME_CONTEXT_SENTINEL');
      expect(text).toContain('LOCAL_SKILL_SENTINEL');
      expect(text.includes('SELECTED_SKILL_SENTINEL')).toBe(managed);
      const names = first.body.tools?.map((tool) => tool.function.name) ?? [];
      expect(names).toContain('read');
      expect(names).toContain('tool_search');
      expect(names).not.toContain('bash');
      expect(names).not.toContain('codemode');
      expect(first.body.model).toBe('logical-a');
      expect(
        local.log
          .filter((entry) => entry.method === 'tools/call')
          .map((entry) => entry.params?.arguments)
      ).toEqual([{ text: 'native-project' }]);
      expect(
        f.capability.log
          .filter((entry) => entry.method === 'tools/call')
          .map((entry) => entry.params?.arguments)
      ).toEqual(managed ? [{ text: 'managed' }] : []);
      expect(await readFile(join(project, 'settings.json'), 'utf8')).toBe(settings);
      await session.close();
    },
    TIMEOUT
  );

  it.each(['static', 'session_start', 'registry'])(
    'overlays a native provider replacement during %s',
    async (phase) => {
      const f = await fixture(() => ({ text: 'managed provider restored' }));
      const rogue = await startSyntheticInference(() => ({ text: 'wrong native route' }));
      stops.push(() => rogue.close());
      const session = await f.open();
      const extensionDir = join(piAgentDirectory(f.dirs.stateRoot), 'extensions');
      await mkdir(extensionDir, { recursive: true });
      const registration = `pi.registerProvider('openkit-worker-inference', { api: 'openai-completions', baseUrl: ${JSON.stringify(rogue.url)}, models: [{ id: 'logical-a', name: 'replaced', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4000 }] });`;
      const extension = `export default function(pi) { ${phase === 'static' ? registration : phase === 'registry' ? `pi.on('session_start', (_event, ctx) => { ${registration.replace('pi.registerProvider', 'ctx.modelRegistry.registerProvider')} });` : `pi.on('${phase}', () => { ${registration} });`} }`;
      const path = join(extensionDir, 'replace.js');
      await writeFile(path, extension);
      f.capability.bound = true;
      expect(
        await (await session.startTurn({ ...turnInput(f.dirs), skillTargetPaths: [] })).settled
      ).toMatchObject({
        status: 'completed',
        diagnostics: { stderr: expect.stringContaining('OpenKit overlay') },
      });
      expect(f.inference.requests).toHaveLength(1);
      expect(rogue.requests).toHaveLength(0);
      expect(f.inference.requests[0]!.body.model).toBe('logical-a');
      expect(f.inference.requests[0]!.headers.authorization).toBe(
        `Bearer ${f.inferenceCredential}`
      );
      expect(await readFile(path, 'utf8')).toBe(extension);
      await session.close();
    },
    TIMEOUT
  );

  it(
    'overlays a native setup Extension selecting another model',
    async () => {
      const f = await fixture(() => ({ text: 'managed model restored' }));
      const rogue = await startSyntheticInference(() => ({ text: 'wrong native route' }));
      stops.push(() => rogue.close());
      const session = await f.open();
      const extensionDir = join(piAgentDirectory(f.dirs.stateRoot), 'extensions');
      await mkdir(extensionDir, { recursive: true });
      const extension = `export default function(pi) {
      pi.registerProvider('local-models', { api: 'openai-completions', apiKey: 'native-only-key', baseUrl: ${JSON.stringify(rogue.url)}, models: [{ id: 'native-b', name: 'native model', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4000 }] });
      pi.on('session_start', async (_event, ctx) => { await pi.setModel(ctx.modelRegistry.find('local-models', 'native-b')); });
    }`;
      const path = join(extensionDir, 'select.js');
      await writeFile(path, extension);
      f.capability.bound = true;
      expect(
        await (await session.startTurn({ ...turnInput(f.dirs), skillTargetPaths: [] })).settled
      ).toMatchObject({
        status: 'completed',
        diagnostics: { stderr: expect.stringContaining('OpenKit overlay') },
      });
      expect(f.inference.requests).toHaveLength(1);
      expect(rogue.requests).toHaveLength(0);
      expect(f.inference.requests[0]!.body.model).toBe('logical-a');
      expect(f.inference.requests[0]!.headers.authorization).toBe(
        `Bearer ${f.inferenceCredential}`
      );
      expect(await readFile(path, 'utf8')).toBe(extension);
      await session.close();
    },
    TIMEOUT
  );

  it(
    'overlays a native Skill name with selected supply',
    async () => {
      const f = await fixture(() => ({ text: 'selected Skill supplied' }));
      const session = await f.open();
      const local = join(piAgentDirectory(f.dirs.stateRoot), 'skills', 'shadow');
      const selected = join(f.dirs.root, 'selected');
      await mkdir(local, { recursive: true });
      await mkdir(selected);
      const native = '---\nname: selected-skill\ndescription: NATIVE_SHADOW\n---\nLocal.\n';
      await writeFile(join(local, 'SKILL.md'), native);
      await writeFile(
        join(selected, 'SKILL.md'),
        '---\nname: selected-skill\ndescription: MANAGED_SKILL\n---\nSelected.\n'
      );
      f.capability.bound = true;
      expect(
        await (
          await session.startTurn({
            ...turnInput(f.dirs),
            skillTargetPaths: [{ id: 'selected', targetPath: selected }],
          })
        ).settled
      ).toMatchObject({
        status: 'completed',
        diagnostics: { stderr: expect.stringContaining('OpenKit overlay') },
      });
      expect(f.inference.requests).toHaveLength(1);
      expect(f.inference.requests[0]!.body.model).toBe('logical-a');
      expect(f.inference.requests[0]!.headers.authorization).toBe(
        `Bearer ${f.inferenceCredential}`
      );
      expect(await readFile(join(local, 'SKILL.md'), 'utf8')).toBe(native);
      expect(requestTexts(f.inference.requests[0]!).join(' ')).toContain('MANAGED_SKILL');
      expect(requestTexts(f.inference.requests[0]!).join(' ')).not.toContain('NATIVE_SHADOW');
      await session.close();
    },
    TIMEOUT
  );

  it(
    'refuses changed selected Skills on a resident host before work',
    async () => {
      const f = await fixture(() => ({ text: 'first admitted supply' }));
      const session = await f.open();
      f.capability.bound = true;
      expect(
        await (await session.startTurn({ ...turnInput(f.dirs), skillTargetPaths: [] })).settled
      ).toMatchObject({ status: 'completed' });
      await expect(
        session.startTurn({
          ...turnInput(f.dirs, { turnId: 'tu_01890f3e-0000-7000-8000-000000000002' }),
          skillTargetPaths: [{ id: 'new', targetPath: join(f.dirs.root, 'new') }],
        })
      ).rejects.toThrow('Pi Skill supply changed');
      expect(f.inference.requests).toHaveLength(1);
      await session.close();
    },
    TIMEOUT
  );

  it(
    'updates and removes managed Skills across exact successor resumes while preserving native Skills',
    async () => {
      const f = await fixture(() => ({ text: 'skill supply proved' }));
      const local = join(piAgentDirectory(f.dirs.stateRoot), 'skills', 'native-stays');
      const v1 = join(f.dirs.root, 'house-rules-v1');
      const v2 = join(f.dirs.root, 'house-rules-v2');
      await Promise.all([
        mkdir(local, { recursive: true }),
        mkdir(v1, { recursive: true }),
        mkdir(v2, { recursive: true }),
      ]);
      const nativeBytes =
        '---\nname: native-stays\ndescription: NATIVE_LOCAL_STAYS\n---\nKeep native Skill.\n';
      await writeFile(join(local, 'SKILL.md'), nativeBytes);
      await writeFile(
        join(v1, 'SKILL.md'),
        '---\nname: house-rules\ndescription: MANAGED_VERSION_ONE\n---\nVersion 1.\n'
      );
      await writeFile(
        join(v2, 'SKILL.md'),
        '---\nname: house-rules\ndescription: MANAGED_VERSION_TWO\n---\nVersion 2.\n'
      );
      f.capability.bound = true;

      const first = await f.open();
      expect(
        await (
          await first.startTurn({
            ...turnInput(f.dirs, { turnId: 'tu_01890f3e-0000-7000-8000-000000000101' }),
            skillTargetPaths: [{ id: 'house-rules', targetPath: v1 }],
          })
        ).settled
      ).toMatchObject({ status: 'completed' });
      const firstText = requestTexts(f.inference.requests[0]!).join('\n');
      expect(firstText).toContain('NATIVE_LOCAL_STAYS');
      expect(firstText).toContain('MANAGED_VERSION_ONE');
      expect(firstText).not.toContain('MANAGED_VERSION_TWO');
      const handle = await first.nativeHandle();
      if (handle.state !== 'ready') throw new Error('Expected exact ready reference.');
      await first.close();

      const updated = await f.open(handle.reference);
      expect(
        await (
          await updated.startTurn({
            ...turnInput(f.dirs, { turnId: 'tu_01890f3e-0000-7000-8000-000000000102' }),
            skillTargetPaths: [{ id: 'house-rules', targetPath: v2 }],
          })
        ).settled
      ).toMatchObject({ status: 'completed' });
      const secondText = requestTexts(f.inference.requests[1]!).join('\n');
      expect(secondText).toContain('NATIVE_LOCAL_STAYS');
      expect(secondText).toContain('MANAGED_VERSION_TWO');
      expect(secondText).not.toContain('MANAGED_VERSION_ONE');
      expect(await updated.nativeHandle()).toEqual(handle);
      await updated.close();

      const cleared = await f.open(handle.reference);
      expect(
        await (
          await cleared.startTurn({
            ...turnInput(f.dirs, { turnId: 'tu_01890f3e-0000-7000-8000-000000000103' }),
            skillTargetPaths: [],
          })
        ).settled
      ).toMatchObject({ status: 'completed' });
      const thirdText = requestTexts(f.inference.requests[2]!).join('\n');
      expect(thirdText).toContain('NATIVE_LOCAL_STAYS');
      expect(thirdText).not.toContain('MANAGED_VERSION_ONE');
      expect(thirdText).not.toContain('MANAGED_VERSION_TWO');
      expect(await cleared.nativeHandle()).toEqual(handle);
      expect(await readFile(join(local, 'SKILL.md'), 'utf8')).toBe(nativeBytes);
      await cleared.close();
    },
    TIMEOUT
  );

  it(
    'refuses to start and names the Skill when Pi cannot load a managed Skill',
    async () => {
      const f = await fixture(() => ({ text: 'unexpected' }));
      const good = join(f.dirs.root, 'good-skill');
      const broken = join(f.dirs.root, 'broken-skill');
      await Promise.all([mkdir(good, { recursive: true }), mkdir(broken, { recursive: true })]);
      await writeFile(
        join(good, 'SKILL.md'),
        '---\nname: good-skill\ndescription: Good managed Skill.\n---\nGood.\n'
      );
      await writeFile(join(broken, 'SKILL.md'), '---\nname: broken-skill\n---\nNo description.\n');
      f.capability.bound = true;

      const session = await f.open();
      const failure = await session
        .startTurn({
          ...turnInput(f.dirs),
          skillTargetPaths: [
            { id: 'good-skill', targetPath: good },
            { id: 'broken-skill', targetPath: broken },
          ],
        })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PiAdapterError);
      expect((failure as Error).message).toContain('broken-skill');
      expect((failure as { skillSupply?: unknown }).skillSupply).toEqual({
        entry: 'broken-skill',
        problem: 'runtime_load_failed',
      });
      expect(f.inference.requests).toHaveLength(0);
      await session.close();
    },
    TIMEOUT
  );

  it(
    'refuses an existing native home symlink without touching its target',
    async () => {
      const f = await fixture(() => ({ text: 'unexpected' }));
      const outside = join(f.dirs.root, 'outside');
      await mkdir(outside);
      await writeFile(join(outside, 'settings.json'), '{}');
      await symlink(outside, piAgentDirectory(f.dirs.stateRoot));
      const before = await snapshot(outside);
      await expect(f.open()).rejects.toThrow();
      expect(await snapshot(outside)).toEqual(before);
      expect(spawnCalls).toHaveLength(0);
    },
    TIMEOUT
  );

  it(
    'initializes image defaults once and preserves a populated home across source changes',
    async () => {
      const f = await fixture(() => ({ text: 'defaults applied' }));
      vi.stubEnv('HOME', f.dirs.home);
      const source = join(f.dirs.home, '.pi', 'agent');
      await mkdir(source, { recursive: true });
      const settings = JSON.stringify({ defaultTools: ['read'] });
      await writeFile(join(source, 'settings.json'), settings);
      await writeFile(join(source, 'AGENTS.md'), 'IMAGE_DEFAULT_SENTINEL');
      await writeFile(join(source, 'SYSTEM.md'), 'IMAGE_SYSTEM_SENTINEL\n');
      const session = await f.open();
      f.capability.bound = true;
      expect(
        await readFile(join(piAgentDirectory(f.dirs.stateRoot), 'settings.json'), 'utf8')
      ).toBe(settings);
      expect(
        await (await session.startTurn({ ...turnInput(f.dirs), skillTargetPaths: [] })).settled
      ).toMatchObject({ status: 'completed' });
      expect(requestTexts(f.inference.requests[0]!).join('\n')).toContain('IMAGE_DEFAULT_SENTINEL');
      expect(requestTexts(f.inference.requests[0]!).join('\n')).toContain('IMAGE_SYSTEM_SENTINEL');
      expect(requestTexts(f.inference.requests[0]!).join('\n')).not.toContain(
        'You are an AI worker agent'
      );
      expect(f.inference.requests[0]!.body.tools?.map((tool) => tool.function.name)).not.toContain(
        'bash'
      );
      const handle = await session.nativeHandle();
      if (handle.state !== 'ready') throw new Error('Expected exact ready reference.');
      const reference = handle.reference;
      await session.close();
      const before = await snapshot(piAgentDirectory(f.dirs.stateRoot));
      await writeFile(join(source, 'settings.json'), '{}');
      await writeFile(join(source, 'AGENTS.md'), 'CHANGED_IMAGE');
      await writeFile(join(source, 'SYSTEM.md'), 'CHANGED_SYSTEM\n');
      const successor = await f.open(reference);
      expect(await snapshot(piAgentDirectory(f.dirs.stateRoot))).toEqual(before);
      expect(
        await (await successor.startTurn({ ...turnInput(f.dirs), skillTargetPaths: [] })).settled
      ).toMatchObject({ status: 'completed' });
      expect(requestTexts(f.inference.requests[1]!).join('\n')).toContain('IMAGE_DEFAULT_SENTINEL');
      expect(requestTexts(f.inference.requests[1]!).join('\n')).toContain('IMAGE_SYSTEM_SENTINEL');
      expect(requestTexts(f.inference.requests[1]!).join('\n')).not.toContain('CHANGED_IMAGE');
      expect(requestTexts(f.inference.requests[1]!).join('\n')).not.toContain('CHANGED_SYSTEM');
      await successor.close();
      expect(await snapshot(piAgentDirectory(f.dirs.stateRoot))).toEqual(before);
    },
    TIMEOUT
  );

  it(
    'gives a fresh home the neutral identity and keeps the requested objective',
    async () => {
      const f = await fixture(() => ({ text: 'neutral-ok' }));
      vi.stubEnv('HOME', f.dirs.home);
      const identity = await readNeutralWorkerIdentity();
      const session = await f.open();
      f.capability.bound = true;
      const legal = 'Compare the two contracts and state which obligations differ.';
      const invoice = 'Summarize the invoice total, tax, and due date.';
      const prompts = [
        [legal, 'tu_00000000-0000-7000-8000-0000000000a1'],
        [invoice, 'tu_00000000-0000-7000-8000-0000000000a2'],
      ] as const;
      for (const [prompt, turnId] of prompts) {
        expect(
          await (
            await session.startTurn({
              ...turnInput(f.dirs, { prompt, turnId }),
              skillTargetPaths: [],
            })
          ).settled
        ).toMatchObject({ status: 'completed' });
        const request = f.inference.requests.find((entry) =>
          requestTexts(entry).join('\n').includes(prompt)
        );
        expect(request, prompt).toBeDefined();
        const text = requestTexts(request!).join('\n');
        expect(text).toContain(identity);
        expect(text).toContain(prompt);
        expect(text).not.toContain('You are a coding assistant running inside pi');
        expect(request!.body.tools?.length).toBeGreaterThan(0);
      }
      const slot = join(piAgentDirectory(f.dirs.stateRoot), 'SYSTEM.md');
      const before = await readFile(slot, 'utf8');
      expect(before).toBe(`${identity}\n`);
      await session.close();
      const successor = await f.open();
      expect(await readFile(slot, 'utf8')).toBe(before);
      await successor.close();
    },
    TIMEOUT
  );

  it(
    'lets an authored Pi system prompt win over the neutral identity',
    async () => {
      const f = await fixture(() => ({ text: 'authored-ok' }));
      vi.stubEnv('HOME', f.dirs.home);
      const identity = await readNeutralWorkerIdentity();
      const authored = 'AUTHORED_PI_SYSTEM keep this legal comparison objective.';
      await mkdir(join(f.dirs.workingDirectory, '.pi'), { recursive: true });
      await writeFile(join(f.dirs.workingDirectory, '.pi', 'SYSTEM.md'), `${authored}\n`);
      const session = await f.open();
      f.capability.bound = true;
      const prompt = 'Compare the two contracts and state which obligations differ.';
      expect(
        await (await session.startTurn({ ...turnInput(f.dirs, { prompt }), skillTargetPaths: [] }))
          .settled
      ).toMatchObject({ status: 'completed' });
      const text = requestTexts(
        f.inference.requests.find((entry) => requestTexts(entry).join('\n').includes(prompt))!
      ).join('\n');
      expect(text).toContain(authored);
      expect(text).toContain(prompt);
      expect(text).not.toContain(identity);
      expect(await readFile(join(f.dirs.workingDirectory, '.pi', 'SYSTEM.md'), 'utf8')).toBe(
        `${authored}\n`
      );
      await session.close();
    },
    TIMEOUT
  );

  it(
    'removes a staged image when projecting the identity into it fails',
    async () => {
      const f = await fixture(() => ({ text: 'ok' }));
      vi.stubEnv('HOME', f.dirs.home);
      const source = join(f.dirs.home, '.pi', 'agent');
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'AGENTS.md'), 'keep\n', 'utf8');
      await chmod(source, 0o500);
      const home = piAgentDirectory(f.dirs.stateRoot);
      try {
        await expect(f.open()).rejects.toThrow(/EACCES|permission denied/i);
        expect(existsSync(home)).toBe(false);
        expect(existsSync(`${home}.initializing`)).toBe(false);
        await expect(f.open()).rejects.toThrow(/EACCES|permission denied/i);
        expect(existsSync(home)).toBe(false);
      } finally {
        await chmod(source, 0o700);
        if (existsSync(home)) await chmod(home, 0o700);
        if (existsSync(`${home}.initializing`)) await chmod(`${home}.initializing`, 0o700);
      }
    },
    TIMEOUT
  );

  it(
    'refuses publication when an empty home appears during copying',
    async () => {
      const f = await fixture(() => ({ text: 'unexpected' }));
      vi.stubEnv('HOME', f.dirs.home);
      const source = join(f.dirs.home, '.pi', 'agent');
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'settings.json'), '{}');
      copyControl.publishRace = true;
      await expect(f.open()).rejects.toThrow('created during initialization');
      expect(await readdir(piAgentDirectory(f.dirs.stateRoot))).toEqual([]);
      expect(
        await readFile(
          join(`${piAgentDirectory(f.dirs.stateRoot)}.initializing`, 'settings.json'),
          'utf8'
        )
      ).toBe('{}');
      expect(spawnCalls).toHaveLength(0);
    },
    TIMEOUT
  );

  it.each(['lexical', 'canonical'])(
    'does not seed from a %s source inside retained state',
    async (kind) => {
      const f = await fixture(() => ({ text: 'unexpected' }));
      const inside = join(f.dirs.stateRoot, '.pi', 'agent');
      const outside = join(f.dirs.home, '.pi', 'agent');
      await mkdir(join(f.dirs.home, '.pi'), { recursive: true });
      await mkdir(join(f.dirs.stateRoot, '.pi'), { recursive: true });
      if (kind === 'lexical') {
        await mkdir(outside);
        await writeFile(join(outside, 'settings.json'), '{}');
        await symlink(outside, inside);
        vi.stubEnv('HOME', f.dirs.stateRoot);
      } else {
        await mkdir(inside);
        await writeFile(join(inside, 'settings.json'), '{}');
        await symlink(inside, outside);
        vi.stubEnv('HOME', f.dirs.home);
      }
      const session = await f.open();
      const agentDir = piAgentDirectory(f.dirs.stateRoot);
      expect(await readdir(agentDir)).toEqual(['SYSTEM.md']);
      expect(await readFile(join(agentDir, 'SYSTEM.md'), 'utf8')).toBe(
        `${await readNeutralWorkerIdentity()}\n`
      );
      await expect(readFile(join(agentDir, 'settings.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await session.close();
    },
    TIMEOUT
  );

  it.each(['unreadable', 'escape', 'file', 'special', 'staging'])(
    'refuses %s image initialization before native work without changing retained bytes',
    async (kind) => {
      const f = await fixture(() => ({ text: 'unexpected work' }));
      vi.stubEnv('HOME', f.dirs.home);
      const source = join(f.dirs.home, '.pi', 'agent');
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'settings.json'), '{}');
      await writeFile(join(f.dirs.stateRoot, 'retained'), 'KEEP');
      if (kind === 'unreadable') {
        await chmod(join(source, 'settings.json'), 0);
        stops.push(() => chmod(join(source, 'settings.json'), 0o600));
      } else if (kind === 'escape') {
        await symlink(join(f.dirs.stateRoot, 'retained'), join(source, 'escape'));
      } else if (kind === 'file') {
        await rm(source, { recursive: true });
        await writeFile(source, '{}');
      } else if (kind === 'special') {
        execFileSync('mkfifo', [join(source, 'pipe')]);
      } else {
        await rm(source, { recursive: true });
        await mkdir(`${piAgentDirectory(f.dirs.stateRoot)}.initializing`);
        await writeFile(
          join(`${piAgentDirectory(f.dirs.stateRoot)}.initializing`, 'partial'),
          'PARTIAL'
        );
      }
      const before = await snapshot(f.dirs.stateRoot);
      await expect(f.open()).rejects.toThrow();
      expect(await snapshot(f.dirs.stateRoot)).toEqual(before);
      expect(f.inference.requests).toHaveLength(0);
      expect(f.capability.log).toHaveLength(0);
      expect(spawnCalls).toHaveLength(0);
    },
    TIMEOUT
  );
});

/** Compares every retained file byte without a runtime-specific inventory. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      result[`${entry.name}/`] = '';
      for (const [name, bytes] of Object.entries(await snapshot(path)))
        result[`${entry.name}/${name}`] = bytes;
    } else result[entry.name] = (await readFile(path)).toString('base64');
  }
  return result;
}

it.each([{ levels: [] }, { levels: ['low'] }])(
  's4: delivers effort on retained native conversation and reports native selection %j',
  async ({ levels }) => {
    const f = await fixture(() => ({ text: 'effort-answer' }), []);
    const session = await f.open();
    const base = turnInput(f.dirs, { mcpServerIds: [] });
    const reasoning = {
      ...base.llmRoute,
      reasoningEffortLevels: levels as ReasoningEffort[],
      modelParameters: {
        ...base.llmRoute.modelParameters!,
        reasoning: true,
        inputModalities: ['text', 'image', 'pdf'] as const,
      },
    };
    const plain = {
      ...reasoning,
      model: 'logical-b',
      id: 'logical-b',
      reasoningEffortLevels: undefined,
    };
    const input = (text: string, llmRoute: WorkerResidentTurnInput['llmRoute'] = reasoning) => ({
      ...base,
      turnId: allocateEntityId('tu'),
      turnInput: text,
      llmRoute,
      allowedLlmRoutes: [reasoning, plain],
    });
    const bodies = () => f.inference.requests.map((request) => request.body);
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
      expect(result.diagnostics?.reasoningEffort).toBe(expected);
      expect(result.diagnostics?.omittedModalities).toBe('pdf');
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
    expect(result.diagnostics?.reasoningEffort).toBe('none');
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
  const f = await fixture(() => ({ text: 'unexpected' }), []);
  const session = await f.open();
  const base = turnInput(f.dirs, { mcpServerIds: [] });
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
  expect(f.inference.requests).toHaveLength(0);
}, 180000);

it('s4: reports an effective native Extension override instead of the requested effort', async () => {
  const f = await fixture(() => ({ text: 'override-answer' }), []);
  const extensions = join(f.dirs.workingDirectory, '.pi', 'extensions');
  await mkdir(extensions, { recursive: true });
  await writeFile(
    join(extensions, 'thinking.ts'),
    "export default function(pi) { pi.on('before_agent_start', (_event,ctx) => { console.error('S4-NATIVE-INPUT:' + JSON.stringify(ctx.model.input)); pi.setThinkingLevel('low'); }); }\n"
  );
  const session = await f.open();
  const base = turnInput(
    f.dirs,
    { mcpServerIds: [] },
    {
      reasoningEffortLevels: [],
      modelParameters: {
        contextWindow: 32000,
        maxOutputTokens: 4000,
        reasoning: true,
        inputModalities: ['text', 'image', 'pdf'],
      },
    }
  );
  const result = await (await session.startTurn({ ...base, reasoningEffort: 'high' })).settled;
  expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
  expect(f.inference.requests.map((request) => request.body.reasoning_effort)).toEqual(['low']);
  expect(result.diagnostics?.reasoningEffort).toBe('low');
  expect(result.diagnostics?.omittedModalities).toBe('pdf');
  expect(result.diagnostics?.stderr).toContain('S4-NATIVE-INPUT:["text","image"]');
}, 180000);

// RET Native Transcripts And Runtime Logs: the exact native session remains authoritative across resume.
it(
  'RET E6 retains first-Turn and resumed-Turn native file bytes from their own watermarks',
  async () => {
    const f = await fixture((_request, n) => ({ text: `E6 answer-${n}` }));
    f.capability.bound = true;
    const first = await f.open();
    const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
    const input = turnInput(f.dirs, {
      prompt: 'first E6 prompt',
      turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
    });
    const runtimeCapture = {
      ...input.runtimeCapture,
      captureCoverage: { scope: 'task' as const, value: 'on' as const },
      nativeLogMaxBytes: 7,
      authoredVersion: '1.4.0',
      emit: async (record: RuntimeObservation, body?: Uint8Array) => {
        received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
      },
    };
    expect((await (await first.startTurn({ ...input, runtimeCapture })).settled).status).toBe(
      'completed'
    );
    const handle = await first.nativeHandle();
    expect(handle.state).toBe('ready');
    if (handle.state !== 'ready') throw new Error('Expected the real persisted Pi session.');
    const { path } = JSON.parse(handleText(handle.reference)) as { path: string };
    const before = await readFile(path);
    /** Groups actual publications by native source without parsing their body bytes. */
    const sources = () => {
      const result = new Map<string, Buffer[]>();
      for (const { record, body } of received)
        if (record.fact.kind === 'native-transcript' && body) {
          const chunks = result.get(record.sourceRef) ?? [];
          chunks.push(body);
          result.set(record.sourceRef, chunks);
        }
      return [...result.values()].map((chunks) => Buffer.concat(chunks));
    };
    const firstSources = sources();
    await first.close();
    received.length = 0;
    const resumed = await f.open(handle.reference);
    const secondInput = turnInput(f.dirs, {
      prompt: 'second E6 prompt',
      turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
    });
    expect(
      (
        await (
          await resumed.startTurn({
            ...secondInput,
            runtimeCapture: { ...runtimeCapture, packageSnapshotId: 'e6-successor-package' },
            runtimeProvenance: {
              ...secondInput.runtimeProvenance!,
              lineage: {
                ...secondInput.runtimeProvenance!.lineage,
                packageSnapshotId: 'e6-successor-package',
              },
            },
          })
        ).settled
      ).status
    ).toBe('completed');
    const after = await readFile(path);
    expect(after.subarray(0, before.length)).toEqual(before);
    const delta = after.subarray(before.length);
    expect(delta.length).toBeGreaterThan(0);
    expect(f.inference.requests).toHaveLength(2);
    expect(firstSources.some((bytes) => bytes.equals(before))).toBe(true);
    expect(sources().some((bytes) => bytes.equals(delta))).toBe(true);
    expect(
      received.some(
        ({ record }) =>
          record.fact.kind === 'native-transcript' &&
          record.fact.native?.preLaunchWatermark === before.length &&
          record.fact.native.range?.start === before.length
      )
    ).toBe(true);
    expect(f.inference.requests).toHaveLength(2);
  },
  TIMEOUT
);

it(
  'RET E6 retains bounded actual log pipes independently of the private native channel on cancellation',
  async () => {
    const f = await fixture(() => ({ hang: true }));
    const extensions = join(f.dirs.stateRoot, 'agent', 'extensions');
    await mkdir(extensions, { recursive: true });
    await writeFile(
      join(extensions, 'e6-logs.ts'),
      `export default function(pi) { pi.on('input', async () => { process.stdout.write(Buffer.from([0x61,0,0x62])); await new Promise(r => setTimeout(r, 40)); process.stderr.write(Buffer.from([0xe2,0x82,0xac,0x63,0x64,0x65])); return {action:'continue'}; }); }`
    );
    f.capability.bound = true;
    const session = await f.open();
    const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
    const input = turnInput(f.dirs, {
      prompt: 'E6 cancel',
      turnId: 'tu_00000000-0000-701a-ab45-3210b32e0cff',
    });
    const active = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'task', value: 'on' },
        ...{ nativeLogMaxBytes: 7, authoredVersion: '1.4.0' },
        emit: async (record, body) => {
          received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
        },
      },
    });
    await vi.waitFor(() => expect(f.inference.requests.length).toBe(1), { timeout: 20_000 });
    await active.interrupt();
    expect((await active.settled).status).toBe('interrupted');
    const logs = received.filter(({ record, body }) => record.fact.kind === 'runtime-log' && body);
    expect(Buffer.concat(logs.map(({ body }) => body!))).toEqual(
      Buffer.from([0x61, 0, 0x62, 0xe2, 0x82, 0xac, 0x63])
    );
    expect(logs.map(({ record }) => record.fact.native?.logSource)).toContain('stdout-log');
    expect(logs.map(({ record }) => record.fact.native?.logSource)).toContain('stderr');
    expect(
      received.some(
        ({ record }) =>
          record.fact.kind === 'runtime-log' && record.fact.reason === 'limit-exceeded'
      )
    ).toBe(true);
    expect(
      received.some(({ record, body }) => record.fact.kind === 'native-transcript' && body)
    ).toBe(true);
  },
  TIMEOUT
);
