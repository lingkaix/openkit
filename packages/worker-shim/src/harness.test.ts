const TEST_WORKER_LIVE_REPORT = {
  contract: 'openkit-worker-v2',
  adapters: [
    { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] },
    { kind: 'opencode', nativeVersion: '2.4.3', features: [] },
    { kind: 'pi', nativeVersion: '1.11.0', features: ['turn.steer'] },
  ],
};

// openkit-test-platform: posix
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as files from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import {
  createServer as createBridgeServer,
  constants as http2Constants,
  type OutgoingHttpHeaders,
  type ServerHttp2Stream,
} from 'node:http2';
import { type AddressInfo, connect, createServer as createListener } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  type AgentEnvironmentCredentialDeclaration,
  AgentEnvironmentPackageSchema,
  hashOpenKitTreeEntries,
} from '@openkit/config-schema';
import { allocateEntityId, isRecord } from '@openkit/protocol';

import {
  type HarnessResultEnvelope,
  type HarnessSessionOpenBody,
  HarnessSuccessBodySchemas,
  type HarnessTurnStartBody,
  type HarnessTurnSteerBody,
  WorkerControlHeartbeatRequestSchema,
} from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSmokeSession } from '../../../containers/worker-runtimes/smoke-session.mjs';
import type {
  WorkerAdapterResult,
  WorkerNativeHandle,
  WorkerResidentAdapter,
  WorkerResidentOpenInput,
  WorkerResidentSession,
  WorkerResidentTurnInput,
} from './adapter-registry.js';
import { createCodexResidentAdapter, openCodexResidentSession } from './adapters/codex.js';
import { CodexAppServer } from './adapters/codex-app-server.js';
import { deepseekResidentAdapter } from './adapters/deepseek.js';
import {
  createOpenCodeAdapter,
  OPENCODE_PROVIDER_ID,
  type OpenCodeAdapterDependencies,
} from './adapters/opencode.js';
import { createPiResidentAdapter, PiResidentBinding } from './adapters/pi.js';
import { CodexRuntimeCapture } from './codex-runtime-capture.js';
import * as controlClient from './control-client.js';
import { WorkerControlClient, type WorkerControlFetch } from './control-client.js';
import {
  createWorkerHarnessWithClock,
  createWorkerHarnessWithControls,
  createWorkerShimWithControls,
  type ResidentRuntimeControls,
  runWorkerHarness,
  WorkerHarness,
  WorkerShim,
} from './harness.js';
import {
  type CredentialHelperTurnBinding,
  SandboxIntegrationClient,
} from './integration-client.js';
import { LIFECYCLE_DEFAULTS, LifecycleDeadline, type WorkerClock } from './lifecycle-deadline.js';
import { NativeStartupAdmission } from './native-startup.js';
import { NativeRuntimeCapture } from './runtime-capture.js';
import { codexBinary } from './test-support/codex-binary.js';
import type { FakeChildProcess } from './test-support/fake-child-process.js';
import { WorkerTranscriptWriter } from './transcript.js';
import { initializeSessionWorkspace, runResidentTurn } from './turn.js';
import { TURN_TIMELINE_LABELS, TurnTimeline } from './turn-timeline.js';
import type {
  WorkerShimDesiredSet,
  WorkerShimInterrupt,
  WorkerShimInventory,
  WorkerShimKeyedWork,
  WorkerShimOperationKey,
  WorkerShimSession,
  WorkerShimStart,
  WorkerShimTurnInput,
} from './worker-shim-port.js';

const fixtureEntityIds = new Map<string, string>();
/** Allocates a logical fixture once; labels remain test correlation and never become native identity. */
function fixtureId(kind: 'launch' | 'th' | 'tu' | 'it', key: string): string {
  const owner = `${kind}:${key}`;
  let id = fixtureEntityIds.get(owner);
  if (!id) {
    id = allocateEntityId(kind);
    fixtureEntityIds.set(owner, id);
  }
  return id;
}

const loopFixture = vi.hoisted(() => ({
  client: null as Pick<SandboxIntegrationClient, 'ready' | 'close' | 'harnessControlFetch'> | null,
  events: [] as string[],
}));

const schedulingClock = vi.hoisted(() => ({ controlled: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof files>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return {
    ...actual,
    setTimeout: <T>(ms: number, value: T, options?: { signal?: AbortSignal }) => {
      if (!schedulingClock.controlled) return actual.setTimeout(ms, value, options);
      return new Promise<T>((resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        const abort = () => {
          clearTimeout(timer);
          reject(signal?.reason);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', abort);
          resolve(value);
        }, ms);
        signal?.addEventListener('abort', abort, { once: true });
      });
    },
  };
});

/** Explicit request-entry or release observation, independent of scheduling time. */
function observation() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Controls the real heartbeat/retry intervals while filesystem and native-fixture setup remain asynchronous. */
function controlSchedulingTime() {
  schedulingClock.controlled = true;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  return {
    advance: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    restore: () => {
      schedulingClock.controlled = false;
      vi.useRealTimers();
    },
  };
}

vi.mock('./integration-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./integration-client.js')>()),
  openSandboxIntegration: async () => {
    loopFixture.events.push('listener');
    if (!loopFixture.client) {
      throw new Error('Harness loop fixture is unavailable.');
    }
    return loopFixture.client;
  },
}));

/** Delegate behind the static-registry fixture entry, set by the registry test. */
const registryFixture = vi.hoisted(() => ({
  adapter: null as import('./adapter-registry.js').WorkerResidentAdapter | null,
}));

vi.mock('./adapter-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./adapter-registry.js')>();
  return {
    ...actual,
    WORKER_ADAPTERS: {
      ...actual.WORKER_ADAPTERS,
      'fixture-fourth': {
        openSession: (input: WorkerResidentOpenInput) => {
          if (!registryFixture.adapter) throw new Error('Registry fixture is unavailable.');
          return registryFixture.adapter.openSession(input);
        },
      },
    },
  };
});

const ADAPTER = 'fake';
const DIGEST = 'a'.repeat(64);

/** A distinct 43-character base64url credential derived from a seed. */
function credential(seed: string): string {
  return createHash('sha256').update(seed).digest('base64url');
}

/** SHA-256 hex of one byte string. */
function sha256(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Scripted behavior of one native Turn in the fake resident runtime. */
type TurnScript =
  | { readonly kind: 'complete'; readonly text?: string }
  | { readonly kind: 'fail' }
  | { readonly kind: 'hold' }
  | { readonly kind: 'reject'; readonly error?: unknown }
  | { readonly kind: 'reject-settlement'; readonly stopProved: boolean }
  | { readonly kind: 'interrupt-race'; readonly status: 'completed' | 'failed' }
  /** Keeps working: its interrupt rejects and it never settles. */
  | { readonly kind: 'stuck' };

/** One opened fake resident binding with its observable state. */
interface FakeResident {
  closed: boolean;
  closeFails: boolean;
  completedTurns: number;
  /** Completes a held Turn without interrupting its siblings. */
  finish(text?: string): void;
  /** Ends the resident host on its own. */
  exit(): void;
  /** Overrides the reported handle; null reports the default. */
  handleOverride: WorkerNativeHandle | null;
  readonly input: WorkerResidentOpenInput;
  interrupts: number;
  readonly turns: WorkerResidentTurnInput[];
}

/**
 * A deterministic resident adapter. A new conversation reports `pending` until one Turn completed
 * and then `ready` with `reference-<launchId>`; a resumed one reports the predecessor bytes.
 */
function fakeAdapter(
  options: {
    steer?: import('./adapter-registry.js').WorkerResidentTurn['steer'];
    closeFails?: boolean;
    initialHandle?: WorkerNativeHandle;
    openFails?: boolean;
    readyAtOpen?: boolean;
    resumeHandle?: WorkerNativeHandle;
    acknowledgeInput?: boolean;
  } = {}
) {
  const residents: FakeResident[] = [];
  const script: TurnScript[] = [];
  const adapter: WorkerResidentAdapter = {
    async openSession(input) {
      if (options.openFails) throw new Error('resident host failed to start');
      let exit!: () => void;
      const exited = new Promise<void>((resolve) => {
        exit = resolve;
      });
      const resident: FakeResident = {
        closed: false,
        closeFails: options.closeFails ?? false,
        completedTurns: 0,
        finish() {
          throw new Error('No held Turn is running.');
        },
        exit,
        handleOverride: options.initialHandle ?? null,
        input,
        interrupts: 0,
        turns: [],
      };
      residents.push(resident);
      return {
        exited,
        childState: () => (resident.closed ? 'absent' : 'running'),
        async close() {
          if (resident.closeFails) throw new Error('close failed');
          resident.closed = true;
        },
        async nativeHandle() {
          if (resident.handleOverride) return resident.handleOverride;
          if (input.resumeReference) {
            return options.resumeHandle ?? { reference: input.resumeReference, state: 'ready' };
          }
          return options.readyAtOpen || resident.completedTurns > 0
            ? { reference: Buffer.from(`reference-${input.launchId}`), state: 'ready' }
            : { state: 'pending' };
        },
        async startTurn(turnInput) {
          const next = script.shift() ?? { kind: 'complete' };
          if (next.kind === 'reject') throw next.error ?? new Error('native turn refused');
          resident.turns.push(turnInput);
          if (options.acknowledgeInput) turnInput.onInputAccepted?.();
          let interrupt!: () => void;
          const interrupted = new Promise<WorkerAdapterResult>((resolve) => {
            resident.finish = (text = `answer-${turnInput.turnId}`) =>
              resolve({ assistantText: text, status: 'completed', stopReason: 'completed' });
            interrupt = () =>
              resolve({
                assistantText: null,
                status: 'interrupted',
                stopReason: 'aborted',
                interruptRequested: true,
              });
          });
          if (next.kind === 'reject-settlement') {
            return {
              async interrupt() {
                resident.interrupts += 1;
                if (!next.stopProved) throw new Error('native stop unproved');
              },
              settled: new Promise<WorkerAdapterResult>((_resolve, reject) => {
                setTimeout(() => reject(new Error('native settlement unproved')), 10);
              }),
            };
          }
          if (next.kind === 'interrupt-race') {
            let settle!: (result: WorkerAdapterResult) => void;
            const settled = new Promise<WorkerAdapterResult>((resolve) => {
              settle = resolve;
            });
            return {
              async interrupt() {
                resident.interrupts += 1;
                settle(
                  next.status === 'completed'
                    ? {
                        assistantText: 'raced answer',
                        status: 'completed',
                        stopReason: 'completed',
                      }
                    : { assistantText: null, status: 'failed', stopReason: 'error' }
                );
                await settled;
              },
              settled,
            };
          }
          if (next.kind === 'stuck') {
            return {
              async interrupt() {
                resident.interrupts += 1;
                throw new Error('native interrupt failed');
              },
              settled: new Promise<WorkerAdapterResult>(() => undefined),
            };
          }
          const settled: Promise<WorkerAdapterResult> =
            next.kind === 'hold'
              ? interrupted
              : Promise.resolve(
                  next.kind === 'fail'
                    ? { assistantText: null, status: 'failed', stopReason: 'error' }
                    : {
                        assistantText: next.text ?? `answer-${turnInput.turnId}`,
                        status: 'completed',
                        stopReason: 'completed',
                      }
                );
          void settled.then((result) => {
            if (result.status === 'completed') resident.completedTurns += 1;
          });
          return {
            ...(options.steer ? { steer: options.steer } : {}),
            async interrupt() {
              resident.interrupts += 1;
              interrupt();
              await settled;
            },
            settled,
          };
        },
      };
    },
  };
  return { adapter, residents, script };
}

/** Records every Integration effect the Harness requests. */
function fakeIntegration(options: { readyAppendStatus?: number; registerFails?: boolean } = {}) {
  const calls: string[] = [];
  const loopbacks = new Map<
    string,
    { capabilityCredential: string; inferenceCredential: string }
  >();
  const finalStatuses: Array<{
    body: { status: string; diagnostics?: Record<string, string> };
    lineage: { turnId: string };
  }> = [];
  const boundTokens: unknown[] = [];
  const helperBindings: Array<CredentialHelperTurnBinding | undefined> = [];
  const agentSocketSessions: string[] = [];
  const client = {
    ready: Promise.resolve(),
    registerSessionLoopback(
      launchId: string,
      credentials: { capabilityCredential: string; inferenceCredential: string }
    ) {
      if (options.registerFails || loopbacks.has(launchId)) {
        throw new Error('loopback conflict');
      }
      loopbacks.set(launchId, credentials);
      calls.push(`register:${launchId}`);
    },
    destroySessionLoopback(launchId: string) {
      loopbacks.delete(launchId);
      calls.push(`destroy:${launchId}`);
    },
    async openCredentialAgentSocket(launchId: string): Promise<string> {
      agentSocketSessions.push(launchId);
      return join(tmpdir(), `openkit-component-agent-${launchId}.sock`);
    },
    bindTurnRouteTokens(
      launchId: string,
      tokens: unknown,
      helperBinding?: CredentialHelperTurnBinding
    ) {
      boundTokens.push(tokens);
      helperBindings.push(helperBinding);
      calls.push(`bind:${launchId}`);
    },
    clearTurnRouteTokens(launchId: string) {
      calls.push(`clear:${launchId}`);
    },
    async drainTurn(launchId: string) {
      calls.push(`drain:${launchId}`);
      return 0;
    },
    workerControlFetch: async (url: string, init: { body: string }) => {
      if (url.endsWith('/final-status')) {
        finalStatuses.push(JSON.parse(init.body) as (typeof finalStatuses)[number]);
      }
      if (
        options.readyAppendStatus &&
        url.endsWith('/events/append') &&
        init.body.includes('"worker.ready"')
      ) {
        return {
          ok: false,
          status: options.readyAppendStatus,
          text: async () => JSON.stringify({ code: 'conflict' }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
      };
    },
  } as unknown as SandboxIntegrationClient;
  return {
    agentSocketSessions,
    boundTokens,
    calls,
    client,
    finalStatuses,
    helperBindings,
    loopbacks,
  };
}

const fixtureRoots = new Set<string>();
afterEach(() => {
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
  fixtureRoots.clear();
});

/** One temporary Sandbox layout, a fake adapter and Integration, and command helpers. */
function harnessFixture(
  options: {
    adapter?: ReturnType<typeof fakeAdapter>;
    extraAdapters?: Readonly<Record<string, WorkerResidentAdapter>>;
    clock?: WorkerClock;
    removeInputSlot?: ResidentRuntimeControls['removeInputSlot'];
    /** Declares generated outputs for the output materialization regression. */
    outputSlot?: boolean;
    adapterId?: string;
    /** Uses the production registry instead of injecting the fake under this id. */
    registryAdapterId?: string;
    environment?: Record<string, string>;
    integration?: ReturnType<typeof fakeIntegration>;
    root?: string;
  } = {}
) {
  const adapterId = options.registryAdapterId ?? options.adapterId ?? ADAPTER;
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'openkit-worker-harness-'));
  if (options.root === undefined) fixtureRoots.add(root);
  const sandboxRoot = join(root, 'openkit');
  const nativeRoot = join(root, 'sandbox', 'native');
  const privateRoot = join(root, 'private');
  const fake = options.adapter ?? fakeAdapter();
  const integration = options.integration ?? fakeIntegration();
  const harnessOptions = {
    ...(options.registryAdapterId
      ? {}
      : { adapters: { [adapterId]: fake.adapter, ...options.extraAdapters } }),
    environment: options.environment ?? {},
    integration: integration.client,
    threadRootDirectory: nativeRoot,
    rootDirectory: privateRoot,
    sandboxRoot,
  };
  const runtimeControls: ResidentRuntimeControls | undefined =
    options.clock || options.removeInputSlot
      ? { clock: options.clock, removeInputSlot: options.removeInputSlot }
      : undefined;
  const harness = runtimeControls
    ? options.removeInputSlot
      ? createWorkerHarnessWithControls(harnessOptions, runtimeControls)
      : createWorkerHarnessWithClock(harnessOptions, options.clock!)
    : new WorkerHarness(harnessOptions);
  let sequence = 0;
  const send = (operation: string, body: Readonly<Record<string, unknown>>) =>
    harness.handle({
      body,
      harnessInstanceId: 'harness-one',
      operation: operation as never,
      operationId: sha256(`${root}:${sequence}`),
      schemaVersion: 2,
      sequence: sequence++,
    });
  const selector = (launchId: string) => ({
    launchId,
    harnessHandleId: `binding-${launchId}`,
  });
  const openBody = (
    launchId: string,
    extra: {
      resume?: { digest: string; locator: string } | null;
      initialPackage?: boolean;
      maxActiveTurns?: number;
      runtimeEnvironment?: Record<string, string>;
      nativeEnvironment?: Record<string, string>;
      threadId?: string;
    } = {}
  ): HarnessSessionOpenBody => {
    if (extra.initialPackage !== false && !existsSync(packagePath(launchId)))
      writePackage(launchId, 'initial', {
        ...(extra.threadId === undefined ? {} : { threadId: extra.threadId }),
        runtimeEnvNames: Object.keys(extra.runtimeEnvironment ?? {}),
      });
    return {
      ...selector(launchId),
      adapterId,
      bindingCompatibilityKey: DIGEST,
      capabilityLoopbackCredential: credential(`capability-${launchId}`),
      effectiveSetupGeneration: 1,
      inferenceLoopbackCredential: credential(`inference-${launchId}`),
      openAllowanceMs: 60_000,
      resume: extra.resume ?? null,
      ...(extra.maxActiveTurns === undefined ? {} : { maxActiveTurns: extra.maxActiveTurns }),
      ...(extra.runtimeEnvironment ? { runtimeEnvironment: extra.runtimeEnvironment } : {}),
      ...(extra.nativeEnvironment ? { nativeEnvironment: extra.nativeEnvironment } : {}),
      threadId: extra.threadId ?? 'th_00000000-0000-730e-88b8-d76794f39a2f',
      workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
    };
  };
  const open = (launchId: string, extra?: Parameters<typeof openBody>[1]) =>
    send('session.open', openBody(launchId, extra));
  const packagePath = (launchId: string) =>
    join(sandboxRoot, 'sessions', launchId, 'config', 'package.json');
  const contextRoot = (launchId: string) => join(sandboxRoot, 'sessions', launchId, 'context');
  /** Materializes the Turn's AEP where the owner would. */
  const writePackage = (
    launchId: string,
    turnId: string,
    extra: {
      allowedModels?: readonly string[];
      credentialDeclarations?: readonly AgentEnvironmentCredentialDeclaration[];
      captureCoverage?: { scope: 'server'; value: 'on' | 'off' };
      runtimeEnvNames?: readonly string[];
      nativeLogMaxBytes?: number;
      mcpIds?: readonly string[];
      skills?: unknown;
      threadId?: string;
    } = {}
  ) => {
    mkdirSync(join(sandboxRoot, 'sessions', launchId, 'config'), { recursive: true });
    writeFileSync(
      packagePath(launchId),
      JSON.stringify({
        capabilities: {
          mode: 'enabled',
          protocol: 'openkit-worker-capability-v1',
          routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
        },
        control: {
          adapter: { kind: 'openkit-worker-shim', targetRuntime: adapterId },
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
          mode: 'sandbox-integration',
        },
        credentials: {
          declarations: [
            ...(extra.runtimeEnvNames ?? []).map((name) => ({
              targetEnvVarName: name,
              visibility: 'runtime-env',
            })),
            ...(extra.credentialDeclarations ?? []),
          ],
        },
        extensions: {
          openkit: {
            turnInput: `input for ${turnId}`,
            sessionWorkspace: {
              layout: {
                slots: [
                  ...(options.outputSlot
                    ? [
                        {
                          id: 'turn-output',
                          kind: 'output',
                          path: `/openkit/sessions/${launchId}/outputs`,
                          access: 'read-write',
                          allowedSourceKinds: ['generated'],
                          allowedMaterializationModes: ['create-empty'],
                          retention: 'turn',
                        },
                      ]
                    : []),
                  {
                    kind: 'worktree',
                    access: 'read-write',
                    path: join(sandboxRoot, 'worktrees', launchId),
                  },
                ],
              },
            },
          },
        },
        llm: {
          mode: 'gateway',
          preferredLogicalModelId: 'model-a',
          routes: (extra.allowedModels ?? ['model-a']).map((model, index) => ({
            credentialVisibility: 'placeholder',
            endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
            id: `worker-inference-${index}`,
            model,
            providerInstanceId: 'provider-a',
          })),
        },
        observability: {
          captureCoverage: extra.captureCoverage ?? { scope: 'server', value: 'off' },
          ...(extra.nativeLogMaxBytes === undefined
            ? {}
            : { evidence: { nativeLogMaxBytes: extra.nativeLogMaxBytes } }),
        },
        runtime: { command: { argv: ['openkit-worker-shim'], workingDirectory: sandboxRoot } },
        scope: {
          launchId,
          threadId: extra.threadId ?? 'th_00000000-0000-730e-88b8-d76794f39a2f',
          turnId,
          workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
        },
        workspace: {
          root: sandboxRoot,
          inputs: [],
          ...(options.outputSlot
            ? {
                outputs: [
                  {
                    id: 'turn-output-root',
                    path: `/openkit/sessions/${launchId}/outputs`,
                    registerAsArtifacts: true,
                    retention: 'sync-on-turn-end',
                  },
                ],
              }
            : {}),
        },
        snapshotId: `package-${turnId}`,
        supply: {
          mcpServers: (extra.mcpIds ?? ['echo']).map((id) => ({ id })),
          ...(extra.skills === undefined ? {} : { skills: extra.skills }),
        },
      })
    );
  };
  const startBody = (launchId: string, turnId: string, leaseId = `lease-${turnId}`) => ({
    ...selector(launchId),
    aepRef: packagePath(launchId),
    capabilityToken: credential(`capability-token-${turnId}`),
    contextPackageId: `ctxpkg_${turnId}`,
    contextRef: contextRoot(launchId),
    deadline: '2099-01-01T00:00:00.000Z',
    inferenceToken: credential(`inference-token-${turnId}`),
    leaseId,
    packageSnapshotId: `package-${turnId}`,
    threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
    turnId,
    turnSequence: 0,
    workerControlToken: credential(`control-token-${turnId}`),
    workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
  });
  /** Materializes and starts one Turn. */
  const start = (
    launchId: string,
    turnId: string,
    extra: Parameters<typeof writePackage>[2] & { leaseId?: string } = {}
  ) => {
    writePackage(launchId, turnId, extra);
    return send('turn.start', startBody(launchId, turnId, extra.leaseId));
  };
  /** Waits until the binding no longer reports an active Turn. */
  const settle = async (launchId: string) => {
    await vi.waitFor(
      async () => {
        const inspected = await send('session.inspect', selector(launchId));
        expect(inspected.body.state).not.toBe('active');
      },
      { interval: 10, timeout: 5_000 }
    );
  };
  const referencePath = (launchId: string) =>
    join(
      nativeRoot,
      'th_00000000-0000-730e-88b8-d76794f39a2f',
      adapterId,
      'launch-references',
      launchId
    );
  return {
    adapterId,
    capturePath: (turnId: string, threadId = 'th_00000000-0000-730e-88b8-d76794f39a2f') =>
      join(nativeRoot, threadId, adapterId, 'capture', turnId),
    contextRoot,
    fake,
    harness,
    harnessOptions,
    integration,
    nativeRoot,
    open,
    openBody,
    packagePath,
    privateRoot,
    referencePath,
    root,
    runtimeControls,
    sandboxRoot,
    selector,
    send,
    settle,
    start,
    startBody,
    writePackage,
  };
}

/** Builds one exact private Harness command for the loop tests. */
function command(operation: string, sequence: number, body: Readonly<Record<string, unknown>>) {
  return {
    body,
    operation,
    operationId: sequence.toString(16).padStart(64, '0'),
    schemaVersion: 2 as const,
    sequence,
  };
}

/** Supplies the exact local start materials already admitted by the embedding owner. */
function workerLifetimeFixture(fixture = harnessFixture(), incarnationId = 'fixture-incarnation') {
  const authorizations = new Map<
    string,
    { worker: WorkerShimStart; body: HarnessSessionOpenBody }
  >();
  const inputs = new Map<string, { work: WorkerShimTurnInput; body: HarnessTurnStartBody }>();
  const steers = new Map<string, { work: WorkerShimKeyedWork; body: HarnessTurnSteerBody }>();
  const session: WorkerShimSession = {
    sandboxIncarnationId: incarnationId,
    connectionGeneration: 1,
  };
  const shim = fixture.runtimeControls
    ? createWorkerShimWithControls(
        fixture.harnessOptions,
        incarnationId,
        (workerId) => authorizations.get(workerId),
        {
          input: (id) => inputs.get(id),
          steer: (id) => steers.get(id),
        },
        fixture.runtimeControls
      )
    : new WorkerShim(
        fixture.harnessOptions,
        incarnationId,
        (workerId) => authorizations.get(workerId),
        {
          input: (id) => inputs.get(id),
          steer: (id) => steers.get(id),
        }
      );
  let revision = 0;
  const pollWork = async (
    work: Partial<Omit<WorkerShimDesiredSet, 'session' | 'revision'>>,
    carrier = session
  ) => {
    let report!: WorkerShimInventory;
    expect(
      await shim.poll(carrier, async (inventory) => {
        report = inventory;
        return {
          session: carrier,
          revision: ++revision,
          workers: [],
          inputs: [],
          steers: [],
          interrupts: [],
          acknowledgedOperations: [],
          ...work,
        };
      })
    ).toBe('applied');
    return report;
  };
  const poll = (workers: WorkerShimDesiredSet['workers'] = [], carrier = session) =>
    pollWork({ workers }, carrier);
  const admit = (
    name: string,
    workSlotRef = 'fixture-slot',
    resume: WorkerShimStart['resume'] = null,
    threadId?: string
  ) => {
    const launchId = fixtureId('launch', name);
    const worker = {
      workerId: name,
      adapterId: fixture.adapterId,
      launchId,
      workSlotRef,
      resume,
    };
    authorizations.set(name, {
      worker,
      body: fixture.openBody(launchId, {
        resume,
        ...(threadId === undefined ? {} : { threadId }),
      }),
    });
    return worker;
  };
  const admitInput = (
    worker: WorkerShimStart,
    name: string,
    options: { materialize?: boolean; digest?: string } = {}
  ): WorkerShimTurnInput => {
    const turnId = fixtureId('tu', name);
    const threadId = authorizations.get(worker.workerId)?.body.threadId;
    const body = {
      ...fixture.startBody(worker.launchId, turnId),
      ...(threadId ? { threadId } : {}),
    };
    if (options.materialize !== false) {
      fixture.writePackage(worker.launchId, turnId, threadId === undefined ? {} : { threadId });
    }
    const work = {
      operationId: name,
      workerId: worker.workerId,
      turnId,
      attemptId: `attempt-${name}`,
      inputRef: `input-${name}`,
      payloadDigest: options.digest ?? sha256(`input for ${turnId}`),
      routeGrant: `grant-${name}`,
    };
    inputs.set(name, { work, body });
    return work;
  };
  const admitSteer = (
    worker: WorkerShimStart,
    target: WorkerShimTurnInput,
    name: string,
    attemptId = target.attemptId
  ): WorkerShimKeyedWork => {
    const input = `steer ${name}`;
    const inputItemId = fixtureId('it', name);
    const work = {
      operationId: name,
      workerId: worker.workerId,
      turnId: target.turnId,
      attemptId,
      inputRef: inputItemId,
      payloadDigest: sha256(input),
    };
    const current = fixture.startBody(worker.launchId, target.turnId);
    const body = {
      ...fixture.selector(worker.launchId),
      workspaceId: current.workspaceId,
      threadId: authorizations.get(worker.workerId)?.body.threadId ?? current.threadId,
      turnId: target.turnId,
      leaseId: current.leaseId,
      packageSnapshotId: current.packageSnapshotId,
      turnSequence: current.turnSequence,
      inputItemId,
      inputDigest: work.payloadDigest,
      input,
    };
    steers.set(name, { work, body });
    return work;
  };
  return { ...fixture, admit, admitInput, admitSteer, session, shim, poll, pollWork };
}

/** Projects the three deciding Core acknowledgement fields. */
function shimKey({ operationId, workerId, payloadDigest }: WorkerShimOperationKey) {
  return { operationId, workerId, payloadDigest };
}

describe('Worker Shim keyed work', () => {
  it('2.2–2.3 retains a verified first input ACK across a lost report, reconnect and exact Core ACK', async () => {
    const f = workerLifetimeFixture(
      harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) })
    );
    const worker = f.admit('first-ack-worker');
    const receiverAccepted = observation();
    const handoff = observation();
    const contacts = vi.fn();
    const open = f.fake.adapter.openSession.bind(f.fake.adapter);
    vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (options) => {
      const child = await open(options);
      return {
        ...child,
        async startTurn(turn) {
          contacts(turn.turnInput);
          const handle = await child.startTurn(turn);
          turn.onInputAccepted?.();
          receiverAccepted.resolve();
          await handoff.promise;
          return handle;
        },
      };
    });
    await f.shim.start(worker);
    f.fake.script.push({ kind: 'hold' });
    const original = f.admitInput(worker, 'first-ack-input');
    const receipt = { kind: 'input', key: shimKey(original), disposition: 'accepted' };
    const pending = f.shim.keyedTurnInput(original);
    await receiverAccepted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeHandoff = await f.poll();
    handoff.resolve();
    const native = f.fake.residents[0]!;
    try {
      expect(await pending).toBe('accepted');
      expect(beforeHandoff.receipts).toEqual([receipt]);
      await expect(
        f.shim.poll(f.session, async (report) => {
          expect(report.receipts).toEqual([receipt]);
          throw new Error('fixture lost the accepted inventory');
        })
      ).rejects.toThrow('fixture lost the accepted inventory');
      const carrier = { ...f.session, connectionGeneration: 2 };
      expect(
        (
          await f.pollWork(
            {
              inputs: [original],
              acknowledgedOperations: [
                { ...shimKey(original), workerId: 'foreign-worker' },
                { ...shimKey(original), payloadDigest: DIGEST },
              ],
            },
            carrier
          )
        ).receipts
      ).toEqual([receipt]);
      expect(
        (await f.pollWork({ acknowledgedOperations: [shimKey(original)] }, carrier)).receipts
      ).toEqual([receipt]);
      await f.pollWork({ inputs: [original] }, carrier);
      expect((await f.pollWork({}, carrier)).receipts).toEqual([]);
      expect(await f.shim.keyedTurnInput(original)).toBe('accepted');
      expect(contacts).toHaveBeenCalledTimes(1);
      expect((await f.pollWork({}, carrier)).workers.map(({ state }) => state)).toEqual([
        'running',
      ]);
    } finally {
      native.finish();
      await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(1));
    }
    expect(existsSync(f.packagePath(worker.launchId))).toBe(false);
    const next = f.admitInput(worker, 'first-ack-next-input');
    expect(await f.shim.keyedTurnInput(next)).toBe('accepted');
    expect(contacts).toHaveBeenCalledTimes(2);
    expect(native.closed).toBe(false);
  });

  it.each(['accepted', 'lost'] as const)(
    '2.4 uses the exact active native steer outcome after a verified input ACK (%s)',
    async (outcome) => {
      const entered = observation();
      const release = observation();
      const ready = observation();
      let heldItem: string;
      const steer = vi.fn<NonNullable<import('./adapter-registry.js').WorkerResidentTurn['steer']>>(
        async ({ inputItemId, inputDigest }) => {
          if (inputItemId === heldItem) {
            entered.resolve();
            await release.promise;
          }
          if (outcome === 'lost') throw new Error('fixture lost the steer reply after contact');
          return { disposition: 'accepted', inputItemId, inputDigest };
        }
      );
      const fake = fakeAdapter({ acknowledgeInput: true, readyAtOpen: true, steer });
      const f = workerLifetimeFixture(harnessFixture({ adapter: fake }));
      const fetch = f.integration.client.workerControlFetch.bind(f.integration.client);
      vi.spyOn(f.integration.client, 'workerControlFetch').mockImplementation(
        async (path, init) => {
          if (String(init.body).includes('"worker.ready"')) ready.resolve();
          return fetch(path, init);
        }
      );
      const worker = f.admit(`keyed-ack-steer-${outcome}-worker`);
      await f.shim.start(worker);
      fake.script.push({ kind: 'hold' });
      const initial = f.admitInput(worker, `keyed-ack-steer-${outcome}-input`);
      expect(await f.shim.keyedTurnInput(initial)).toBe('accepted');
      await ready.promise;
      const foreign = f.admitSteer(
        worker,
        initial,
        `keyed-ack-steer-${outcome}-old`,
        'old-attempt'
      );
      expect(await f.shim.keyedSteer(foreign)).toBe('refused');
      const work = f.admitSteer(worker, initial, `keyed-ack-steer-${outcome}-first`);
      heldItem = work.inputRef;
      const pending = f.shim.keyedSteer(work);
      await entered.promise;
      const duplicate = f.shim.keyedSteer(work);
      release.resolve();
      const expected = outcome === 'accepted' ? 'accepted' : 'unknown';
      expect(await pending).toBe(expected);
      expect(await duplicate).toBe(expected);
      expect(steer).toHaveBeenCalledTimes(1);
      expect(steer).toHaveBeenCalledWith(
        {
          input: `steer ${work.operationId}`,
          inputDigest: work.payloadDigest,
          inputItemId: work.inputRef,
        },
        expect.any(LifecycleDeadline)
      );
      expect((await f.poll()).receipts).toContainEqual({
        kind: 'steer',
        key: shimKey(work),
        disposition: expected,
      });
      if (outcome === 'lost') {
        const next = f.admitSteer(worker, initial, 'keyed-ack-steer-after-loss');
        expect(await f.shim.keyedSteer(next)).toBe('refused');
      }
      expect(steer).toHaveBeenCalledTimes(1);
      fake.residents[0]!.finish();
      await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(1));
    }
  );

  it('2.1 refuses a conflicting grant arriving first without reserving the authorized operation', async () => {
    const f = workerLifetimeFixture();
    const worker = f.admit('keyed-grant-first-worker');
    await f.shim.start(worker);
    const original = f.admitInput(worker, 'keyed-grant-first-input');
    expect(await f.shim.keyedTurnInput({ ...original, routeGrant: 'wrong-grant' })).toBe('refused');
    expect((await f.poll()).receipts).toEqual([]);
    expect(await f.shim.keyedTurnInput(original)).toBe('unknown');
    expect(await f.shim.keyedTurnInput(original)).toBe('unknown');
    expect(f.fake.residents[0]?.turns).toHaveLength(1);
    expect((await f.poll()).receipts).toEqual([
      { kind: 'input', key: shimKey(original), disposition: 'unknown' },
    ]);
  });

  it('2.2 fences fresh input and steer before reporting unknown while settlement is held', async () => {
    const steer = vi.fn<NonNullable<import('./adapter-registry.js').WorkerResidentTurn['steer']>>(
      async ({ inputItemId, inputDigest }) => ({
        disposition: 'accepted',
        inputItemId,
        inputDigest,
      })
    );
    const fake = fakeAdapter({ readyAtOpen: true, steer });
    const f = workerLifetimeFixture(harnessFixture({ adapter: fake }));
    const worker = f.admit('keyed-held-unknown-worker');
    await f.shim.start(worker);
    fake.script.push({ kind: 'hold' });
    const original = f.admitInput(worker, 'keyed-held-unknown-input');
    expect(await f.shim.keyedTurnInput(original)).toBe('unknown');
    const native = f.fake.residents[0]!;
    try {
      expect(f.integration.finalStatuses).toHaveLength(0);
      const next = f.admitInput(worker, 'keyed-held-unknown-next', { materialize: false });
      expect(await f.shim.keyedTurnInput(next)).toBe('refused');
      const work = f.admitSteer(worker, original, 'keyed-held-unknown-steer');
      const disposition = await f.shim.keyedSteer(work);
      expect(steer).toHaveBeenCalledTimes(0);
      expect(disposition).toBe('refused');
      expect((await f.poll()).workers.map(({ state }) => state)).toEqual(['stopping']);
      expect(await f.shim.keyedTurnInput(original)).toBe('unknown');
      expect(native.turns).toHaveLength(1);
      expect(native.interrupts).toBe(0);
    } finally {
      native.finish();
      await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(1));
    }
  });

  it('2.1 reserves the original input and active Turn while materialized work awaits contact', async () => {
    const f = workerLifetimeFixture(
      harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) })
    );
    const worker = f.admit('keyed-original-worker');
    expect(await f.shim.start(worker)).toBe('accepted');
    const input = f.admitInput(worker, 'keyed-original-input');
    const contender = f.admitInput(worker, 'keyed-contender', { materialize: false });
    const beforeContact = observation();
    const release = observation();
    const fetch = f.integration.client.workerControlFetch.bind(f.integration.client);
    vi.spyOn(f.integration.client, 'workerControlFetch').mockImplementation(async (path, init) => {
      if (String(path).endsWith('/heartbeat') && String(init.body).includes(input.turnId)) {
        beforeContact.resolve();
        await release.promise;
      }
      return fetch(path, init);
    });
    const original = f.shim.keyedTurnInput(input);
    await beforeContact.promise;
    f.writePackage(worker.launchId, contender.turnId);
    const replay = f.shim.keyedTurnInput({ ...input });
    const conflicts = [
      { ...input, workerId: 'foreign-worker' },
      { ...input, turnId: contender.turnId },
      { ...input, attemptId: contender.attemptId },
      { ...input, inputRef: contender.inputRef },
      { ...input, payloadDigest: contender.payloadDigest },
      { ...input, routeGrant: contender.routeGrant },
    ];
    const conflictResults = conflicts.map((work) => f.shim.keyedTurnInput(work));
    const wrongKind = f.shim.keyedSteer(input);
    const native = f.fake.residents[0]!;
    try {
      const competing = await f.shim.keyedTurnInput(contender);
      expect(native.turns).toHaveLength(0);
      expect(competing).toBe('refused');
      expect((await f.pollWork({ acknowledgedOperations: [shimKey(input)] })).receipts).toEqual([
        { kind: 'input', key: shimKey(contender), disposition: 'refused' },
      ]);
      f.fake.script.push({ kind: 'hold' });
    } finally {
      release.resolve();
    }
    expect(await Promise.all([original, replay])).toEqual(['unknown', 'unknown']);
    expect(await Promise.all(conflictResults)).toEqual(Array(conflicts.length).fill('refused'));
    expect(await wrongKind).toBe('refused');
    expect(native.turns.map(({ turnInput }) => turnInput)).toEqual([`input for ${input.turnId}`]);
    expect((await f.poll()).receipts[0]).toEqual({
      kind: 'input',
      key: shimKey(input),
      disposition: 'unknown',
    });
    native.finish();
    await vi.waitFor(() => expect(native.closed).toBe(true));
  });

  it('2.1 refuses a digest mismatch in the actual materialized bytes before contact', async () => {
    const f = workerLifetimeFixture();
    const worker = f.admit('keyed-digest-worker');
    await f.shim.start(worker);
    const input = f.admitInput(worker, 'keyed-digest-input', { digest: DIGEST });
    await f.pollWork({ inputs: [input] });
    expect(f.fake.residents[0]?.turns).toHaveLength(0);
    expect((await f.poll()).receipts).toEqual([
      { kind: 'input', key: shimKey(input), disposition: 'refused' },
    ]);
    expect((await f.poll()).workers.map(({ state }) => state)).toEqual(['running']);
  });

  it('2.1 refuses materialized bytes from a different Turn even with the right digest', async () => {
    const f = workerLifetimeFixture();
    const worker = f.admit('keyed-wrong-package-worker');
    await f.shim.start(worker);
    const input = f.admitInput(worker, 'keyed-wrong-package-input');
    const path = f.packagePath(worker.launchId);
    const aep = JSON.parse(readFileSync(path, 'utf8'));
    aep.scope.turnId = fixtureId('tu', 'keyed-foreign-package');
    writeFileSync(path, JSON.stringify(aep));
    expect(await f.shim.keyedTurnInput(input)).toBe('refused');
    expect(f.fake.residents[0]?.turns).toHaveLength(0);
  });

  it.each(['throw', 'returned-handle'] as const)(
    '2.2–2.3 keeps a lost original native reply unknown through reconnect and exact ACK (%s)',
    async (lost) => {
      const f = workerLifetimeFixture(
        harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) })
      );
      const worker = f.admit(`keyed-lost-${lost}-worker`);
      const entered = observation();
      const reply = observation();
      const close = observation();
      const open = f.fake.adapter.openSession.bind(f.fake.adapter);
      const contacts = vi.fn();
      let childExited!: Promise<void>;
      vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (input) => {
        const child = await open(input);
        childExited = child.exited;
        return {
          ...child,
          async startTurn(turn) {
            contacts(turn.turnInput);
            entered.resolve();
            await reply.promise;
            if (lost === 'throw') throw new Error('fixture lost the reply after contact');
            return {
              interrupt: async () => undefined,
              settled: Promise.resolve({
                assistantText: null,
                status: 'failed',
                stopReason: 'error',
              }),
            };
          },
          async close() {
            await close.promise;
            await child.close();
          },
          nativeEvidence: () => ({}),
        };
      });
      await f.shim.start(worker);
      const original = f.admitInput(worker, `keyed-lost-${lost}-input`);
      const receipt = { kind: 'input', key: shimKey(original), disposition: 'unknown' };
      const pending = f.shim.keyedTurnInput(original);
      await entered.promise;
      try {
        expect((await f.poll()).receipts).toEqual([]);
        reply.resolve();
        expect(await pending).toBe('unknown');
        await vi.waitFor(async () =>
          expect((await f.poll()).workers.map(({ state }) => state)).toEqual(['stopping'])
        );
        await expect(
          f.shim.poll(f.session, async (report) => {
            expect(report.receipts).toEqual([receipt]);
            throw new Error('fixture lost the inventory report');
          })
        ).rejects.toThrow('fixture lost the inventory report');
        const carrier = { ...f.session, connectionGeneration: 2 };
        const wrongAck = [
          { ...shimKey(original), workerId: 'wrong-worker' },
          { ...shimKey(original), payloadDigest: DIGEST },
        ];
        expect(
          (
            await f.pollWork(
              {
                acknowledgedOperations: wrongAck,
                inputs: [original],
              },
              carrier
            )
          ).receipts
        ).toEqual([receipt]);
        expect((await f.pollWork({}, carrier)).receipts).toEqual([receipt]);
        const next = f.admitInput(worker, `keyed-lost-${lost}-next`);
        expect(await f.shim.keyedTurnInput(next)).toBe('refused');
        expect(
          await f.shim.keyedSteer(f.admitSteer(worker, original, `keyed-lost-${lost}-steer`))
        ).toBe('refused');
        await f.shim.stop(worker.workerId);
        f.fake.residents[0]!.exit();
        await childExited;
        const report = await f.pollWork({ acknowledgedOperations: [shimKey(original)] }, carrier);
        expect(report.workers.map(({ state }) => state)).toEqual(['exited']);
        expect(report.receipts.find(({ key }) => key.operationId === original.operationId)).toEqual(
          receipt
        );
        await f.pollWork({ inputs: [original] }, carrier);
        expect(
          (await f.pollWork({}, carrier)).receipts.some(
            ({ key }) => key.operationId === original.operationId
          )
        ).toBe(false);
        expect(await f.shim.keyedTurnInput(original)).toBe('unknown');
        expect(contacts).toHaveBeenCalledTimes(1);
      } finally {
        reply.resolve();
        close.resolve();
      }
    }
  );
});

/** Names the original desired cutoff for an exact Worker Turn and attempt. */
function desiredCutoff(
  input: WorkerShimTurnInput,
  requestId = 'cutoff-request'
): WorkerShimInterrupt {
  return {
    workerId: input.workerId,
    turnId: input.turnId,
    attemptId: input.attemptId,
    requestId,
    cause: 'observation_limit_reached',
  };
}

/** Separates contact, handoff, signal reply, and exact terminal proof on a real resident Turn. */
async function shimInterruptFixture(name: string, acknowledgeInput = false) {
  const f = workerLifetimeFixture(harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) }));
  const worker = f.admit(`interrupt-worker-${name}`);
  const contacted = observation();
  const handoff = observation();
  const signalReply = Promise.withResolvers<void>();
  const signalFinished = observation();
  const native = Promise.withResolvers<WorkerAdapterResult>();
  const contacts = vi.fn();
  const signals = vi.fn();
  const steers = vi.fn();
  const ready = observation();
  if (acknowledgeInput) {
    const fetch = f.integration.client.workerControlFetch.bind(f.integration.client);
    vi.spyOn(f.integration.client, 'workerControlFetch').mockImplementation(async (path, init) => {
      if (String(init.body).includes('"worker.ready"')) ready.resolve();
      return fetch(path, init);
    });
  }
  const open = f.fake.adapter.openSession.bind(f.fake.adapter);
  vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (options) => {
    const child = await open(options);
    if (options.launchId !== worker.launchId) return child;
    return {
      ...child,
      async startTurn(turn) {
        contacts(turn.turnInput);
        contacted.resolve();
        await handoff.promise;
        if (acknowledgeInput) turn.onInputAccepted?.();
        return {
          async steer({ inputItemId, inputDigest }) {
            steers();
            return { disposition: 'accepted', inputItemId, inputDigest };
          },
          async interrupt() {
            signals();
            try {
              await signalReply.promise;
            } finally {
              signalFinished.resolve();
            }
          },
          settled: native.promise,
        };
      },
    };
  });
  void signalReply.promise.catch(() => undefined);
  await f.shim.start(worker);
  const input = f.admitInput(worker, `interrupt-input-${name}`);
  const request = desiredCutoff(input);
  return {
    ...f,
    worker,
    input,
    request,
    contacted,
    contacts,
    handoff,
    native,
    signals,
    signalReply,
    signalFinished,
    steers,
    ready,
  };
}

const ordinaryNativeTerminal: WorkerAdapterResult = {
  status: 'completed',
  stopReason: 'completed',
  assistantText: null,
};
const cancelledNativeTerminal: WorkerAdapterResult = {
  status: 'interrupted',
  stopReason: 'aborted',
  assistantText: null,
  interruptRequested: true,
};

interface CutoffPeerControls {
  readonly alreadySent: boolean;
  readonly pause: (point: string) => Promise<void> | undefined;
  readonly sent: () => void;
  readonly interrupted: () => void;
}

/** Delays selected replies from a local native Codex protocol peer. */
function openCodexCutoffPeer(
  options: WorkerResidentOpenInput,
  sandboxRoot: string,
  login: boolean | undefined,
  resumed: boolean | undefined,
  holdOutbound: boolean,
  { alreadySent, pause, sent, interrupted }: CutoffPeerControls
): Promise<WorkerResidentSession> {
  const nativeThreadId = '10e81453-53bc-4f1d-8b3e-d8a7b7312991';
  const nativeTurn = { id: 'codex-preparation-turn', status: 'inProgress', items: [] };
  const accountId = 'fixture-account';
  const child = new EventEmitter() as FakeChildProcess;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 1_000_000_001;
  child.exitCode = null;
  child.signalCode = null;
  if (holdOutbound) {
    const write = child.stdin.write.bind(child.stdin);
    vi.spyOn(child.stdin, 'write').mockImplementation((...args) => {
      const written = write(...args);
      // Keep the native approval response in the real outbound queue until the test drains it.
      return JSON.parse(String(args[0])).id === 'held-approval' ? false : written;
    });
    const request = CodexAppServer.prototype.request;
    vi.spyOn(CodexAppServer.prototype, 'request').mockImplementation(function (
      this: CodexAppServer,
      method,
      ...args
    ) {
      const pending = request.call(this, method, ...args);
      if (method === 'turn/start')
        void pause('outbound write')?.then(() => child.stdin.emit('drain'));
      return pending;
    });
  }
  child.stdin.once('finish', () => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.stdout.end();
    child.stderr.end();
  });
  child.stdin.on('data', (chunk: Buffer) => {
    const { id, method, params } = JSON.parse(chunk.toString());
    if (id === undefined) return;
    if (method === 'turn/start') sent();
    if (method === 'turn/interrupt') interrupted();
    const results: Record<string, unknown> = {
      'account/login/start': { type: 'chatgptAuthTokens' },
      'account/read': { account: { type: 'chatgpt', id: accountId } },
      'config/read': { config: { mcp_servers: {} } },
      'thread/read': { thread: { id: nativeThreadId, cwd: sandboxRoot } },
      'thread/resume': { thread: { id: nativeThreadId } },
      'thread/start': { thread: { id: nativeThreadId } },
      'turn/start': {
        turn: {
          ...nativeTurn,
          status: alreadySent ? 'inProgress' : 'completed',
        },
      },
    };
    void (async () => {
      await pause(method);
      child.stdout.write(`${JSON.stringify({ id, result: results[method] ?? {} })}\n`);
      if (method === 'skills/extraRoots/set' && holdOutbound) {
        child.stdout.write(
          `${JSON.stringify({
            id: 'held-approval',
            method: 'item/commandExecution/requestApproval',
            params: {},
          })}\n`
        );
      }
      if (
        method === 'turn/interrupt' &&
        params.threadId === nativeThreadId &&
        params.turnId === nativeTurn.id
      ) {
        const terminal = {
          method: 'turn/completed',
          params: { threadId: nativeThreadId, turn: { ...nativeTurn, status: 'interrupted' } },
        };
        child.stdout.write(`${JSON.stringify(terminal)}\n`);
      }
    })();
  });
  return openCodexResidentSession(
    {
      ...options,
      ...(resumed ? { resumeReference: Buffer.from(nativeThreadId) } : {}),
      ...(login
        ? {
            hostManagedLogin: {
              acquire: async () => {
                await pause('login acquire');
                return {
                  accessToken: fixtureId('it', 'codex-preparation-login'),
                  accountId,
                  planType: null,
                  receiptId: 'fixture-receipt',
                  materialGeneration: 1,
                };
              },
              complete: async () => {
                await pause('login complete');
              },
              observe: async () => {},
            },
          }
        : {}),
    },
    { spawnProcess: () => child }
  );
}

/** Uses the existing private Pi channel peer and leaves its terminal pending for the interrupt case. */
function openPiCutoffPeer(
  input: WorkerResidentOpenInput,
  { alreadySent, pause, sent, interrupted }: CutoffPeerControls
): Promise<WorkerResidentSession> {
  const peer = fileURLToPath(new URL('./test-support/pi-channel-peer.mjs', import.meta.url));
  const adapter = createPiResidentAdapter({
    hostCommand: [process.execPath, peer],
    requestTimeoutMs: 1_500,
    closeExitTimeoutMs: 500,
    observeChannel(channel) {
      const write = channel.write.bind(channel);
      vi.spyOn(channel, 'write').mockImplementation((...args) => {
        const wrote = write(...args);
        const { op } = JSON.parse(String(args[0]));
        if (op === 'turn') {
          sent();
          void pause('op: turn');
        }
        if (op === 'interrupt') interrupted();
        return wrote;
      });
    },
  });
  return adapter.openSession({
    ...input,
    environment: {
      ...input.environment,
      PI_PEER_MODE: alreadySent ? 'interrupt-proved' : 'ordinary',
    },
  });
}

/** Supplies the minimum OpenCode SDK replies for a qualified first prompt and its terminal. */
function openOpenCodeCutoffPeer(
  input: WorkerResidentOpenInput,
  { alreadySent, pause, sent, interrupted }: CutoffPeerControls
): Promise<WorkerResidentSession> {
  let outcome: 'succeeded' | 'interrupted' | undefined;
  let prompted = false;
  const terminal = observation();
  const sessionId = 'cutoff-session';
  const promptId = 'cutoff-prompt';
  const model = { id: 'model-a', providerID: OPENCODE_PROVIDER_ID, enabled: true };
  const client = {
    agent: { get: async () => ({ data: { permissions: [] } }) },
    config: { get: async () => [] },
    debug: { location: { evict: async () => undefined } },
    location: { reload: async () => undefined },
    model: { list: async () => ({ data: [model] }) },
    experimental: { session: { wait: async () => undefined } },
    mcp: { list: async () => ({ data: [] }) },
    permission: { list: async () => [] },
    message: {
      list: async () => ({
        cursor: {},
        data: [
          { id: 'cutoff-terminal', type: 'idle', outcome },
          { id: promptId, type: 'user' },
        ],
      }),
    },
    session: {
      create: async () => ({ id: sessionId }),
      form: { list: async () => [] },
      get: async () => {
        if (prompted) await terminal.promise;
        return {
          id: sessionId,
          model,
          time: { idle: outcome ? Number.MAX_SAFE_INTEGER : 0 },
          outcome,
        };
      },
      move: async () => undefined,
      update: async () => undefined,
      prompt: async () => {
        prompted = true;
        sent();
        await pause('session.prompt');
        if (!alreadySent) {
          outcome = 'succeeded';
          terminal.resolve();
        }
        return { id: promptId };
      },
      interrupt: async (target: { sessionID: string }) => {
        interrupted();
        if (target.sessionID !== sessionId) return { interrupted: false };
        outcome = 'interrupted';
        terminal.resolve();
        return { interrupted: true };
      },
    },
  };
  const module = { OpenCode: { make: () => client } } as unknown as Awaited<
    ReturnType<NonNullable<OpenCodeAdapterDependencies['loadClient']>>
  >;
  return createOpenCodeAdapter({
    loadClient: async () => module,
    resolveBinary: () => 'fixture-opencode',
    spawnServer: () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 1_000_000_001,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null,
        kill: () => {
          child.stdin.end();
          return true;
        },
      });
      child.stdin.once('finish', () => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0, null);
      });
      queueMicrotask(() => child.stdout.write('server listening on http://127.0.0.1:9\n'));
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  }).openSession(input);
}

describe('Worker Shim desired interrupt', () => {
  it.each(['stop', 'cutoff'] as const)(
    '3.1 applies %s before fresh work in the same desired set',
    async (decision) => {
      const f = await shimInterruptFixture(`same-set-${decision}`);
      f.handoff.resolve();
      f.signalReply.resolve();
      f.native.resolve(ordinaryNativeTerminal);
      const steer = f.admitSteer(f.worker, f.input, `interrupt-same-set-steer-${decision}`);
      const desired = {
        inputs: [f.input],
        steers: [steer],
        ...(decision === 'stop'
          ? { workers: [{ state: 'stop' as const, workerId: f.worker.workerId }] }
          : { interrupts: [f.request] }),
      };
      await f.pollWork(desired);
      await f.pollWork(desired);
      const report = await f.poll();
      expect(f.contacts).toHaveBeenCalledTimes(0);
      expect(f.steers).toHaveBeenCalledTimes(0);
      expect(f.signals).toHaveBeenCalledTimes(0);
      expect(report.receipts.map(({ disposition }) => disposition)).toEqual(['refused', 'refused']);
      expect(report.interrupts).toEqual(
        decision === 'cutoff' ? [{ ...f.request, disposition: 'unknown' }] : []
      );
    }
  );

  it('3.1 rechecks cutoff after admitted preparation and before starting native work', async () => {
    const f = await shimInterruptFixture('held-preparation');
    const prepared = observation();
    const release = observation();
    const fetch = f.integration.client.workerControlFetch.bind(f.integration.client);
    vi.spyOn(f.integration.client, 'workerControlFetch').mockImplementation(async (path, init) => {
      if (String(path).endsWith('/heartbeat')) {
        prepared.resolve();
        await release.promise;
      }
      return fetch(path, init);
    });
    f.handoff.resolve();
    f.signalReply.resolve();
    f.native.resolve(ordinaryNativeTerminal);
    const pending = f.shim.keyedTurnInput(f.input);
    await prepared.promise;
    try {
      await f.pollWork({ interrupts: [f.request] });
      expect((await f.poll()).interrupts).toEqual([{ ...f.request, disposition: 'unknown' }]);
    } finally {
      release.resolve();
    }
    const disposition = await pending;
    expect(f.contacts).toHaveBeenCalledTimes(0);
    expect(f.signals).toHaveBeenCalledTimes(0);
    expect(f.steers).toHaveBeenCalledTimes(0);
    expect(disposition).toBe('refused');
    await f.pollWork({ interrupts: [f.request], inputs: [f.input] });
    expect(f.contacts).toHaveBeenCalledTimes(0);
  });

  it.each(
    [
      { stage: 'login acquire', login: true },
      { stage: 'account/read', login: true, resumed: true },
      { stage: 'account/login/start', login: true },
      { stage: 'login complete', login: true },
      { stage: 'config/read' },
      { stage: 'thread/start' },
      { stage: 'thread/unsubscribe', resumed: true },
      { stage: 'thread/resume', resumed: true },
      { stage: 'skills/extraRoots/set' },
      { stage: 'capture create' },
      { stage: 'capture write' },
      { stage: 'outbound write' },
      { stage: 'outbound write', scenario: 'no cutoff' },
      { stage: 'thread/start', scenario: 'no cutoff' },
      { stage: 'turn/start', scenario: 'already sent' },
      { adapterId: 'pi', stage: 'capture origin' },
      { adapterId: 'pi', stage: 'capture origin', scenario: 'no cutoff' },
      { adapterId: 'pi', stage: 'op: turn', scenario: 'already sent' },
      { adapterId: 'opencode', stage: 'capture origin' },
      { adapterId: 'opencode', stage: 'capture origin', scenario: 'no cutoff' },
      { adapterId: 'opencode', stage: 'session.prompt', scenario: 'already sent' },
    ].map((row) => ({ adapterId: 'codex', scenario: 'cutoff', ...row }))
  )(
    'checks $adapterId input after $stage ($scenario)',
    async ({ adapterId, stage, login, resumed, scenario }) => {
      const f = workerLifetimeFixture(harnessFixture({ adapterId }));
      const worker = f.admit(`${adapterId}-preparation-worker`);
      const entered = observation();
      const release = observation();
      const inputSent = observation();
      let preparing = false;
      let nativeInput = 0;
      let nativeInterrupt = 0;
      let signal: AbortSignal | undefined;
      const alreadySent = scenario === 'already sent';
      const cutBeforeInput = scenario === 'cutoff';
      const pause = (point: string) => {
        if (!preparing || point !== stage) return;
        entered.resolve();
        return release.promise;
      };

      const controls: CutoffPeerControls = {
        alreadySent,
        pause,
        sent: () => {
          nativeInput++;
          inputSent.resolve();
        },
        interrupted: () => {
          nativeInterrupt++;
        },
      };
      const holdOutbound = stage === 'outbound write';
      let resident: WorkerResidentSession | undefined;
      vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (options) => {
        const session =
          adapterId === 'codex'
            ? await openCodexCutoffPeer(
                options,
                f.sandboxRoot,
                login,
                resumed,
                holdOutbound,
                controls
              )
            : adapterId === 'pi'
              ? await openPiCutoffPeer(options, controls)
              : await openOpenCodeCutoffPeer(options, controls);
        resident = session;
        return {
          exited: session.exited,
          childState: () => session.childState(),
          close: () => session.close(),
          nativeHandle: () => session.nativeHandle(),
          startTurn(turn) {
            signal = turn.signal;
            // Keep capture delivery independent of the Shim's cancelled live event channel.
            const runtimeCapture = {
              ...turn.runtimeCapture,
              emit: async ({
                fact,
              }: Parameters<WorkerResidentTurnInput['runtimeCapture']['emit']>[0]) => {
                if (fact.kind === 'origin' && fact.phase === 'started')
                  await pause('capture origin');
              },
            };
            const modelParameters = {
              contextWindow: 128_000,
              maxOutputTokens: 16_000,
              inputModalities: ['text' as const],
              reasoning: false,
            };
            const llmRoute = {
              ...turn.llmRoute,
              ...(adapterId === 'pi' ? { modelParameters } : {}),
              ...(login
                ? {
                    credentialVisibility: 'runtime-token' as const,
                    endpoint: {
                      kind: 'openai-compatible' as const,
                      workerBaseUrl: 'https://chatgpt.com/backend-api',
                    },
                    modelParameters,
                  }
                : {}),
            };
            return session.startTurn({
              ...turn,
              ...(adapterId === 'opencode' ? { mcpServerIds: [] } : {}),
              runtimeCapture,
              llmRoute,
              allowedLlmRoutes: [llmRoute],
            });
          },
        };
      });

      const create = CodexRuntimeCapture.create.bind(CodexRuntimeCapture);
      const captureCreate = vi
        .spyOn(CodexRuntimeCapture, 'create')
        .mockImplementation(async (...args) => {
          await pause('capture create');
          return create(...args);
        });
      const write = CodexRuntimeCapture.prototype.writeStdout;
      const captureWrite = vi
        .spyOn(CodexRuntimeCapture.prototype, 'writeStdout')
        .mockImplementation(async function (this: CodexRuntimeCapture, chunk) {
          await pause('capture write');
          return write.call(this, chunk);
        });
      // Native image defaults are read only from this test's empty fixture home.
      vi.stubEnv('HOME', join(f.root, 'image-home'));
      try {
        await f.shim.start(worker);
        preparing = true;
        const input = f.admitInput(worker, `${adapterId}-preparation-input`);
        const request = desiredCutoff(input);
        const pending = f.shim.keyedTurnInput(input);
        await Promise.race([
          entered.promise,
          pending.then((disposition) => {
            throw new Error(`${adapterId} settled as ${disposition} before the ${stage} barrier.`);
          }),
        ]);
        expect(nativeInput).toBe(alreadySent ? 1 : 0);
        expect(nativeInterrupt).toBe(0);
        if (scenario !== 'no cutoff') {
          await f.pollWork({ interrupts: [request] });
          expect((await f.poll()).interrupts).toEqual([{ ...request, disposition: 'unknown' }]);
          expect(signal?.aborted).toBe(true);
        }
        release.resolve();
        if (cutBeforeInput) {
          await Promise.race([pending, inputSent.promise]);
          expect(nativeInput).toBe(0);
        }
        const disposition = await pending;
        expect(nativeInput).toBe(cutBeforeInput ? 0 : 1);
        expect(disposition).toBe(cutBeforeInput ? 'unknown' : 'accepted');
        if (alreadySent) {
          await vi.waitFor(async () =>
            expect((await f.poll()).interrupts).toEqual([{ ...request, disposition: 'cancelled' }])
          );
        } else if (cutBeforeInput) {
          expect((await f.poll()).interrupts).toEqual([{ ...request, disposition: 'unknown' }]);
        }
        expect(nativeInterrupt).toBe(alreadySent ? 1 : 0);
      } finally {
        release.resolve();
        await f.shim.stop(worker.workerId);
        if (resident instanceof PiResidentBinding) {
          resident.kill();
          await resident.exited;
        } else {
          await resident?.close().catch(() => undefined);
        }
        captureWrite.mockRestore();
        captureCreate.mockRestore();
        if (holdOutbound) vi.mocked(CodexAppServer.prototype.request).mockRestore();
        vi.unstubAllEnvs();
      }
    }
  );

  it('3.1 cuts off eligible steer in the same desired set after a verified input ACK', async () => {
    const f = await shimInterruptFixture('active-steer', true);
    f.handoff.resolve();
    expect(await f.shim.keyedTurnInput(f.input)).toBe('accepted');
    await f.ready.promise;
    const control = f.admitSteer(f.worker, f.input, 'interrupt-eligible-steer-control');
    expect(await f.shim.keyedSteer(control)).toBe('accepted');
    expect(f.steers).toHaveBeenCalledTimes(1);
    const steer = f.admitSteer(f.worker, f.input, 'interrupt-active-steer');
    try {
      await f.pollWork({ interrupts: [f.request], steers: [steer] });
      expect(f.contacts).toHaveBeenCalledTimes(1);
      expect(f.steers).toHaveBeenCalledTimes(1);
      expect(f.signals).toHaveBeenCalledTimes(1);
      expect((await f.poll()).receipts).toContainEqual({
        kind: 'steer',
        key: shimKey(steer),
        disposition: 'refused',
      });
    } finally {
      f.signalReply.resolve();
      f.native.resolve(cancelledNativeTerminal);
      await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(1));
    }
  });

  it('3.2 delivers one signal to the late original handle and waits for its exact cancellation', async () => {
    const f = await shimInterruptFixture('late-handoff');
    const pending = f.shim.keyedTurnInput(f.input);
    await f.contacted.promise;
    const foreign = { ...f.request, attemptId: 'foreign-attempt' };
    await f.pollWork({ interrupts: [f.request, foreign] });
    await f.pollWork({ interrupts: [f.request, foreign] });
    expect(f.signals).toHaveBeenCalledTimes(0);
    f.handoff.resolve();
    await pending;
    expect(f.signals).toHaveBeenCalledTimes(1);
    const carrier = { ...f.session, connectionGeneration: 2 };
    f.signalReply.resolve();
    await f.signalFinished.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const unproved = await f.pollWork({ interrupts: [f.request, foreign] }, carrier);
    expect(unproved.interrupts).toEqual([
      { ...f.request, disposition: 'unknown' },
      { ...foreign, disposition: 'unknown' },
    ]);
    const sibling = f.admit(
      'interrupt-foreign-worker',
      'foreign-slot',
      null,
      fixtureId('th', 'foreign-settlement')
    );
    await f.shim.start(sibling);
    f.fake.script.push({ kind: 'hold' });
    const foreignInput = f.admitInput(sibling, 'interrupt-foreign-input');
    await f.shim.keyedTurnInput(foreignInput);
    const siblingRequest = desiredCutoff(foreignInput, f.request.requestId);
    await f.pollWork({ interrupts: [siblingRequest] }, carrier);
    await vi.waitFor(async () =>
      expect((await f.pollWork({}, carrier)).interrupts).toEqual([
        ...unproved.interrupts,
        { ...siblingRequest, disposition: 'cancelled' },
      ])
    );
    expect(
      f.fake.residents.find(({ input }) => input.launchId === sibling.launchId)?.interrupts
    ).toBe(1);
    f.native.resolve(cancelledNativeTerminal);
    await f.native.promise;
    expect((await f.pollWork({}, carrier)).interrupts).toEqual([
      { ...f.request, disposition: 'cancelled' },
      { ...foreign, disposition: 'unknown' },
      { ...siblingRequest, disposition: 'cancelled' },
    ]);
    expect(f.contacts).toHaveBeenCalledTimes(1);
    expect(f.steers).toHaveBeenCalledTimes(0);
    expect(f.signals).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(2));
  });

  it('3.3 preserves the ordinary terminal when it wins before a desired interrupt can signal', async () => {
    const f = await shimInterruptFixture('terminal-wins');
    f.handoff.resolve();
    await f.shim.keyedTurnInput(f.input);
    f.native.resolve(ordinaryNativeTerminal);
    await f.native.promise;
    await f.pollWork({ interrupts: [f.request] });
    expect(f.signals).toHaveBeenCalledTimes(0);
    expect(f.contacts).toHaveBeenCalledTimes(1);
    expect(f.steers).toHaveBeenCalledTimes(0);
    await vi.waitFor(() =>
      expect(f.integration.finalStatuses.at(-1)?.body.status).toBe('completed')
    );
    expect((await f.poll()).interrupts).toEqual([{ ...f.request, disposition: 'unknown' }]);
  });

  it('3.3 does not signal a late handle whose ordinary terminal already won', async () => {
    const f = await shimInterruptFixture('late-terminal-wins');
    const started = f.shim.keyedTurnInput(f.input);
    await f.contacted.promise;
    await f.pollWork({ interrupts: [f.request] });
    f.native.resolve(ordinaryNativeTerminal);
    f.signalReply.resolve();
    f.handoff.resolve();
    await started;
    expect(f.contacts).toHaveBeenCalledTimes(1);
    expect(f.steers).toHaveBeenCalledTimes(0);
    expect(f.signals).toHaveBeenCalledTimes(0);
    expect((await f.poll()).interrupts).toEqual([{ ...f.request, disposition: 'unknown' }]);
    await vi.waitFor(() =>
      expect(f.integration.finalStatuses.at(-1)?.body.status).toBe('completed')
    );
  });

  it.each(['resolve', 'reject'] as const)(
    '3.3 keeps the original interrupt unknown across an ordinary terminal and native %s',
    async (answer) => {
      const f = await shimInterruptFixture(`ordinary-${answer}`);
      f.handoff.resolve();
      await f.shim.keyedTurnInput(f.input);
      await f.pollWork({ interrupts: [f.request] });
      expect(f.signals).toHaveBeenCalledTimes(1);
      f.native.resolve(ordinaryNativeTerminal);
      await f.native.promise;
      const expected = [{ ...f.request, disposition: 'unknown' }];
      expect((await f.poll()).interrupts).toEqual(expected);
      if (answer === 'resolve') f.signalReply.resolve();
      else f.signalReply.reject(new Error('fixture cannot prove native cancel'));
      await f.signalFinished.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      await vi.waitFor(() =>
        expect(f.integration.finalStatuses.at(-1)?.body.status).toBe('completed')
      );
      expect((await f.pollWork({ interrupts: [f.request] })).interrupts).toEqual(expected);
      expect((await f.poll()).interrupts).toEqual(expected);
      expect(f.signals).toHaveBeenCalledTimes(1);
      expect(f.contacts).toHaveBeenCalledTimes(1);
      expect(f.steers).toHaveBeenCalledTimes(0);
    }
  );

  it('3.4 keeps conflict, reused request ID and unrelated eligible input scoped to their original Turns', async () => {
    const f = await shimInterruptFixture('conflicts');
    f.handoff.resolve();
    await f.shim.keyedTurnInput(f.input);
    const requestConflict = { ...f.request, requestId: 'conflicting-request' };
    const { cause: _cause, ...causeConflict } = f.request;
    const reused = {
      ...f.request,
      turnId: fixtureId('tu', 'unentered-turn'),
      attemptId: 'unentered-attempt',
    };
    const desired = { interrupts: [f.request, requestConflict, causeConflict, reused, f.request] };
    await f.pollWork(desired);
    await f.pollWork(desired);
    expect(f.signals).toHaveBeenCalledTimes(1);
    f.signalReply.resolve();
    f.native.resolve(cancelledNativeTerminal);
    await f.native.promise;
    expect((await f.poll()).interrupts).toEqual([
      { ...f.request, disposition: 'cancelled' },
      { ...requestConflict, disposition: 'refused' },
      { ...causeConflict, disposition: 'refused' },
      { ...reused, disposition: 'unknown' },
    ]);
    const nextWorker = f.admit(
      'interrupt-unrelated-worker',
      'unrelated-slot',
      null,
      fixtureId('th', 'unrelated-turn')
    );
    await f.shim.start(nextWorker);
    const unrelated = f.admitInput(nextWorker, 'interrupt-unrelated-input');
    await f.pollWork({ inputs: [unrelated] });
    expect(
      f.fake.residents.find(({ input }) => input.launchId === nextWorker.launchId)?.turns
    ).toHaveLength(1);
    expect(f.contacts).toHaveBeenCalledTimes(1);
    expect(f.signals).toHaveBeenCalledTimes(1);
    expect(f.steers).toHaveBeenCalledTimes(0);
  });
});

describe('Worker Shim lifetime', () => {
  it('1.1 reserves the original ID and slot through suspended setup, replay and reconnect', async () => {
    const f = workerLifetimeFixture();
    const original = f.admit('lifetime-original');
    const contender = f.admit('lifetime-contender');
    const entered = observation();
    const release = observation();
    const open = vi.spyOn(f.fake.adapter, 'openSession');
    const socket = f.integration.client.openCredentialAgentSocket.bind(f.integration.client);
    const preparation = vi
      .spyOn(f.integration.client, 'openCredentialAgentSocket')
      .mockImplementation(async (id) => {
        entered.resolve();
        await release.promise;
        return socket(id);
      });

    const first = f.shim.start(original);
    await entered.promise;
    const duplicate = f.shim.start({ ...original });
    const settled = vi.fn();
    void first.then(settled);
    void duplicate.then(settled);
    const changed = [
      { ...original, adapterId: 'different' },
      { ...original, launchId: contender.launchId },
      { ...original, workSlotRef: 'different-slot' },
      { ...original, resume: { locator: contender.launchId, digest: DIGEST } },
    ].map((worker) => f.shim.start(worker));
    const competingStart = f.shim.start(contender);
    try {
      expect((await f.poll()).workers).toEqual([]);
      expect(open).toHaveBeenCalledTimes(0);
      expect(settled).toHaveBeenCalledTimes(0);
    } finally {
      release.resolve();
    }
    expect(await Promise.all([first, duplicate])).toEqual(['accepted', 'accepted']);
    expect(await Promise.all([...changed, competingStart])).toEqual(Array(5).fill('refused'));
    expect(preparation).toHaveBeenCalledTimes(1);
    expect(readdirSync(f.privateRoot)).toHaveLength(1);
    expect(f.fake.residents).toHaveLength(1);

    let lost!: WorkerShimInventory;
    await expect(
      f.shim.poll(f.session, async (inventory) => {
        lost = inventory;
        throw new Error('fixture lost the report');
      })
    ).rejects.toThrow('fixture lost the report');
    expect(lost.workers).toEqual([
      { workerId: original.workerId, state: 'running', stop: { kind: 'best-effort' } },
    ]);
    const reconnected = { ...f.session, connectionGeneration: 2 };
    expect(await f.poll([{ state: 'run', worker: original }], reconnected)).toEqual({
      ...lost,
      session: reconnected,
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('1.1 reserves a slot before the first retained resume read can yield', async () => {
    const f = workerLifetimeFixture();
    const locator = fixtureId('launch', 'lifetime-shared-predecessor');
    const reference = 'retained slot conversation';
    const resume = { locator, digest: sha256(reference) };
    const path = f.referencePath(locator);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, reference);
    const original = f.admit('lifetime-slot-first', 'fixture-slot', resume);
    const contender = f.admit('lifetime-slot-second', 'fixture-slot', resume);
    const firstRead = observation();
    const secondRead = observation();
    const releaseFirst = observation();
    const releaseSecond = observation();
    const { readFile: read } = await vi.importActual<typeof files>('node:fs/promises');
    let referenceReads = 0;
    const readGate = vi.spyOn(files, 'readFile').mockImplementation(async (file, options) => {
      if (file === path) {
        referenceReads += 1;
        const first = referenceReads === 1;
        (first ? firstRead : secondRead).resolve();
        await (first ? releaseFirst : releaseSecond).promise;
      }
      return read(file, options);
    });
    const open = vi.spyOn(f.fake.adapter, 'openSession');

    const first = f.shim.start(original);
    await firstRead.promise;
    const second = f.shim.start(contender);
    try {
      await Promise.race([second, secondRead.promise]);
      releaseFirst.resolve();
      expect(await first).toBe('accepted');
      releaseSecond.resolve();
      await second;
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
      readGate.mockRestore();
    }
    expect(open).toHaveBeenCalledTimes(1);
    expect(await second).toBe('refused');
    expect(readdirSync(f.privateRoot)).toHaveLength(1);
  });

  it.each(['before-start', 'before-open', 'during-open'] as const)(
    '1.2 keeps stop monotonic %s',
    async (cut) => {
      const f = workerLifetimeFixture();
      const worker = f.admit(`lifetime-stop-${cut}`);
      const entered = observation();
      const release = observation();
      const openSession = f.fake.adapter.openSession.bind(f.fake.adapter);
      const close = vi.fn();
      const readHandle = vi.fn();
      const open = vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (input) => {
        entered.resolve();
        if (cut === 'during-open') await release.promise;
        const child = await openSession(input);
        return {
          ...child,
          async nativeHandle() {
            readHandle();
            return child.nativeHandle();
          },
          close: async () => {
            close();
            await child.close();
          },
        };
      });
      if (cut === 'before-open') {
        const socket = f.integration.client.openCredentialAgentSocket.bind(f.integration.client);
        vi.spyOn(f.integration.client, 'openCredentialAgentSocket').mockImplementation(
          async (id) => {
            entered.resolve();
            await release.promise;
            return socket(id);
          }
        );
      }
      const start = cut === 'before-start' ? undefined : f.shim.start(worker);
      if (start) await entered.promise;
      try {
        await f.shim.stop(worker.workerId);
        await f.shim.stop(worker.workerId);
        expect(await f.shim.start(worker)).toBe('refused');
        expect((await f.poll()).workers.every((entry) => entry.state !== 'running')).toBe(true);
      } finally {
        release.resolve();
      }
      await start;
      await f.shim.stop(worker.workerId);
      expect(await f.shim.start(worker)).toBe('refused');
      expect(open).toHaveBeenCalledTimes(cut === 'during-open' ? 1 : 0);
      expect(close).toHaveBeenCalledTimes(cut === 'during-open' ? 1 : 0);
      expect(readHandle).toHaveBeenCalledTimes(0);
      expect(f.fake.residents.flatMap(({ turns }) => turns)).toEqual([]);
      expect((await f.poll()).workers.every((entry) => entry.state !== 'running')).toBe(true);
    }
  );

  it('1.2 does not register loopback after stop during retained resume validation', async () => {
    const f = workerLifetimeFixture();
    const locator = fixtureId('launch', 'lifetime-stop-resume-predecessor');
    const reference = 'retained conversation reference';
    const path = f.referencePath(locator);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, reference);
    const worker = f.admit('lifetime-stop-resume', 'fixture-slot', {
      locator,
      digest: sha256(reference),
    });
    const entered = observation();
    const release = observation();
    const { readFile: read } = await vi.importActual<typeof files>('node:fs/promises');
    const readGate = vi.spyOn(files, 'readFile').mockImplementation(async (file, options) => {
      if (file === path) {
        entered.resolve();
        await release.promise;
      }
      return read(file, options);
    });
    const register = vi.spyOn(f.integration.client, 'registerSessionLoopback');
    const open = vi.spyOn(f.fake.adapter, 'openSession');
    const start = f.shim.start(worker);
    await entered.promise;
    try {
      expect(await f.shim.stop(worker.workerId)).toBe('stopping');
    } finally {
      release.resolve();
      await start;
      readGate.mockRestore();
    }
    expect(await start).toBe('refused');
    expect(register).toHaveBeenCalledTimes(0);
    expect(open).toHaveBeenCalledTimes(0);
    expect(readFileSync(path, 'utf8')).toBe(reference);
    expect((await f.poll()).workers.every(({ state }) => state !== 'running')).toBe(true);
  });

  it('1.2 closes the handed-over child once while handle inspection is held', async () => {
    const f = workerLifetimeFixture();
    const worker = f.admit('lifetime-stop-held-handle');
    const inspectEntered = observation();
    const inspectRelease = observation();
    const closeRelease = observation();
    const closeFinished = observation();
    const openSession = f.fake.adapter.openSession.bind(f.fake.adapter);
    const close = vi.fn();
    const inspection = vi.fn();
    const open = vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (input) => {
      const child = await openSession(input);
      return {
        ...child,
        async nativeHandle() {
          inspectEntered.resolve();
          await inspectRelease.promise;
          inspection();
          return { state: 'ready', reference: Buffer.from('late native handle') };
        },
        async close() {
          close();
          await closeRelease.promise;
          await child.close();
          closeFinished.resolve();
        },
      };
    });
    const start = f.shim.start(worker);
    await inspectEntered.promise;
    try {
      expect(await f.shim.stop(worker.workerId)).toBe('stopping');
      expect(await f.shim.stop(worker.workerId)).toBe('stopping');
      expect(close).toHaveBeenCalledTimes(1);
      expect(inspection).toHaveBeenCalledTimes(0);
      expect((await f.poll()).workers.map(({ state }) => state)).toEqual(['stopping']);
      closeRelease.resolve();
      await closeFinished.promise;
      expect(inspection).toHaveBeenCalledTimes(0);
      expect(readdirSync(f.privateRoot)).toHaveLength(1);
    } finally {
      closeRelease.resolve();
      inspectRelease.resolve();
      await start;
    }
    expect(await start).toBe('unknown');
    expect(existsSync(f.referencePath(worker.launchId))).toBe(false);
    expect(await f.shim.stop(worker.workerId)).toBe('exited');
    expect(open).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect((await f.poll()).workers.map(({ state }) => state)).toEqual(['exited']);
    expect(readdirSync(f.privateRoot)).toHaveLength(0);
  });

  it.each(['missing', 'changed', 'matching'] as const)(
    '1.3 checks %s retained resume bytes before native open',
    async (bytes) => {
      const f = workerLifetimeFixture();
      const locator = fixtureId('launch', 'lifetime-predecessor');
      const reference = 'retained conversation reference';
      const worker = f.admit('lifetime-resume', 'fixture-slot', {
        locator,
        digest: sha256(reference),
      });
      const path = f.referencePath(locator);
      const original = bytes === 'changed' ? 'different conversation reference' : reference;
      if (bytes !== 'missing') {
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, original);
      }
      const open = vi.spyOn(f.fake.adapter, 'openSession');
      expect(await f.shim.start(worker)).toBe(bytes === 'matching' ? 'accepted' : 'refused');
      expect(open).toHaveBeenCalledTimes(bytes === 'matching' ? 1 : 0);
      if (bytes === 'matching') {
        expect(Buffer.from(f.fake.residents[0]!.input.resumeReference!).toString()).toBe(reference);
      }
      if (bytes !== 'missing') expect(readFileSync(path, 'utf8')).toBe(original);
    }
  );

  it.each(['pre-child', 'unproved-cleanup'] as const)(
    '1.3 preserves ID and keeps control material unless cleanup is proved after %s failure',
    async (failure) => {
      const f = workerLifetimeFixture();
      const worker = f.admit('lifetime-refused-open');
      const contender = f.admit('lifetime-after-refusal');
      const entered = observation();
      const release = observation();
      const close = vi.fn();
      const openSession = f.fake.adapter.openSession.bind(f.fake.adapter);
      let controlMaterial: string | undefined;
      const open = vi.spyOn(f.fake.adapter, 'openSession').mockImplementationOnce(async (input) => {
        if (failure === 'pre-child') {
          entered.resolve();
          await release.promise;
          throw new Error('fixture refused open before creating a child');
        }
        const child = await openSession(input);
        controlMaterial = join(input.controlRoot, 'close-proof.txt');
        writeFileSync(controlMaterial, 'original control material');
        return {
          ...child,
          async nativeHandle() {
            return { state: 'unknown' };
          },
          async close() {
            close();
            entered.resolve();
            await release.promise;
            throw new Error('fixture cannot prove child cleanup');
          },
        };
      });
      const first = f.shim.start(worker);
      const concurrent = f.admit('lifetime-during-refusal');
      await entered.promise;
      try {
        expect(await f.shim.start(concurrent)).toBe('refused');
      } finally {
        release.resolve();
      }
      expect(await first).toBe(failure === 'pre-child' ? 'refused' : 'unknown');
      expect(await f.shim.start(worker)).toBe(failure === 'pre-child' ? 'refused' : 'unknown');
      expect(readdirSync(f.privateRoot)).toHaveLength(failure === 'pre-child' ? 0 : 1);
      if (controlMaterial) {
        expect(readFileSync(controlMaterial, 'utf8')).toBe('original control material');
        await f.shim.stop(worker.workerId);
        await f.shim.stop(worker.workerId);
      }
      expect(close).toHaveBeenCalledTimes(failure === 'pre-child' ? 0 : 1);
      expect(f.fake.residents).toHaveLength(failure === 'pre-child' ? 0 : 1);
      expect(await f.shim.start(contender)).toBe(failure === 'pre-child' ? 'accepted' : 'refused');
      expect(open).toHaveBeenCalledTimes(failure === 'pre-child' ? 2 : 1);
    }
  );

  it.each(['spontaneous', 'after-stop'] as const)(
    '1.4 reports %s child exit without proving tree absence or reviving the ID',
    async (exitOrder) => {
      const f = workerLifetimeFixture();
      const original = f.admit('lifetime-child-exit');
      const closeEntered = observation();
      const closeRelease = observation();
      const closeFinished = observation();
      const pipesDrained = vi.fn();
      const openSession = f.fake.adapter.openSession.bind(f.fake.adapter);
      const open = vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (input) => {
        const child = await openSession(input);
        return {
          ...child,
          async close() {
            closeEntered.resolve();
            await closeRelease.promise;
            await child.close();
            pipesDrained();
            closeFinished.resolve();
          },
          nativeEvidence: () => ({ pipesDrained: pipesDrained.mock.calls.length === 1 }),
        };
      });
      expect(await f.shim.start(original)).toBe('accepted');
      if (exitOrder === 'after-stop') {
        expect(await f.shim.stop(original.workerId)).toBe('stopping');
        await closeEntered.promise;
        expect((await f.poll()).workers).toEqual([
          { workerId: original.workerId, state: 'stopping', stop: { kind: 'best-effort' } },
        ]);
      }
      try {
        f.fake.residents[0]!.exit();
        const time = controlSchedulingTime();
        const deadline = new LifecycleDeadline(25);
        try {
          expect(await f.shim.waitUntilAbsent(original.workerId, deadline)).toEqual({
            state: 'held',
          });
          expect((await f.poll()).workers).toEqual([
            { workerId: original.workerId, state: 'exited', stop: { kind: 'best-effort' } },
          ]);
          await time.advance(26);
          expect(deadline.remainingMs()).toBe(0);
          expect(await f.shim.start(original)).toBe('refused');
          expect(await f.shim.waitUntilAbsent(original.workerId, deadline)).toEqual({
            state: 'held',
          });
        } finally {
          time.restore();
        }
        if (exitOrder === 'after-stop') {
          closeRelease.resolve();
          await closeFinished.promise;
          expect(pipesDrained).toHaveBeenCalledTimes(1);
          expect(await f.shim.waitUntilAbsent(original.workerId, deadline)).toEqual({
            state: 'held',
          });
        }
        expect(open).toHaveBeenCalledTimes(1);
        expect(
          (await workerLifetimeFixture(harnessFixture(), 'replacement-incarnation').poll()).workers
        ).toEqual([]);
      } finally {
        closeRelease.resolve();
        if (exitOrder === 'after-stop') await closeFinished.promise;
      }
    }
  );
});

describe('concurrent Thread Turns', () => {
  it('starts eight independent Thread Turns in one Harness without a lower convenience cap', async () => {
    const f = harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) });
    const started: `launch_${string}`[] = [];
    const sessions = Array.from({ length: 8 }, () => allocateEntityId('launch'));
    const threads = sessions.map(() => allocateEntityId('th'));
    const turns = sessions.map(() => allocateEntityId('tu'));
    try {
      for (const [index, launchId] of sessions.entries()) {
        expect(await f.open(launchId, { threadId: threads[index]! })).toMatchObject({
          disposition: 'succeeded',
        });
      }
      f.fake.script.push(...sessions.map(() => ({ kind: 'hold' as const })));
      for (const [index, launchId] of sessions.entries()) {
        const turnId = turns[index]!;
        f.writePackage(launchId, turnId, { threadId: threads[index]! });
        const result = await f.send('turn.start', {
          ...f.startBody(launchId, turnId),
          threadId: threads[index]!,
        });
        if (result.disposition === 'succeeded') started.push(launchId);
        expect(result).toMatchObject({ disposition: 'succeeded', body: { state: 'started' } });
      }
      expect(f.fake.residents.every((resident) => resident.turns.length === 1)).toBe(true);
      expect(new Set(f.fake.residents.map((resident) => resident.input.stateRoot)).size).toBe(8);
      expect(
        new Set(f.fake.residents.map((resident) => resident.input.loopback.inferenceCredential))
          .size
      ).toBe(8);
    } finally {
      for (const launchId of started) {
        const index = sessions.indexOf(launchId);
        await f.send('turn.interrupt', {
          ...f.selector(launchId),
          turnId: turns[index]!,
          leaseId: `lease-${turns[index]}`,
          purpose: 'interrupt',
        });
        await f.settle(launchId);
      }
      for (const launchId of sessions)
        expect(await f.send('session.close', f.selector(launchId))).toMatchObject({
          disposition: 'succeeded',
        });
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});

describe('Thread-local Turn admission and capture', () => {
  it('hydrates helper comparisons into a later Turn and detaches the closed session collector', async () => {
    const f = harnessFixture();
    const session = fixtureId('launch', 'helper-comparison-lifetime');
    const freshSession = fixtureId('launch', 'helper-comparison-fresh');
    const firstTurn = fixtureId('tu', 'helper-comparison-first');
    const laterTurn = fixtureId('tu', 'helper-comparison-later');
    const freshTurn = fixtureId('tu', 'helper-comparison-fresh-turn');
    const comparison = 'opaque helper comparison value';
    const afterClose = 'opaque closed collector value';
    const declaration: AgentEnvironmentCredentialDeclaration = {
      id: 'helper-comparison',
      requirementId: 'helper-comparison',
      vaultGrantId: allocateEntityId('grant'),
      visibility: 'runtime-token',
      consumer: 'credential-helper',
      helper: { protocol: 'git', scheme: 'https', host: 'fixture.invalid', path: 'repository' },
    };
    try {
      expect((await f.open(session)).disposition).toBe('succeeded');
      f.fake.script.push({ kind: 'hold' });
      expect(
        (await f.start(session, firstTurn, { credentialDeclarations: [declaration] })).disposition
      ).toBe('succeeded');
      const binding = f.integration.helperBindings[0];
      // OLD must reach this behavioral frontier, not a missing native executable or socket.
      expect(typeof binding?.registerCredentialValues).toBe('function');
      if (!binding) throw new Error('Harness omitted the live helper binding.');
      expect(binding.lineage.launchId === session && binding.lineage.turnId === firstTurn).toBe(
        true
      );
      expect(
        binding.declarations.some(
          (entry) => entry.id === declaration.id && entry.vaultGrantId === declaration.vaultGrantId
        )
      ).toBe(true);
      const firstCapture = f.fake.residents[0]!.turns[0]!.runtimeCapture;
      expect(firstCapture !== undefined).toBe(true);
      if (!firstCapture) throw new Error('Harness omitted the current Turn capture context.');
      // Only the actual Harness-provided callback supplies this late comparison.
      binding.registerCredentialValues([comparison]);
      expect(firstCapture.credentialValues?.includes(comparison) ?? false).toBe(true);
      f.fake.residents[0]!.finish('benign first completion');
      await f.settle(session);
      expect(
        f.integration.finalStatuses.find((entry) => entry.lineage.turnId === firstTurn)?.body.status
      ).toBe('completed');

      f.fake.script.push({ kind: 'hold' });
      expect(
        (
          await f.start(session, laterTurn, {
            captureCoverage: { scope: 'server', value: 'on' },
            nativeLogMaxBytes: 65_536,
          })
        ).disposition
      ).toBe('succeeded');
      const laterCapture = f.fake.residents[0]!.turns[1]!.runtimeCapture;
      expect(laterCapture !== undefined).toBe(true);
      if (!laterCapture) throw new Error('Harness omitted the later Turn capture context.');
      expect(laterCapture.nativeLogMaxBytes).toBe(65_536);
      expect(laterCapture.captureCoverage).toEqual({ scope: 'server', value: 'on' });
      // There is deliberately no helper registration in this later Turn.
      expect(laterCapture.credentialValues?.includes(comparison) ?? false).toBe(true);
      let publishedBytes = 0;
      let credentialExcluded = false;
      const capture = new NativeRuntimeCapture({
        ...laterCapture,
        emit: async (record, body) => {
          publishedBytes += body?.byteLength ?? 0;
          credentialExcluded ||=
            record.content.state === 'unavailable' &&
            record.content.reason === 'credential-excluded';
          await laterCapture.emit(record, body);
        },
      });
      await capture.write('helper-comparison-native', Buffer.from(comparison), {
        harness: 'codex',
        format: 'application/octet-stream',
        runtimeOriginRef: null,
        logSource: 'stdout-log',
      });
      capture.end('helper-comparison-native');
      await capture.finish();
      expect(publishedBytes).toBe(0);
      expect(credentialExcluded).toBe(true);
      f.fake.residents[0]!.finish(comparison);
      await f.settle(session);
      const final = f.integration.finalStatuses.find((entry) => entry.lineage.turnId === laterTurn);
      expect(final?.body.status).toBe('failed');
      expect(JSON.stringify(final).includes(comparison)).toBe(false);
      expect(
        readFileSync(join(f.capturePath(laterTurn), 'events.jsonl'), 'utf8').includes(comparison)
      ).toBe(false);
      expect(f.integration.agentSocketSessions.filter((id) => id === session).length).toBe(1);
      expect((await f.send('session.close', f.selector(session))).disposition).toBe('succeeded');
      expect(f.fake.residents[0]!.closed).toBe(true);
      expect(f.integration.loopbacks.has(session)).toBe(false);
      expect(f.integration.calls.includes(`destroy:${session}`)).toBe(true);

      expect((await f.open(freshSession)).disposition).toBe('succeeded');
      f.fake.script.push({ kind: 'hold' });
      expect((await f.start(freshSession, freshTurn)).disposition).toBe('succeeded');
      const freshCapture = f.fake.residents[1]!.turns[0]!.runtimeCapture;
      expect(freshCapture !== undefined).toBe(true);
      if (!freshCapture) throw new Error('Harness omitted the fresh session capture context.');
      expect(Array.isArray(freshCapture.credentialValues)).toBe(true);
      expect(freshCapture.credentialValues?.includes(comparison) ?? false).toBe(false);
      // A retained observer reference is not authority to serve or mutate the fresh session.
      // A closed callback may refuse or discard, but must not register into the new live owner.
      try {
        binding.registerCredentialValues([afterClose]);
      } catch {
        // Private exception text must never enter the assertion output.
      }
      expect(freshCapture.credentialValues?.includes(afterClose) ?? false).toBe(false);
      expect(f.integration.loopbacks.has(session)).toBe(false);
      expect(f.integration.agentSocketSessions.filter((id) => id === freshSession).length).toBe(1);
      f.fake.residents[1]!.finish('benign fresh completion');
      await f.settle(freshSession);
      expect(
        f.integration.finalStatuses.find((entry) => entry.lineage.turnId === freshTurn)?.body.status
      ).toBe('completed');
    } finally {
      if (f.integration.loopbacks.has(session)) await f.send('session.close', f.selector(session));
      if (f.integration.loopbacks.has(freshSession))
        await f.send('session.close', f.selector(freshSession));
    }
  }, 30_000);

  it('does not consume a capacity declaration from an unsupported first open', async () => {
    const f = harnessFixture();
    expect(
      await f.open(fixtureId('launch', 'unsupported-capacity'), {
        maxActiveTurns: 2,
        runtimeEnvironment: { HOME: '/untrusted-home' },
      })
    ).toMatchObject({ disposition: 'refused', body: { reasonCode: 'unsupported' } });
    expect(f.fake.residents).toHaveLength(0);
    expect(await f.open(fixtureId('launch', 'first-valid-open'))).toMatchObject({
      disposition: 'succeeded',
      body: { maxActiveTurns: 20 },
    });
    expect(
      await f.send('session.close', f.selector(fixtureId('launch', 'first-valid-open')))
    ).toMatchObject({
      disposition: 'succeeded',
    });
  });

  it.each(['completed', 'failed'] as const)(
    'keeps a sibling running when one Thread reaches %s and closes',
    async (status) => {
      const f = harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) });
      const sessions = [fixtureId('launch', 'sibling-a'), fixtureId('launch', 'sibling-b')];
      try {
        for (const id of sessions)
          expect(await f.open(id, { threadId: fixtureId('th', id) })).toMatchObject({
            disposition: 'succeeded',
          });
        f.fake.script.push({ kind: 'hold' }, { kind: status === 'failed' ? 'fail' : 'hold' });
        for (const id of sessions) {
          f.writePackage(id, fixtureId('tu', `turn-${id}`), { threadId: fixtureId('th', id) });
          expect(
            await f.send('turn.start', {
              ...f.startBody(id, fixtureId('tu', `turn-${id}`)),
              threadId: fixtureId('th', id),
            })
          ).toMatchObject({ disposition: 'succeeded' });
        }
        if (status === 'completed') f.fake.residents[1]!.finish();
        await f.settle(fixtureId('launch', 'sibling-b'));
        const sealed = readFileSync(
          join(
            f.capturePath(
              fixtureId('tu', `turn-${fixtureId('launch', 'sibling-b')}`),
              fixtureId('th', fixtureId('launch', 'sibling-b'))
            ),
            'events.jsonl'
          )
        );
        expect(f.integration.finalStatuses).toMatchObject([
          {
            body: { status },
            lineage: { turnId: fixtureId('tu', `turn-${fixtureId('launch', 'sibling-b')}`) },
          },
        ]);
        expect(
          await f.send('session.close', f.selector(fixtureId('launch', 'sibling-b')))
        ).toMatchObject({
          disposition: 'succeeded',
        });
        expect(
          await f.send('session.inspect', f.selector(fixtureId('launch', 'sibling-a')))
        ).toMatchObject({
          body: { state: 'active', cleanupState: 'clean' },
        });
        expect(f.fake.residents[0]!.closed).toBe(false);
        expect(f.fake.residents[0]!.interrupts).toBe(0);
        expect(f.integration.calls).not.toContain(`clear:${fixtureId('launch', 'sibling-a')}`);
        f.fake.residents[0]!.finish();
        await f.settle(fixtureId('launch', 'sibling-a'));
        expect(
          readFileSync(
            join(
              f.capturePath(
                fixtureId('tu', `turn-${fixtureId('launch', 'sibling-b')}`),
                fixtureId('th', fixtureId('launch', 'sibling-b'))
              ),
              'events.jsonl'
            )
          )
        ).toEqual(sealed);
        const first = readFileSync(
          join(
            f.capturePath(
              fixtureId('tu', `turn-${fixtureId('launch', 'sibling-a')}`),
              fixtureId('th', fixtureId('launch', 'sibling-a'))
            ),
            'events.jsonl'
          ),
          'utf8'
        );
        expect(first).not.toContain(fixtureId('tu', `turn-${fixtureId('launch', 'sibling-b')}`));
        expect(sealed.toString('utf8')).not.toContain(
          fixtureId('tu', `turn-${fixtureId('launch', 'sibling-a')}`)
        );
      } finally {
        for (const id of sessions) {
          await f.send('turn.interrupt', {
            ...f.selector(id),
            turnId: fixtureId('tu', `turn-${id}`),
            leaseId: `lease-${fixtureId('tu', `turn-${id}`)}`,
            purpose: 'interrupt',
          });
          await f.send('session.close', f.selector(id));
        }
      }
    }
  );

  it('reserves the configured bound before asynchronous preparation and releases only the named Turn', async () => {
    const f = harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) });
    const sessions = [
      fixtureId('launch', 'bounded-a'),
      fixtureId('launch', 'bounded-b'),
      fixtureId('launch', 'bounded-c'),
    ];
    try {
      for (const id of sessions) {
        expect(
          await f.open(id, { maxActiveTurns: 2, threadId: fixtureId('th', id) })
        ).toMatchObject({
          disposition: 'succeeded',
          body: { maxActiveTurns: 2 },
        });
        f.writePackage(id, fixtureId('tu', `turn-${id}`), { threadId: fixtureId('th', id) });
      }
      expect(
        await f.open(fixtureId('launch', 'conflicting-capacity'), {
          maxActiveTurns: 8,
          threadId: fixtureId('th', 'capacity-other'),
        })
      ).toMatchObject({ disposition: 'refused', body: { reasonCode: 'conflict' } });
      expect(f.fake.residents).toHaveLength(3);
      f.fake.script.push({ kind: 'hold' }, { kind: 'hold' }, { kind: 'hold' });
      const results = await Promise.all(
        sessions.map((id) =>
          f.send('turn.start', {
            ...f.startBody(id, fixtureId('tu', `turn-${id}`)),
            threadId: fixtureId('th', id),
          })
        )
      );
      expect(results.slice(0, 2)).toMatchObject([
        { disposition: 'succeeded' },
        { disposition: 'succeeded' },
      ]);
      expect(results[2]).toMatchObject({
        disposition: 'refused',
        body: { reasonCode: 'busy', exhaustedBound: 'harness.activeTurns' },
      });
      expect(f.fake.residents[2]!.turns).toHaveLength(0);
      expect(
        await f.send('turn.interrupt', {
          ...f.selector(fixtureId('launch', 'bounded-a')),
          turnId: fixtureId('tu', `turn-${fixtureId('launch', 'bounded-a')}`),
          leaseId: `lease-${fixtureId('tu', `turn-${fixtureId('launch', 'bounded-a')}`)}`,
          purpose: 'interrupt',
        })
      ).toMatchObject({ disposition: 'succeeded' });
      expect(f.fake.residents[1]!.interrupts).toBe(0);
      expect(
        await f.send('session.inspect', f.selector(fixtureId('launch', 'bounded-b')))
      ).toMatchObject({
        body: { state: 'active' },
      });
      expect(
        await f.send('turn.start', {
          ...f.startBody(
            fixtureId('launch', 'bounded-c'),
            fixtureId('tu', `turn-${fixtureId('launch', 'bounded-c')}`)
          ),
          threadId: fixtureId('th', fixtureId('launch', 'bounded-c')),
        })
      ).toMatchObject({ disposition: 'succeeded' });
    } finally {
      for (const id of sessions) {
        await f.send('turn.interrupt', {
          ...f.selector(id),
          turnId: fixtureId('tu', `turn-${id}`),
          leaseId: `lease-${fixtureId('tu', `turn-${id}`)}`,
          purpose: 'interrupt',
        });
        await f.send('session.close', f.selector(id));
      }
    }
  });

  it('never overwrites a sealed capture when a Turn identity is reused', async () => {
    const f = harnessFixture();
    await f.open(fixtureId('launch', 'sealed-session'));
    expect(
      await f.start(fixtureId('launch', 'sealed-session'), fixtureId('tu', 'sealed-turn'))
    ).toMatchObject({
      disposition: 'succeeded',
    });
    await f.settle(fixtureId('launch', 'sealed-session'));
    const path = join(f.capturePath(fixtureId('tu', 'sealed-turn')), 'events.jsonl');
    const sealed = readFileSync(path);
    expect(
      await f.start(fixtureId('launch', 'sealed-session'), fixtureId('tu', 'sealed-turn'))
    ).toMatchObject({
      disposition: 'refused',
      body: { reasonCode: 'dependency_failed' },
    });
    await f.settle(fixtureId('launch', 'sealed-session'));
    expect(f.fake.residents[0]!.turns).toHaveLength(1);
    expect(readFileSync(path)).toEqual(sealed);
    expect(
      await f.send('session.close', f.selector(fixtureId('launch', 'sealed-session')))
    ).toMatchObject({
      disposition: 'succeeded',
    });
    expect(readFileSync(path)).toEqual(sealed);
  });
});

describe('generated launch_00000000-0000-78db-b351-5366ba974132 output slot', () => {
  it('prepares before native open, clears between Turns, and preserves sibling output', async () => {
    const f = harnessFixture({ outputSlot: true });
    const output = join(
      f.sandboxRoot,
      'sessions',
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'outputs'
    );
    const sibling = join(
      f.sandboxRoot,
      'sessions',
      'launch_00000000-0000-7f1d-8ec1-f695d6b796c3',
      'outputs'
    );
    const openSession = f.fake.adapter.openSession.bind(f.fake.adapter);
    vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (input) => {
      expect(existsSync(join(f.sandboxRoot, 'sessions', input.launchId, 'outputs'))).toBe(true);
      return openSession(input);
    });
    expect((await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1')).disposition).toBe(
      'succeeded'
    );
    expect(existsSync(output)).toBe(true);
    expect(
      (
        await f.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3', {
          threadId: 'th_00000000-0000-779e-b7fd-63d275d430ba',
        })
      ).disposition
    ).toBe('succeeded');
    writeFileSync(join(sibling, 'sibling.md'), 'Keep sibling output');
    writeFileSync(join(output, 'old.md'), 'Prior Turn output');
    expect(
      (
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-728f-b5ef-339045c5c943'
        )
      ).disposition
    ).toBe('succeeded');
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(readdirSync(output)).toEqual([]);
    writeFileSync(join(output, 'first.md'), 'First Turn output');
    expect(
      (
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-76b2-a87b-0fbc6b7c3277'
        )
      ).disposition
    ).toBe('succeeded');
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(readdirSync(output)).toEqual([]);
    expect(readFileSync(join(sibling, 'sibling.md'), 'utf8')).toBe('Keep sibling output');
  });
});

describe('session.open workspace initialization', () => {
  // Worker Control Protocol: the image smoke is a live session.open sender, with no provider Turn.
  it('opens, inspects and closes the worker image smoke session without a Turn', async () => {
    const f = harnessFixture({ adapterId: 'codex' });
    const launchId = allocateEntityId('launch');
    f.writePackage(launchId, allocateEntityId('tu'));
    const { scope } = JSON.parse(readFileSync(f.packagePath(launchId), 'utf8'));
    const session = createSmokeSession(
      f.harness,
      f.adapterId,
      scope,
      LIFECYCLE_DEFAULTS.nativeOpenMs
    );

    const opened = await session.open();
    const inspected = await session.inspect();
    const closed = await session.close();
    expect({ opened, inspected, closed }).toMatchObject({
      opened: { disposition: 'succeeded', body: { state: 'open' } },
      inspected: { disposition: 'succeeded', body: { state: 'open' } },
      closed: { disposition: 'succeeded', body: { state: 'closed', privateState: 'absent' } },
    });
  });

  it('resumes after Sandbox recreation only on the retained native root', async () => {
    const first = harnessFixture();
    expect(await first.open('launch_00000000-0000-7920-9e7e-e8e304a0b149')).toMatchObject({
      disposition: 'succeeded',
    });
    expect(
      await first.start(
        'launch_00000000-0000-7920-9e7e-e8e304a0b149',
        'tu_00000000-0000-79f9-be9c-49132fdf1f25'
      )
    ).toMatchObject({
      disposition: 'succeeded',
    });
    await first.settle('launch_00000000-0000-7920-9e7e-e8e304a0b149');
    expect(
      await first.send(
        'session.close',
        first.selector('launch_00000000-0000-7920-9e7e-e8e304a0b149')
      )
    ).toMatchObject({ disposition: 'succeeded' });
    const reference = readFileSync(
      first.referencePath('launch_00000000-0000-7920-9e7e-e8e304a0b149')
    );
    const resume = {
      digest: sha256(reference),
      locator: 'launch_00000000-0000-7920-9e7e-e8e304a0b149',
    };
    // Sandbox deletion removes disposable roots but retains the complete data mount.
    rmSync(first.privateRoot, { force: true, recursive: true });
    rmSync(first.sandboxRoot, { force: true, recursive: true });
    const reattached = harnessFixture({ root: first.root });
    expect(
      await reattached.open('launch_00000000-0000-7466-a82d-99bb16868329', { resume })
    ).toMatchObject({
      body: { nativeHandleDigest: resume.digest, nativeHandleState: 'ready', state: 'open' },
      disposition: 'succeeded',
    });
    expect(Buffer.from(reattached.fake.residents[0]!.input.resumeReference!)).toEqual(reference);
    expect(
      await reattached.send(
        'session.close',
        reattached.selector('launch_00000000-0000-7466-a82d-99bb16868329')
      )
    ).toMatchObject({ disposition: 'succeeded' });
    // A fresh association can use the same logical Thread while mounting different bytes.
    const fresh = harnessFixture();
    expect(
      await fresh.open('launch_00000000-0000-7b04-8f8f-87b9304d91f1', { resume })
    ).toMatchObject({
      body: { reasonCode: 'missing' },
      disposition: 'refused',
    });
    expect(fresh.fake.residents).toHaveLength(0);
    expect(fresh.integration.loopbacks.size).toBe(0);
    expect(readFileSync(first.referencePath(resume.locator))).toEqual(reference);
    writeFileSync(first.referencePath(resume.locator), 'corrupt reference');
    const corrupt = harnessFixture({ root: first.root });
    expect(
      await corrupt.open('launch_00000000-0000-792c-9dc4-882c9f8d03c6', { resume })
    ).toMatchObject({
      body: { reasonCode: 'conflict' },
      disposition: 'refused',
    });
    expect(corrupt.fake.residents).toHaveLength(0);
    expect(corrupt.integration.loopbacks.size).toBe(0);
  });

  it('initializes the source-less empty work slot before the native runtime opens', async () => {
    const fixture = harnessFixture();
    fixture.writePackage('launch_00000000-0000-7611-b4c4-b40b4a79bfea', 'initial');
    const path = join(
      fixture.sandboxRoot,
      'worktrees',
      'launch_00000000-0000-7611-b4c4-b40b4a79bfea'
    );
    expect(existsSync(path)).toBe(false);
    const nativeEnvironment = { HELLO_NATIVE: 'hello', EMPTY_NATIVE: '' };
    const packagePath = fixture.packagePath('launch_00000000-0000-7611-b4c4-b40b4a79bfea');
    const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
    manifest.runtime.environment = {
      imageDigest: `sha256:${'a'.repeat(64)}`,
      defaultsDigest: `sha256:${'b'.repeat(64)}`,
      values: nativeEnvironment,
    };
    writeFileSync(packagePath, JSON.stringify(manifest));
    const openSession = fixture.fake.adapter.openSession.bind(fixture.fake.adapter);
    const boundary = vi
      .spyOn(fixture.fake.adapter, 'openSession')
      .mockImplementation(async (input) => {
        expect(existsSync(path)).toBe(true);
        expect(readdirSync(path)).toEqual([]);
        expect(input.environment).toMatchObject(nativeEnvironment);
        return await openSession(input);
      });
    const result = await fixture.open('launch_00000000-0000-7611-b4c4-b40b4a79bfea', {
      nativeEnvironment,
    });
    expect(result.disposition).toBe('succeeded');
    expect(boundary).toHaveBeenCalledOnce();
    expect(existsSync(path)).toBe(true);
    expect(readdirSync(path)).toEqual([]);
    expect(fixture.fake.residents).toHaveLength(1);
  });
  it.each(['scope', 'root', 'slots', 'slot-path', 'supply'])(
    'refuses incompatible initial %s before native open',
    async (part) => {
      const fixture = harnessFixture();
      fixture.writePackage('launch_00000000-0000-725f-a6dd-f089e553a939', 'initial');
      const path = join(
        fixture.sandboxRoot,
        'sessions',
        'launch_00000000-0000-725f-a6dd-f089e553a939',
        'config',
        'package.json'
      );
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      if (part === 'scope') manifest.scope.threadId = 'foreign';
      if (part === 'root') delete manifest.workspace.root;
      if (part === 'slots') delete manifest.extensions.openkit.sessionWorkspace.layout.slots;
      if (part === 'slot-path')
        manifest.extensions.openkit.sessionWorkspace.layout.slots[0].path = 42;
      if (part === 'supply')
        manifest.supply = {
          skills: [
            {
              id: 'missing',
              materialization: {
                kind: 'filesystem-copy',
                targetPath: join(fixture.root, 'missing-skill'),
              },
            },
          ],
        };
      writeFileSync(path, JSON.stringify(manifest));
      const invariantError = (
        {
          root: 'Initial workspace root is unavailable',
          slots: 'Initial workspace slots are unavailable',
          'slot-path': 'Initial workspace slot is invalid',
        } as Record<string, string>
      )[part];
      if (invariantError)
        await expect(
          initializeSessionWorkspace(
            path,
            join(fixture.sandboxRoot, 'sessions', 'launch_00000000-0000-725f-a6dd-f089e553a939'),
            {
              launchId: 'launch_00000000-0000-725f-a6dd-f089e553a939',
              threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
              workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
            }
          )
        ).rejects.toThrow(invariantError);
      const result = await fixture.open('launch_00000000-0000-725f-a6dd-f089e553a939');
      expect(result.disposition).toBe('refused');
      expect(result.body).toMatchObject({ startupFailure: { stage: 'workspace_materialization' } });
      expect(fixture.fake.residents).toHaveLength(0);
    }
  );
  it('returns a workspace materialization fetch refusal before native open', async () => {
    const fixture = harnessFixture();
    fixture.writePackage('launch_00000000-0000-77a5-af82-67954d86486f', 'initial');
    const path = join(
      fixture.sandboxRoot,
      'sessions',
      'launch_00000000-0000-77a5-af82-67954d86486f',
      'config',
      'package.json'
    );
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.workspace.inputs = [
      {
        id: 'repo',
        kind: 'repository',
        access: 'read-write',
        target: manifest.extensions.openkit.sessionWorkspace.layout.slots[0].path,
        source: {
          kind: 'git',
          url: 'https://example.invalid/refused.git',
          commit: 'a'.repeat(40),
          catalogEntryDigest: `sha256:${'b'.repeat(64)}`,
          sensitivity: 'internal',
          sourceId: 'repo',
          sourceRef: 'source-ref',
        },
        materialization: { strategy: 'git' },
      },
    ];
    writeFileSync(path, JSON.stringify(manifest));
    const bin = join(fixture.root, 'git-bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!${process.execPath}\nif (process.argv.includes('fetch')) { process.stderr.write('fatal: The requested URL returned error: 401\\n'); process.exit(1); }\nprocess.exit(0);\n`
    );
    chmodSync(join(bin, 'git'), 0o755);
    const previous = process.env.PATH;
    try {
      process.env.PATH = `${bin}:${previous}`;
      const result = await fixture.open('launch_00000000-0000-77a5-af82-67954d86486f');
      expect(result.disposition).toBe('refused');
      expect(result.body).toMatchObject({
        startupFailure: { stage: 'workspace_materialization', reason: 'git_fetch_http_refused' },
      });
      expect(fixture.fake.residents).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    }
  });
  it('refuses a missing initial AEP before opening the native runtime', async () => {
    const fixture = harnessFixture();
    const result = await fixture.open('launch_00000000-0000-7f09-9439-f164cde4d1fe', {
      initialPackage: false,
    });
    expect(result.disposition).toBe('refused');
    expect(result.body).toMatchObject({
      reasonCode: 'dependency_failed',
      startupFailure: { stage: 'workspace_materialization', reason: 'missing_file' },
    });
    expect(fixture.fake.residents).toHaveLength(0);
  });
});

describe('Worker Harness loop', () => {
  afterEach(() => {
    loopFixture.client = null;
    loopFixture.events.length = 0;
    vi.restoreAllMocks();
  });

  it('emits the entry marker only after the Integration listener exists', async () => {
    let pollBody: unknown;
    const controller = new AbortController();
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      expect(Buffer.from(chunk).toString('ascii')).toBe('OPENKIT_WORKER_SHIM_ENTRY_V1\n');
      loopFixture.events.push('marker');
      return true;
    }) as typeof process.stdout.write);
    loopFixture.client = {
      close: async () => {
        loopFixture.events.push('close');
      },
      harnessControlFetch: async (path: string, init: { body: string }) => {
        expect(path).toBe('/worker-control/harness/poll');
        pollBody = JSON.parse(init.body);
        loopFixture.events.push('poll');
        controller.abort(new Error('fixture-complete'));
        return { ok: true, status: 204, text: async () => '' };
      },
      ready: Promise.resolve(),
    } as unknown as SandboxIntegrationClient;

    await expect(
      runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT, signal: controller.signal })
    ).rejects.toThrow('fixture-complete');
    expect(loopFixture.events).toEqual(['listener', 'marker', 'poll', 'close']);
    expect(pollBody).toEqual({
      schemaVersion: 2,
      report: TEST_WORKER_LIVE_REPORT,
      harnesses: [],
    });
  });

  it('keeps empty private Harness polls between 250 and 1000 milliseconds', async () => {
    const controller = new AbortController();
    const performanceNow = vi.spyOn(performance, 'now');
    let pollCount = 0;
    const harnessControlFetch = vi.fn(async () => {
      pollCount += 1;
      if (pollCount === 4) controller.abort(new Error('cadence-complete'));
      return { ok: true, status: 204, text: async () => '' };
    });
    loopFixture.client = {
      close: async () => undefined,
      harnessControlFetch,
      ready: Promise.resolve(),
    } as unknown as SandboxIntegrationClient;
    const run = runWorkerHarness({
      report: TEST_WORKER_LIVE_REPORT,
      signal: controller.signal,
    });
    try {
      await expect(run).rejects.toThrow('cadence-complete');
      // Observe the poll-start sample before synchronous request preparation.
      const pollStarts = harnessControlFetch.mock.invocationCallOrder.map((invocationOrder) => {
        const sampleIndex = performanceNow.mock.invocationCallOrder.findLastIndex(
          (sampleOrder) => sampleOrder < invocationOrder
        );
        const sample = performanceNow.mock.results[sampleIndex];
        expect(sample?.type).toBe('return');
        return Number(sample?.value);
      });
      const intervals = pollStarts.slice(1).map((time, index) => time - pollStarts[index]!);

      expect(Math.min(...intervals)).toBeGreaterThanOrEqual(250);
      expect(Math.max(...intervals)).toBeLessThanOrEqual(1_000);
    } finally {
      controller.abort();
      await run.catch(() => undefined);
    }
  });

  it('routes one Integration poll loop to independent Harness instances by instance id', async () => {
    const controller = new AbortController();
    const results: Array<Record<string, unknown>> = [];
    const commands = [
      { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-one', note: 'ignored' },
      { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-two' },
      {
        ...command('session.inspect', 1, {
          launchId: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          harnessHandleId: 'b',
        }),
        harnessInstanceId: 'harness-one',
      },
    ];
    loopFixture.client = {
      close: async () => undefined,
      harnessControlFetch: async (path: string, init: { body: string }) => {
        if (path.endsWith('/result')) {
          results.push(JSON.parse(init.body) as Record<string, unknown>);
          return { ok: true, status: 204, text: async () => '' };
        }
        const poll = JSON.parse(init.body) as {
          harnesses: Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>;
        };
        const readyIndex = commands.findIndex((candidate) => {
          const advertised = poll.harnesses.find(
            (entry) => entry.harnessInstanceId === candidate.harnessInstanceId
          );
          if (advertised?.busy) return false;
          return advertised === undefined
            ? candidate.sequence === 0
            : advertised.nextSequence === candidate.sequence;
        });
        if (readyIndex >= 0) {
          const [next] = commands.splice(readyIndex, 1);
          return { ok: true, status: 200, text: async () => JSON.stringify(next) };
        }
        if (commands.length === 0 && poll.harnesses.every((entry) => !entry.busy)) {
          controller.abort(new Error('fixture-complete'));
        }
        return { ok: true, status: 204, text: async () => '' };
      },
      ready: Promise.resolve(),
    } as unknown as SandboxIntegrationClient;

    await expect(
      runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT, signal: controller.signal })
    ).rejects.toThrow('fixture-complete');
    expect(results).toEqual(
      expect.arrayContaining([
        {
          body: { activeTurns: 0, openSessions: 0, state: 'draining' },
          disposition: 'succeeded',
          harnessInstanceId: 'harness-one',
          operationId: '0'.repeat(64),
          schemaVersion: 2,
          sequence: 0,
        },
        {
          body: { activeTurns: 0, openSessions: 0, state: 'draining' },
          disposition: 'succeeded',
          harnessInstanceId: 'harness-two',
          operationId: '0'.repeat(64),
          schemaVersion: 2,
          sequence: 0,
        },
        {
          body: { reasonCode: 'missing' },
          disposition: 'refused',
          harnessInstanceId: 'harness-one',
          operationId: `${'0'.repeat(63)}1`,
          schemaVersion: 2,
          sequence: 1,
        },
      ])
    );
    expect(results).toHaveLength(3);
  });

  it('holds a conflicting result without replay or advance and keeps independent Harness work moving', async () => {
    const held = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-held' };
    const heldSuccessor = { ...command('harness.drain', 1, {}), harnessInstanceId: 'harness-held' };
    const allowed = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-allowed' };
    const polls: Array<Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>> =
      [];
    const results: HarnessResultEnvelope[] = [];
    const close = vi.fn(async () => undefined);
    const handle = vi.spyOn(WorkerHarness.prototype, 'handle');
    let heldSettled = false;
    let allowedSettled = false;
    const commands = [held, held, heldSuccessor, allowed];
    loopFixture.client = {
      close,
      ready: Promise.resolve(),
      harnessControlFetch: async (path: string, init: { body: string }) => {
        expect(close).not.toHaveBeenCalled();
        if (path.endsWith('/result')) {
          const result = JSON.parse(init.body) as HarnessResultEnvelope;
          results.push(result);
          if (result.harnessInstanceId === held.harnessInstanceId) {
            heldSettled = true;
            return { status: 409, text: async () => '' };
          }
          allowedSettled = true;
          return { status: 204, text: async () => '' };
        }
        const harnesses = JSON.parse(init.body).harnesses as Array<{
          harnessInstanceId: string;
          nextSequence: number;
          busy?: boolean;
        }>;
        polls.push(harnesses);
        // Wait for the held 409 refusal before sending the refused replay/successor probes.
        const next = commands[0];
        if (next === held && results.length === 0 && polls.length === 1) {
          return { status: 200, text: async () => JSON.stringify(commands.shift()) };
        }
        if (!heldSettled) {
          return { status: 204, text: async () => '' };
        }
        if (commands.length > 0) {
          return { status: 200, text: async () => JSON.stringify(commands.shift()) };
        }
        if (!allowedSettled || harnesses.some((entry) => entry.busy)) {
          return { status: 204, text: async () => '' };
        }
        // A genuine route refusal still closes the Integration after the allowed result.
        return { status: 409, text: async () => '' };
      },
    } as unknown as SandboxIntegrationClient;

    await expect(runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT })).rejects.toThrow(
      'Harness poll failed with HTTP 409.'
    );
    expect(handle.mock.calls).toEqual([[held], [allowed]]);
    expect(
      results.map(({ harnessInstanceId, operationId, sequence }) => ({
        harnessInstanceId,
        operationId,
        sequence,
      }))
    ).toEqual([
      { harnessInstanceId: held.harnessInstanceId, operationId: held.operationId, sequence: 0 },
      {
        harnessInstanceId: allowed.harnessInstanceId,
        operationId: allowed.operationId,
        sequence: 0,
      },
    ]);
    expect(polls.at(-1)).toEqual([
      { harnessInstanceId: allowed.harnessInstanceId, nextSequence: 1 },
    ]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['throw', 'invalid-result', 'http-400', 'http-413'] as const)(
    'isolates a single-Harness %s fault without ending siblings and lets Harness B finish two more commands',
    async (faultMode) => {
      const controller = new AbortController();
      const faultA = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-a' };
      const replayA = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-a' };
      const b0 = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-b' };
      const b1 = {
        ...command('session.inspect', 1, {
          launchId: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          harnessHandleId: 'hnd-b1',
        }),
        harnessInstanceId: 'harness-b',
      };
      const originalHandle = WorkerHarness.prototype.handle;
      const handleSpy = vi
        .spyOn(WorkerHarness.prototype, 'handle')
        .mockImplementation(async function (this: WorkerHarness, cmd) {
          if (cmd.harnessInstanceId === 'harness-a') {
            if (faultMode === 'throw') throw new Error('adapter A crashed unexpectedly');
            if (faultMode === 'invalid-result') {
              return {
                schemaVersion: 2,
                harnessInstanceId: cmd.harnessInstanceId,
                operationId: cmd.operationId,
                sequence: cmd.sequence,
                disposition: 'succeeded',
                body: { state: 'invalid-drain-state' },
              } as unknown as HarnessResultEnvelope;
            }
          }
          return originalHandle.call(this, cmd);
        });
      const results: HarnessResultEnvelope[] = [];
      const polls: Array<
        Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>
      > = [];
      let aHandled = false;
      let b0Settled = false;
      let b1Settled = false;
      const queue = [faultA, replayA, b0, b1];
      loopFixture.client = {
        close: async () => undefined,
        ready: Promise.resolve(),
        harnessControlFetch: async (path: string, init: { body: string }) => {
          if (path.endsWith('/result')) {
            const posted = JSON.parse(init.body) as HarnessResultEnvelope;
            results.push(posted);
            if (posted.harnessInstanceId === 'harness-a') {
              if (faultMode === 'http-413' && posted.disposition !== 'unknown') {
                return { ok: false, status: 413, text: async () => '' };
              }
              aHandled = true;
              if (faultMode === 'http-400') {
                return { ok: false, status: 400, text: async () => '' };
              }
              return { ok: true, status: 204, text: async () => '' };
            }
            if (posted.harnessInstanceId === 'harness-b' && posted.sequence === 0) b0Settled = true;
            if (posted.harnessInstanceId === 'harness-b' && posted.sequence === 1) b1Settled = true;
            return { ok: true, status: 204, text: async () => '' };
          }
          const harnesses = JSON.parse(init.body).harnesses as Array<{
            harnessInstanceId: string;
            nextSequence: number;
            busy?: boolean;
          }>;
          polls.push(harnesses);
          if (queue[0] === faultA) {
            return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
          }
          if (!aHandled) {
            return { ok: true, status: 204, text: async () => '' };
          }
          if (queue[0] === replayA) {
            return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
          }
          if (queue[0] === b0) {
            return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
          }
          if (!b0Settled) {
            return { ok: true, status: 204, text: async () => '' };
          }
          if (queue[0] === b1) {
            return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
          }
          if (b1Settled && harnesses.every((entry) => !entry.busy)) {
            controller.abort(new Error('fixture-complete'));
          }
          return { ok: true, status: 204, text: async () => '' };
        },
      } as unknown as SandboxIntegrationClient;

      let handledCalls: Array<[string, number]> = [];
      try {
        await expect(
          runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT, signal: controller.signal })
        ).rejects.toThrow('fixture-complete');
        handledCalls = handleSpy.mock.calls.map(([cmd]) => [cmd.harnessInstanceId, cmd.sequence]);
      } finally {
        handleSpy.mockRestore();
      }
      // Harness A ran once and was then held (never re-run on replayA).
      expect(handledCalls).toEqual([
        ['harness-a', 0],
        ['harness-b', 0],
        ['harness-b', 1],
      ]);
      // On local fault (throw/invalid-result), Core received an explicit unknown answer for A;
      // on http-400, A's posted result was refused and held; on http-413, A followed up with a
      // small explicit unknown fallback so Core always learns which Harness failed.
      let bStartIndex = 1;
      if (faultMode === 'http-400') {
        expect(results[0]).toMatchObject({
          harnessInstanceId: 'harness-a',
          sequence: 0,
          disposition: 'succeeded',
        });
      } else if (faultMode === 'http-413') {
        bStartIndex = 2;
        expect(results[0]).toMatchObject({
          harnessInstanceId: 'harness-a',
          sequence: 0,
          disposition: 'succeeded',
        });
        expect(results[1]).toMatchObject({
          harnessInstanceId: 'harness-a',
          operationId: faultA.operationId,
          sequence: 0,
          disposition: 'unknown',
          body: { reasonCode: 'outcome_unknown' },
        });
      } else {
        expect(results[0]).toMatchObject({
          harnessInstanceId: 'harness-a',
          operationId: faultA.operationId,
          sequence: 0,
          disposition: 'unknown',
          body: { reasonCode: 'outcome_unknown' },
        });
      }
      expect(results.slice(bStartIndex)).toEqual([
        {
          body: { activeTurns: 0, openSessions: 0, state: 'draining' },
          disposition: 'succeeded',
          harnessInstanceId: 'harness-b',
          operationId: b0.operationId,
          schemaVersion: 2,
          sequence: 0,
        },
        {
          body: { reasonCode: 'missing' },
          disposition: 'refused',
          harnessInstanceId: 'harness-b',
          operationId: b1.operationId,
          schemaVersion: 2,
          sequence: 1,
        },
      ]);
      expect(polls.at(-1)).toEqual([{ harnessInstanceId: 'harness-b', nextSequence: 2 }]);
    }
  );

  it('holds only the affected Harness when its result retries spend the 503 outage budget, never re-runs the command, and lets a sibling continue', async () => {
    const controller = new AbortController();
    const cmdA = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-a' };
    const replayA = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-a' };
    const b0 = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-b' };
    const b1 = {
      ...command('session.inspect', 1, {
        launchId: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        harnessHandleId: 'hnd-b1',
      }),
      harnessInstanceId: 'harness-b',
    };
    const realNow = performance.now.bind(performance);
    let timeOffset = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + timeOffset);
    const handleSpy = vi.spyOn(WorkerHarness.prototype, 'handle');
    const results: HarnessResultEnvelope[] = [];
    const polls: Array<Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>> =
      [];
    let aResultAttempts = 0;
    let aHeldObserved = false;
    let b0Settled = false;
    let b1Settled = false;
    const queue = [cmdA, replayA, b0, b1];
    loopFixture.client = {
      close: async () => undefined,
      ready: Promise.resolve(),
      harnessControlFetch: async (path: string, init: { body: string }) => {
        if (path.endsWith('/result')) {
          const posted = JSON.parse(init.body) as HarnessResultEnvelope;
          results.push(posted);
          if (posted.harnessInstanceId === 'harness-a') {
            aResultAttempts += 1;
            // Advance monotonic time across two 503 attempts so A's 300 s outage budget expires.
            timeOffset += 150_000;
            return { ok: false, status: 503, text: async () => '' };
          }
          if (posted.harnessInstanceId === 'harness-b' && posted.sequence === 0) b0Settled = true;
          if (posted.harnessInstanceId === 'harness-b' && posted.sequence === 1) b1Settled = true;
          return { ok: true, status: 204, text: async () => '' };
        }
        const harnesses = JSON.parse(init.body).harnesses as Array<{
          harnessInstanceId: string;
          nextSequence: number;
          busy?: boolean;
        }>;
        polls.push(harnesses);
        if (queue[0] === cmdA) {
          return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
        }
        if (aResultAttempts < 2) {
          return { ok: true, status: 204, text: async () => '' };
        }
        if (!aHeldObserved) {
          if (harnesses.some((entry) => entry.harnessInstanceId === 'harness-a')) {
            return { ok: true, status: 204, text: async () => '' };
          }
          aHeldObserved = true;
        }
        if (queue[0] === replayA) {
          return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
        }
        if (queue[0] === b0) {
          return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
        }
        if (!b0Settled) {
          return { ok: true, status: 204, text: async () => '' };
        }
        if (queue[0] === b1) {
          return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
        }
        if (b1Settled && harnesses.every((entry) => !entry.busy)) {
          controller.abort(new Error('fixture-complete'));
        }
        return { ok: true, status: 204, text: async () => '' };
      },
    } as unknown as SandboxIntegrationClient;

    let handledCalls: Array<[string, number]> = [];
    try {
      await expect(
        runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT, signal: controller.signal })
      ).rejects.toThrow('fixture-complete');
      handledCalls = handleSpy.mock.calls.map(([cmd]) => [cmd.harnessInstanceId, cmd.sequence]);
    } finally {
      handleSpy.mockRestore();
      nowSpy.mockRestore();
    }
    expect(aResultAttempts).toBeGreaterThanOrEqual(2);
    expect(handledCalls).toEqual([
      ['harness-a', 0],
      ['harness-b', 0],
      ['harness-b', 1],
    ]);
    expect(results.filter((entry) => entry.harnessInstanceId === 'harness-b')).toEqual([
      {
        body: { activeTurns: 0, openSessions: 0, state: 'draining' },
        disposition: 'succeeded',
        harnessInstanceId: 'harness-b',
        operationId: b0.operationId,
        schemaVersion: 2,
        sequence: 0,
      },
      {
        body: { reasonCode: 'missing' },
        disposition: 'refused',
        harnessInstanceId: 'harness-b',
        operationId: b1.operationId,
        schemaVersion: 2,
        sequence: 1,
      },
    ]);
    expect(polls.at(-1)).toEqual([{ harnessInstanceId: 'harness-b', nextSequence: 2 }]);
  });

  it('holds only the affected Harness when a retry after 503 times out awaiting headers, while repeated 502 on result still ends the shared loop', async () => {
    const controller = new AbortController();
    const cmdA = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-a' };
    const b0 = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-b' };
    const realNow = performance.now.bind(performance);
    let timeOffset = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + timeOffset);
    let aAttempts = 0;
    let bSettled = false;
    const queue = [cmdA, b0];
    loopFixture.client = {
      close: async () => undefined,
      ready: Promise.resolve(),
      harnessControlFetch: async (path: string, init: { body: string; signal?: AbortSignal }) => {
        if (path.endsWith('/result')) {
          const posted = JSON.parse(init.body) as HarnessResultEnvelope;
          if (posted.harnessInstanceId === 'harness-a') {
            aAttempts += 1;
            if (aAttempts === 1) {
              // First attempt gets 503 and leaves 30 ms on the 300 s budget so the retry timer fires.
              timeOffset += 299_720;
              return { ok: false, status: 503, text: async () => '' };
            }
            // Final retry stalls awaiting headers until the enclosing outage timer aborts it.
            await new Promise<void>((_, reject) => {
              const onAbort = () => reject(init.signal?.reason ?? new Error('aborted'));
              if (init.signal?.aborted) onAbort();
              else init.signal?.addEventListener('abort', onAbort, { once: true });
            });
          }
          bSettled = true;
          return { ok: true, status: 204, text: async () => '' };
        }
        const harnesses = JSON.parse(init.body).harnesses as Array<{
          harnessInstanceId: string;
          nextSequence: number;
          busy?: boolean;
        }>;
        if (queue[0] === cmdA) {
          return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
        }
        if (aAttempts < 2 || harnesses.some((entry) => entry.harnessInstanceId === 'harness-a')) {
          return { ok: true, status: 204, text: async () => '' };
        }
        if (queue[0] === b0) {
          return { ok: true, status: 200, text: async () => JSON.stringify(queue.shift()) };
        }
        if (bSettled && harnesses.every((entry) => !entry.busy)) {
          controller.abort(new Error('fixture-complete'));
        }
        return { ok: true, status: 204, text: async () => '' };
      },
    } as unknown as SandboxIntegrationClient;
    try {
      await expect(
        runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT, signal: controller.signal })
      ).rejects.toThrow('fixture-complete');
    } finally {
      nowSpy.mockRestore();
    }
    expect(aAttempts).toBeGreaterThanOrEqual(2);
    expect(bSettled).toBe(true);

    // Control: repeated 502 on /result is a shared channel failure and still ends the whole loop.
    let offset502 = 0;
    const nowSpy502 = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + offset502);
    let dispatched502 = false;
    loopFixture.client = {
      close: async () => undefined,
      ready: Promise.resolve(),
      harnessControlFetch: async (path: string) => {
        if (path.endsWith('/result')) {
          offset502 += 150_000;
          return { ok: false, status: 502, text: async () => '' };
        }
        if (!dispatched502) {
          dispatched502 = true;
          return { ok: true, status: 200, text: async () => JSON.stringify(cmdA) };
        }
        return { ok: true, status: 204, text: async () => '' };
      },
    } as unknown as SandboxIntegrationClient;
    try {
      await expect(runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT })).rejects.toThrow(
        /retryable HTTP 502/u
      );
    } finally {
      nowSpy502.mockRestore();
    }
  });

  it('still ends the shared loop on a whole-Sandbox 401 refusal of a Harness result', async () => {
    const cmdA = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-a' };
    let dispatched = false;
    loopFixture.client = {
      close: async () => undefined,
      ready: Promise.resolve(),
      harnessControlFetch: async (path: string) => {
        if (path.endsWith('/result')) {
          return { ok: false, status: 401, text: async () => '' };
        }
        if (!dispatched) {
          dispatched = true;
          return { ok: true, status: 200, text: async () => JSON.stringify(cmdA) };
        }
        return { ok: true, status: 204, text: async () => '' };
      },
    } as unknown as SandboxIntegrationClient;
    await expect(runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT })).rejects.toThrow(/401/u);
  });

  it('retires closed and acknowledged Harnesses from the poll roster so sequential replacements never hit the 64 KiB poll ceiling, refuses replay of retired instances and launches, and keeps a sibling running', async () => {
    const controller = new AbortController();
    const keepId = 'hinst_00000000-0000-7000-8000-000000000001';
    const keepCmd0 = { ...command('harness.drain', 0, {}), harnessInstanceId: keepId };
    const keepCmd1 = {
      ...command('session.inspect', 1, {
        launchId: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        harnessHandleId: 'hnd-keep',
      }),
      harnessInstanceId: keepId,
    };
    const totalReplacements = 820;
    const replacementIdOf = (index: number) =>
      `hinst_${String(index).padStart(8, '0')}-0000-7000-8000-000000000002`;
    const launchIdOf = (index: number) =>
      `launch_${String(index).padStart(8, '0')}-0000-7000-8000-000000000002`;
    const firstRetiredId = replacementIdOf(0);
    const firstRetiredLaunchId = launchIdOf(0);
    const replayRetiredCmd = {
      ...command('session.inspect', 0, {
        launchId: firstRetiredLaunchId,
        harnessHandleId: 'hnd-0',
      }),
      harnessInstanceId: firstRetiredId,
    };
    const sessionOpenBody = (launchId: string, harnessHandleId: string, threadId: string) => ({
      adapterId: 'codex',
      bindingCompatibilityKey: 'a'.repeat(64),
      capabilityLoopbackCredential: 'A'.repeat(43),
      effectiveSetupGeneration: 1,
      harnessHandleId,
      inferenceLoopbackCredential: 'B'.repeat(43),
      launchId,
      openAllowanceMs: 5_000,
      resume: null,
      threadId,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const reuseRetiredLaunchId = 'hinst_ffffffff-0000-7000-8000-000000000099';
    const reuseRetiredLaunchCmd = {
      ...command(
        'session.open',
        0,
        sessionOpenBody(
          firstRetiredLaunchId,
          'hnd-reuse-retired',
          'th_00000000-0000-7000-8000-000000000099'
        )
      ),
      harnessInstanceId: reuseRetiredLaunchId,
    };

    const originalHandle = WorkerHarness.prototype.handle;
    const handledPairs: Array<[string, string, number]> = [];
    const handleSpy = vi
      .spyOn(WorkerHarness.prototype, 'handle')
      .mockImplementation(async function (this: WorkerHarness, cmd) {
        handledPairs.push([cmd.harnessInstanceId, cmd.operation, cmd.sequence]);
        if (cmd.harnessInstanceId === keepId || cmd.harnessInstanceId === reuseRetiredLaunchId) {
          return originalHandle.call(this, cmd);
        }
        if (cmd.operation === 'session.open') {
          return {
            body: {
              maxActiveTurns: 2,
              nativeHandleDigest: null,
              nativeHandleState: 'pending',
              state: 'open',
            },
            disposition: 'succeeded',
            harnessInstanceId: cmd.harnessInstanceId,
            operationId: cmd.operationId,
            schemaVersion: 2,
            sequence: cmd.sequence,
          };
        }
        return {
          body: { childState: 'absent', privateState: 'absent', state: 'closed' },
          disposition: 'succeeded',
          harnessInstanceId: cmd.harnessInstanceId,
          operationId: cmd.operationId,
          schemaVersion: 2,
          sequence: cmd.sequence,
        };
      });

    let stage: 'keep0' | 'open' | 'close' | 'replay-retired' | 'reuse-launch' | 'keep1' | 'done' =
      'keep0';
    let currentIndex = 0;
    let lastClosingId: string | null = null;
    let keep0Settled = false;
    let openSettled = false;
    let closeSettled = false;
    let reuseResult: HarnessResultEnvelope | null = null;
    let keep1Settled = false;
    let maxPollBytes = 0;
    let maxRosterLen = 0;

    loopFixture.client = {
      close: async () => undefined,
      ready: Promise.resolve(),
      harnessControlFetch: async (path: string, init: { body: string }) => {
        if (path.endsWith('/result')) {
          const posted = JSON.parse(init.body) as HarnessResultEnvelope;
          if (posted.harnessInstanceId === keepId && posted.sequence === 0) keep0Settled = true;
          if (posted.harnessInstanceId === keepId && posted.sequence === 1) keep1Settled = true;
          if (posted.harnessInstanceId === replacementIdOf(currentIndex) && posted.sequence === 0) {
            openSettled = true;
          }
          if (
            lastClosingId !== null &&
            posted.harnessInstanceId === lastClosingId &&
            posted.sequence === 1
          ) {
            closeSettled = true;
          }
          if (posted.harnessInstanceId === reuseRetiredLaunchId) {
            reuseResult = posted;
          }
          return { ok: true, status: 204, text: async () => '' };
        }
        const pollBytes = Buffer.byteLength(init.body);
        maxPollBytes = Math.max(maxPollBytes, pollBytes);
        // Enforce Core's real 65,536-byte WORKER_CONTROL_REQUEST_MAX_BYTES ceiling.
        if (pollBytes > 65_536) {
          return { ok: false, status: 413, text: async () => '' };
        }
        const harnesses = JSON.parse(init.body).harnesses as Array<{
          harnessInstanceId: string;
          nextSequence: number;
          busy?: boolean;
        }>;
        maxRosterLen = Math.max(maxRosterLen, harnesses.length);

        if (stage === 'keep0') {
          stage = 'open';
          return { ok: true, status: 200, text: async () => JSON.stringify(keepCmd0) };
        }
        if (!keep0Settled) return { ok: true, status: 204, text: async () => '' };

        if (stage === 'open') {
          if (lastClosingId !== null && !closeSettled) {
            return { ok: true, status: 204, text: async () => '' };
          }
          openSettled = false;
          closeSettled = false;
          stage = 'close';
          const openCmd = {
            ...command(
              'session.open',
              0,
              sessionOpenBody(
                launchIdOf(currentIndex),
                `hnd-${currentIndex}`,
                'th_00000000-0000-7000-8000-000000000002'
              )
            ),
            harnessInstanceId: replacementIdOf(currentIndex),
          };
          return { ok: true, status: 200, text: async () => JSON.stringify(openCmd) };
        }
        if (stage === 'close') {
          if (!openSettled) return { ok: true, status: 204, text: async () => '' };
          const closingId = replacementIdOf(currentIndex);
          lastClosingId = closingId;
          const closeCmd = {
            ...command('session.close', 1, {
              harnessHandleId: `hnd-${currentIndex}`,
              launchId: launchIdOf(currentIndex),
            }),
            harnessInstanceId: closingId,
          };
          stage = 'open';
          const closingIndex = currentIndex;
          currentIndex += 1;
          if (closingIndex === totalReplacements - 1) {
            stage = 'replay-retired';
          }
          return { ok: true, status: 200, text: async () => JSON.stringify(closeCmd) };
        }
        if (stage === 'replay-retired') {
          if (!closeSettled) return { ok: true, status: 204, text: async () => '' };
          stage = 'reuse-launch';
          return { ok: true, status: 200, text: async () => JSON.stringify(replayRetiredCmd) };
        }
        if (stage === 'reuse-launch') {
          stage = 'keep1';
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify(reuseRetiredLaunchCmd),
          };
        }
        if (stage === 'keep1') {
          if (!reuseResult) return { ok: true, status: 204, text: async () => '' };
          stage = 'done';
          return { ok: true, status: 200, text: async () => JSON.stringify(keepCmd1) };
        }
        if (keep1Settled && harnesses.every((entry) => !entry.busy)) {
          controller.abort(new Error('fixture-complete'));
        }
        return { ok: true, status: 204, text: async () => '' };
      },
    } as unknown as SandboxIntegrationClient;

    try {
      await expect(
        runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT, signal: controller.signal })
      ).rejects.toThrow('fixture-complete');
    } finally {
      handleSpy.mockRestore();
    }

    expect(maxPollBytes).toBeLessThan(2_048);
    expect(maxRosterLen).toBeLessThanOrEqual(3);
    expect(handledPairs.filter(([id]) => id === firstRetiredId)).toEqual([
      [firstRetiredId, 'session.open', 0],
      [firstRetiredId, 'session.close', 1],
    ]);
    expect(reuseResult).toMatchObject({
      disposition: 'refused',
      body: { reasonCode: 'conflict' },
      harnessInstanceId: reuseRetiredLaunchId,
      sequence: 0,
    });
    expect(handledPairs.filter(([id]) => id === keepId)).toEqual([
      [keepId, 'harness.drain', 0],
      [keepId, 'session.inspect', 1],
    ]);
  }, 30_000);

  it('coalesces simultaneous command completions into at most one early poll and enforces the full 250 ms minimum on subsequent empty polls', async () => {
    const controller = new AbortController();
    const cmdA = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-a' };
    const cmdB = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-b' };
    let releaseBoth!: () => void;
    const bothGate = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const originalHandle = WorkerHarness.prototype.handle;
    const handleSpy = vi
      .spyOn(WorkerHarness.prototype, 'handle')
      .mockImplementation(async function (this: WorkerHarness, cmd) {
        await bothGate;
        return originalHandle.call(this, cmd);
      });
    const pollTimes: number[] = [];
    let settledCount = 0;
    let pollIndex = 0;
    loopFixture.client = {
      close: async () => undefined,
      ready: Promise.resolve(),
      harnessControlFetch: async (path: string) => {
        if (path.endsWith('/result')) {
          settledCount += 1;
          return { ok: true, status: 204, text: async () => '' };
        }
        pollIndex += 1;
        pollTimes.push(performance.now());
        if (pollIndex === 1) {
          return { ok: true, status: 200, text: async () => JSON.stringify(cmdA) };
        }
        if (pollIndex === 2) {
          return { ok: true, status: 200, text: async () => JSON.stringify(cmdB) };
        }
        if (pollIndex === 3) {
          // Empty poll enters waitPollGap(); 15 ms later both commands finish simultaneously.
          setTimeout(() => releaseBoth(), 15);
          return { ok: true, status: 204, text: async () => '' };
        }
        if (pollIndex === 6) {
          controller.abort(new Error('cadence-overlap-complete'));
        }
        return { ok: true, status: 204, text: async () => '' };
      },
    } as unknown as SandboxIntegrationClient;

    try {
      await expect(
        runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT, signal: controller.signal })
      ).rejects.toThrow('cadence-overlap-complete');
    } finally {
      releaseBoth();
      handleSpy.mockRestore();
    }

    expect(settledCount).toBe(2);
    expect(pollTimes).toHaveLength(6);
    // Poll 3 -> Poll 4 woke early on the coalesced completion of A and B (< 200 ms).
    expect(pollTimes[3]! - pollTimes[2]!).toBeLessThan(200);
    // Subsequent empty polls (4 -> 5 and 5 -> 6) with no new completion MUST wait the full >= 250 ms minimum.
    expect(pollTimes[4]! - pollTimes[3]!).toBeGreaterThanOrEqual(245);
    expect(pollTimes[5]! - pollTimes[4]!).toBeGreaterThanOrEqual(245);
  });

  it.each(['collected', 'text'] as const)(
    'refuses an abandoned %s command without parsing or handling it',
    async (phase) => {
      const clock = controlSchedulingTime();
      const controller = new AbortController();
      const handle = vi.spyOn(WorkerHarness.prototype, 'handle');
      let requestSignal: AbortSignal;
      /** Resolves on the actual exchange abort, even when the transport supplies a complete body. */
      const abandoned = () =>
        new Promise<void>((resolve) =>
          requestSignal.addEventListener('abort', () => resolve(), { once: true })
        );
      const text = vi.fn(async () => {
        if (phase === 'text') await abandoned();
        return JSON.stringify({
          ...command('harness.drain', 0, {}),
          harnessInstanceId: 'harness-one',
        });
      });
      const requests: Array<{
        path: string;
        body: string;
        method: string;
        headers: Record<string, string>;
      }> = [];
      loopFixture.client = {
        ready: Promise.resolve(),
        close: async () => undefined,
        harnessControlFetch: async (path, init) => {
          requests.push({ path, body: init.body, method: init.method, headers: init.headers });
          if (requests.length !== 1) return { ok: false, status: 404, text: async () => '' };
          requestSignal = init.signal!;
          if (phase === 'collected') await abandoned();
          return { ok: true, status: 200, text };
        },
      } as SandboxIntegrationClient;
      const run = runWorkerHarness({
        report: TEST_WORKER_LIVE_REPORT,
        signal: controller.signal,
      }).catch((error: unknown) => error);
      try {
        // Both response phases share the original allowance; expiry still abandons collected bytes.
        await clock.advance(300_000);
        await clock.advance(250);
        expect(await run).toBeInstanceOf(Error);
      } finally {
        controller.abort(new Error('fixture-complete'));
        await run;
        clock.restore();
      }
      expect(handle).not.toHaveBeenCalled();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toEqual({
        path: '/worker-control/harness/poll',
        body: JSON.stringify({
          schemaVersion: 2,
          report: TEST_WORKER_LIVE_REPORT,
          harnesses: [],
        }),
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      if (phase === 'collected') expect(text).not.toHaveBeenCalled();
    }
  );

  it('retries a retryable poll and resends the identical result after a retryable refusal', async () => {
    const controller = new AbortController();
    const polls: number[] = [];
    const results: string[] = [];
    let served = false;
    loopFixture.client = {
      close: async () => undefined,
      harnessControlFetch: async (path: string, init: { body: string }) => {
        if (path.endsWith('/result')) {
          results.push(init.body);
          if (results.length === 1) return { ok: false, status: 503, text: async () => '' };
          controller.abort(new Error('fixture-complete'));
          return { ok: true, status: 204, text: async () => '' };
        }
        polls.push(polls.length);
        if (polls.length === 1) return { ok: false, status: 500, text: async () => '' };
        if (polls.length === 2) return { ok: false, status: 429, text: async () => '' };
        if (served) return { ok: true, status: 204, text: async () => '' };
        served = true;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ...command('harness.drain', 0, {}),
              harnessInstanceId: 'harness-one',
            }),
        };
      },
      ready: Promise.resolve(),
    } as unknown as SandboxIntegrationClient;

    // Aborting during the second result response abandons that acknowledgment as well.
    await expect(
      runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT, signal: controller.signal })
    ).rejects.toThrow('fixture-complete');
    expect(polls.length).toBeGreaterThanOrEqual(3);
    expect(results).toHaveLength(2);
    expect(results[1]).toBe(results[0]);
    expect(JSON.parse(results[0] as string)).toMatchObject({
      body: { state: 'draining' },
      sequence: 0,
    });
  });

  it.each(['poll', 'result'] as const)(
    'collects a slow %s body beyond one second within the original allowance',
    async (phase) => {
      const clock = controlSchedulingTime();
      const controller = new AbortController();
      const bodyEntered = observation();
      const releaseBody = observation();
      const handle = vi.spyOn(WorkerHarness.prototype, 'handle');
      const selected = {
        ...command(
          'turn.start',
          0,
          harnessFixture().startBody(fixtureId('launch', 'slow-body'), fixtureId('tu', 'slow-body'))
        ),
        harnessInstanceId: 'harness-one',
        // A descriptive envelope extension increases DATA size without changing the command.
        note: 'x'.repeat(128 * 1024),
      };
      const wire = JSON.stringify(selected);
      let pollCount = 0;
      let resultCount = 0;
      let bodySignal: AbortSignal | undefined;
      loopFixture.client = {
        ready: Promise.resolve(),
        close: async () => undefined,
        harnessControlFetch: async (path, init) => {
          const isPoll = path.endsWith('/poll');
          if (isPoll) {
            const parsed = JSON.parse(init.body) as {
              harnesses: Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>;
            };
            pollCount += 1;
            if (pollCount > 1) {
              if (parsed.harnesses.some((entry) => entry.busy)) {
                return { ok: true, status: 204, text: async () => '' };
              }
              return { ok: false, status: 404, text: async () => '' };
            }
          }
          if (!isPoll) resultCount += 1;
          const slow = phase === (isPoll ? 'poll' : 'result');
          return {
            ok: true,
            status: isPoll ? 200 : 204,
            text: async () => {
              if (slow) {
                bodySignal = init.signal;
                bodyEntered.resolve();
                await releaseBody.promise;
              }
              return isPoll ? wire : '';
            },
          };
        },
      } as SandboxIntegrationClient;
      const run = runWorkerHarness({
        report: TEST_WORKER_LIVE_REPORT,
        signal: controller.signal,
      }).catch((error: unknown) => error);
      try {
        await bodyEntered.promise;
        await clock.advance(1_250);
        expect(
          bodySignal?.aborted,
          'body collection must retain the original request allowance'
        ).toBe(false);
        releaseBody.resolve();
        expect(await run).toBeInstanceOf(Error);
        expect(handle).toHaveBeenCalledTimes(1);
        expect(resultCount).toBe(1);
        expect(pollCount).toBeGreaterThanOrEqual(2);
      } finally {
        controller.abort(new Error('fixture-complete'));
        releaseBody.resolve();
        await run;
        clock.restore();
      }
    }
  );

  it('reports busy while executing or retrying result, advances nextSequence only after 204, and serves sibling Harnesses concurrently', async () => {
    const clock = controlSchedulingTime();
    const controller = new AbortController();
    const executionEntered = observation();
    const releaseExecution = observation();
    const resultEntered = observation();
    const resultRetried = observation();
    const releaseResult = observation();
    const finalPoll = observation();
    const originalHandle = WorkerHarness.prototype.handle;
    const handle = vi.spyOn(WorkerHarness.prototype, 'handle').mockImplementation(async function (
      this: WorkerHarness,
      selected
    ) {
      const settled = await originalHandle.call(this, selected);
      if (selected.harnessInstanceId === 'harness-one') {
        executionEntered.resolve();
        await releaseExecution.promise;
      }
      return settled;
    });
    const polls: Array<{
      schemaVersion: number;
      report: unknown;
      harnesses: Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>;
    }> = [];
    const results: Array<{ harnessInstanceId: string; raw: string }> = [];
    let siblingDispatched = false;
    let siblingSettled = false;
    loopFixture.client = {
      ready: Promise.resolve(),
      close: async () => undefined,
      harnessControlFetch: async (path, init) => {
        if (path.endsWith('/poll')) {
          const parsed = JSON.parse(init.body) as (typeof polls)[number];
          polls.push(parsed);
          if (polls.length === 1)
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  ...command('harness.drain', 0, {}),
                  harnessInstanceId: 'harness-one',
                }),
            };
          // While harness-one is blocked in execution, harness-two arrives and must run immediately.
          if (
            !siblingDispatched &&
            parsed.harnesses.some((e) => e.harnessInstanceId === 'harness-one' && e.busy)
          ) {
            siblingDispatched = true;
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  ...command('harness.drain', 0, {}),
                  harnessInstanceId: 'harness-two',
                }),
            };
          }
          const h1 = parsed.harnesses.find((e) => e.harnessInstanceId === 'harness-one');
          if (h1 && !h1.busy && h1.nextSequence === 1) {
            finalPoll.resolve();
            return { ok: false, status: 404, text: async () => '' };
          }
          return { ok: true, status: 204, text: async () => '' };
        }
        const parsedResult = JSON.parse(init.body) as HarnessResultEnvelope;
        results.push({ harnessInstanceId: parsedResult.harnessInstanceId, raw: init.body });
        if (parsedResult.harnessInstanceId === 'harness-two') {
          siblingSettled = true;
          return { ok: true, status: 204, text: async () => '' };
        }
        const h1Results = results.filter((r) => r.harnessInstanceId === 'harness-one');
        if (h1Results.length === 1) {
          resultEntered.resolve();
          return { ok: false, status: 503, text: async () => '' };
        }
        resultRetried.resolve();
        await releaseResult.promise;
        return { ok: true, status: 204, text: async () => '' };
      },
    } as SandboxIntegrationClient;
    const run = runWorkerHarness({
      report: TEST_WORKER_LIVE_REPORT,
      signal: controller.signal,
    }).catch((error: unknown) => error);
    try {
      await executionEntered.promise;
      await clock.advance(1_250);
      // harness-two finished cleanly while harness-one was still blocked inside handle().
      expect(siblingSettled).toBe(true);
      expect(results.filter((r) => r.harnessInstanceId === 'harness-one')).toHaveLength(0);
      expect(
        polls
          .slice(1)
          .every((p) =>
            p.harnesses.some(
              (e) =>
                e.harnessInstanceId === 'harness-one' && e.nextSequence === 0 && e.busy === true
            )
          )
      ).toBe(true);
      releaseExecution.resolve();
      await resultEntered.promise;
      await clock.advance(250);
      await resultRetried.promise;
      const h1Results = results.filter((r) => r.harnessInstanceId === 'harness-one');
      expect(h1Results).toHaveLength(2);
      expect(h1Results[1]!.raw).toBe(h1Results[0]!.raw);
      expect(handle).toHaveBeenCalledTimes(2);
      releaseResult.resolve();
      await finalPoll.promise;
      expect(await run).toBeInstanceOf(Error);
      expect(polls[0]).toEqual({
        schemaVersion: 2,
        report: TEST_WORKER_LIVE_REPORT,
        harnesses: [],
      });
      expect(polls.at(-1)).toEqual({
        schemaVersion: 2,
        report: TEST_WORKER_LIVE_REPORT,
        harnesses: [
          { harnessInstanceId: 'harness-one', nextSequence: 1 },
          { harnessInstanceId: 'harness-two', nextSequence: 1 },
        ],
      });
    } finally {
      controller.abort(new Error('fixture-complete'));
      releaseExecution.resolve();
      releaseResult.resolve();
      await run;
      clock.restore();
    }
  });

  it('never overlaps two commands for the same Harness even if a peer redelivers while busy, while a sibling completes multiple turns', async () => {
    const controller = new AbortController();
    const h1Entered = observation();
    const releaseH1 = observation();
    const h2Done = observation();
    const originalHandle = WorkerHarness.prototype.handle;
    let h1Calls = 0;
    let h2Calls = 0;
    vi.spyOn(WorkerHarness.prototype, 'handle').mockImplementation(async function (
      this: WorkerHarness,
      selected
    ) {
      if (selected.harnessInstanceId === 'harness-slow') {
        h1Calls += 1;
        h1Entered.resolve();
        await releaseH1.promise;
      } else {
        h2Calls += 1;
      }
      return originalHandle.call(this, selected);
    });
    const h1Cmd = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-slow' };
    const h2Cmd0 = { ...command('harness.drain', 0, {}), harnessInstanceId: 'harness-fast' };
    const h2Cmd1 = {
      ...command('session.inspect', 1, {
        launchId: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        harnessHandleId: 'fast-hnd',
      }),
      harnessInstanceId: 'harness-fast',
    };
    let step = 0;
    let h2Settled = 0;
    loopFixture.client = {
      ready: Promise.resolve(),
      close: async () => undefined,
      harnessControlFetch: async (path, init) => {
        if (path.endsWith('/result')) {
          const res = JSON.parse(init.body) as HarnessResultEnvelope;
          if (res.harnessInstanceId === 'harness-fast') {
            h2Settled += 1;
            if (h2Settled === 2) h2Done.resolve();
          }
          return { ok: true, status: 204, text: async () => '' };
        }
        const poll = JSON.parse(init.body) as {
          harnesses: Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>;
        };
        if (step === 0) {
          step = 1;
          return { ok: true, status: 200, text: async () => JSON.stringify(h1Cmd) };
        }
        if (step === 1) {
          // Misbehaving server redelivers h1 seq 0 while h1 is busy; Shim must ignore duplicate.
          step = 2;
          return { ok: true, status: 200, text: async () => JSON.stringify(h1Cmd) };
        }
        if (step === 2) {
          step = 3;
          return { ok: true, status: 200, text: async () => JSON.stringify(h2Cmd0) };
        }
        const fast = poll.harnesses.find((e) => e.harnessInstanceId === 'harness-fast');
        if (step === 3 && fast && !fast.busy && fast.nextSequence === 1) {
          step = 4;
          return { ok: true, status: 200, text: async () => JSON.stringify(h2Cmd1) };
        }
        const slow = poll.harnesses.find((e) => e.harnessInstanceId === 'harness-slow');
        if (slow && !slow.busy && slow.nextSequence === 1 && h2Settled === 2) {
          controller.abort(new Error('fixture-complete'));
        }
        return { ok: true, status: 204, text: async () => '' };
      },
    } as SandboxIntegrationClient;

    const run = runWorkerHarness({
      report: TEST_WORKER_LIVE_REPORT,
      signal: controller.signal,
    }).catch((error: unknown) => error);
    try {
      await h1Entered.promise;
      await h2Done.promise;
      expect(h1Calls).toBe(1);
      expect(h2Calls).toBe(2);
      releaseH1.resolve();
      expect(await run).toEqual(new Error('fixture-complete'));
      expect(h1Calls).toBe(1);
    } finally {
      controller.abort(new Error('fixture-complete'));
      releaseH1.resolve();
      await run;
    }
  });

  describe('session.open carriage', () => {
    const selected = {
      ...command('session.open', 0, {
        adapterId: 'fixture-fourth',
        launchId: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        harnessHandleId: 'binding-open-carriage',
        bindingCompatibilityKey: DIGEST,
        capabilityLoopbackCredential: credential('carriage-capability'),
        effectiveSetupGeneration: 1,
        inferenceLoopbackCredential: credential('carriage-inference'),
        openAllowanceMs: 60_000,
        maxActiveTurns: 20,
        resume: null,
        threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
        workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
      }),
      harnessInstanceId: 'harness-one',
    };
    // Native opening is outside this loop test. Its exact settled result enters the real receipt path.
    const settled = {
      schemaVersion: 2 as const,
      harnessInstanceId: selected.harnessInstanceId,
      operationId: selected.operationId,
      sequence: 0,
      disposition: 'succeeded' as const,
      body: {
        state: 'open',
        nativeHandleState: 'pending',
        nativeHandleDigest: null,
        maxActiveTurns: 20,
      },
    };

    it.each(['poll', 'result'] as const)(
      'keeps delayed %s headers alive and preserves immutable serial acknowledgement',
      async (phase) => {
        const clock = controlSchedulingTime();
        const controller = new AbortController();
        const entered = observation();
        const releaseHeaders = observation();
        const retryEntered = observation();
        const releaseAcknowledgement = observation();
        const handle = vi.spyOn(WorkerHarness.prototype, 'handle').mockResolvedValue(settled);
        const polls: Array<{
          schemaVersion: number;
          report: unknown;
          harnesses: Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>;
        }> = [];
        const results: string[] = [];
        let requestSignal: AbortSignal | undefined;
        loopFixture.client = {
          ready: Promise.resolve(),
          close: async () => undefined,
          harnessControlFetch: async (path, init) => {
            const isPoll = path.endsWith('/poll');
            if (isPoll) {
              const parsed = JSON.parse(init.body) as (typeof polls)[number];
              polls.push(parsed);
              if (polls.length > 1) {
                if (parsed.harnesses.some((entry) => entry.busy)) {
                  return { ok: true, status: 204, text: async () => '' };
                }
                return { ok: false, status: 404, text: async () => '' };
              }
            } else results.push(init.body);
            if (phase === (isPoll ? 'poll' : 'result') && (isPoll || results.length === 1)) {
              requestSignal = init.signal;
              entered.resolve();
              await releaseHeaders.promise;
            }
            if (isPoll)
              return { ok: true, status: 200, text: async () => JSON.stringify(selected) };
            if (results.length === 1) return { ok: false, status: 503, text: async () => '' };
            retryEntered.resolve();
            await releaseAcknowledgement.promise;
            return { ok: true, status: 204, text: async () => '' };
          },
        } as SandboxIntegrationClient;
        const run = runWorkerHarness({
          report: TEST_WORKER_LIVE_REPORT,
          signal: controller.signal,
        }).catch((error: unknown) => error);
        try {
          await entered.promise;
          await clock.advance(1_500);
          expect(requestSignal?.aborted, 'delivery is still inside the original allowance').toBe(
            false
          );
          if (phase === 'poll') expect(polls).toHaveLength(1);
          expect(handle).toHaveBeenCalledTimes(phase === 'poll' ? 0 : 1);
          releaseHeaders.resolve();
          await clock.advance(250);
          await retryEntered.promise;
          expect(handle).toHaveBeenCalledExactlyOnceWith(selected);
          expect(results).toHaveLength(2);
          expect(results[1]).toBe(results[0]);
          expect(JSON.parse(results[0]!)).toEqual(settled);
          releaseAcknowledgement.resolve();
          expect(await run).toEqual(new Error('Harness poll failed with HTTP 404.'));
          expect(polls[0]).toEqual({
            schemaVersion: 2,
            report: TEST_WORKER_LIVE_REPORT,
            harnesses: [],
          });
          expect(polls.at(-1)).toEqual({
            schemaVersion: 2,
            report: TEST_WORKER_LIVE_REPORT,
            harnesses: [{ harnessInstanceId: 'harness-one', nextSequence: 1 }],
          });
        } finally {
          controller.abort(new Error('fixture-complete'));
          releaseHeaders.resolve();
          releaseAcknowledgement.resolve();
          await run;
          clock.restore();
        }
      }
    );

    it.each([
      ['poll', 'headers'],
      ['poll', 'body'],
      ['result', 'headers'],
      ['result', 'body'],
    ] as const)('honors genuine cancellation during %s %s', async (phase, stage) => {
      const clock = controlSchedulingTime();
      const controller = new AbortController();
      const entered = observation();
      const handle = vi.spyOn(WorkerHarness.prototype, 'handle').mockResolvedValue(settled);
      const close = vi.fn(async () => undefined);
      const requests: string[] = [];
      let requestSignal: AbortSignal | undefined;
      let pollDelivered = false;
      const lateText = vi.fn(async () => (phase === 'poll' ? JSON.stringify(selected) : ''));
      loopFixture.client = {
        ready: Promise.resolve(),
        close,
        harnessControlFetch: async (path, init) => {
          requests.push(path);
          const isPoll = path.endsWith('/poll');
          if (phase !== (isPoll ? 'poll' : 'result')) {
            if (!pollDelivered) {
              pollDelivered = true;
              return { ok: true, status: 200, text: async () => JSON.stringify(selected) };
            }
            return { ok: true, status: 204, text: async () => '' };
          }
          requestSignal = init.signal;
          /** Returns late bytes after cancellation to exercise abandonment, not only rejection. */
          const waitForCancellation = async () => {
            const aborted = new Promise<void>((resolve) =>
              requestSignal!.addEventListener('abort', () => resolve(), { once: true })
            );
            entered.resolve();
            await aborted;
          };
          if (stage === 'headers') await waitForCancellation();
          return {
            ok: true,
            status: isPoll ? 200 : 204,
            text: async () => {
              if (stage === 'body') await waitForCancellation();
              return lateText();
            },
          };
        },
      };
      const run = runWorkerHarness({
        report: TEST_WORKER_LIVE_REPORT,
        signal: controller.signal,
      }).catch((error: unknown) => error);
      try {
        await entered.promise;
        await clock.advance(500);
        const cancellation = new Error('caller-cancelled-session-open');
        controller.abort(cancellation);
        expect(await run).toBe(cancellation);
        expect(requestSignal?.aborted).toBe(true);
        expect(handle).toHaveBeenCalledTimes(phase === 'poll' ? 0 : 1);
        if (phase === 'poll') {
          expect(requests).toEqual(['/worker-control/harness/poll']);
        } else {
          expect(requests[0]).toBe('/worker-control/harness/poll');
          expect(requests).toContain('/worker-control/harness/result');
        }
        expect(lateText).toHaveBeenCalledTimes(stage === 'headers' ? 0 : 1);
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        controller.abort(new Error('fixture-complete'));
        await run;
        clock.restore();
      }
    });

    it.each(['poll', 'result'] as const)(
      'expires %s at the original allowance across retry, headers and late body',
      async (phase) => {
        const clock = controlSchedulingTime();
        const controller = new AbortController();
        const firstRequest = observation();
        const retryEntered = observation();
        const releaseHeaders = observation();
        const bodyEntered = observation();
        const handle = vi.spyOn(WorkerHarness.prototype, 'handle').mockResolvedValue(settled);
        const close = vi.fn(async () => undefined);
        const requests: string[] = [];
        let time = 0;
        let attempts = 0;
        let pollDelivered = false;
        let requestSignal: AbortSignal | undefined;
        let finished = false;
        vi.spyOn(performance, 'now').mockImplementation(() => time);
        loopFixture.client = {
          ready: Promise.resolve(),
          close,
          harnessControlFetch: async (path, init) => {
            requests.push(path);
            const isPoll = path.endsWith('/poll');
            if (phase !== (isPoll ? 'poll' : 'result')) {
              if (!pollDelivered) {
                pollDelivered = true;
                return { ok: true, status: 200, text: async () => JSON.stringify(selected) };
              }
              return { ok: true, status: 204, text: async () => '' };
            }
            attempts += 1;
            if (attempts === 1) {
              time = 299_000;
              firstRequest.resolve();
              return { ok: false, status: 503, text: async () => '' };
            }
            requestSignal = init.signal;
            retryEntered.resolve();
            await releaseHeaders.promise;
            return {
              ok: true,
              status: isPoll ? 200 : 204,
              text: async () => {
                const aborted = new Promise<void>((resolve) =>
                  requestSignal!.addEventListener('abort', () => resolve(), { once: true })
                );
                bodyEntered.resolve();
                await aborted;
                return isPoll ? JSON.stringify(selected) : '';
              },
            };
          },
        };
        const run = runWorkerHarness({
          report: TEST_WORKER_LIVE_REPORT,
          signal: controller.signal,
        })
          .catch((error: unknown) => error)
          .finally(() => {
            finished = true;
          });
        try {
          await firstRequest.promise;
          await clock.advance(0);
          time = 299_250;
          await clock.advance(250);
          await retryEntered.promise;
          time = 299_500;
          await clock.advance(250);
          releaseHeaders.resolve();
          await bodyEntered.promise;
          time = 299_999;
          await clock.advance(499);
          expect(finished).toBe(false);
          expect(requestSignal?.aborted).toBe(false);
          time = 300_000;
          await clock.advance(1);
          expect(requestSignal?.aborted).toBe(true);
          expect(finished).toBe(true);
          expect(await run).toBeInstanceOf(Error);
          expect(attempts).toBe(2);
          if (phase === 'poll') expect(requests).toHaveLength(2);
          else expect(requests.filter((p) => p.endsWith('/result'))).toHaveLength(2);
          expect(handle).toHaveBeenCalledTimes(phase === 'poll' ? 0 : 1);
          expect(close).toHaveBeenCalledTimes(1);
        } finally {
          controller.abort(new Error('fixture-complete'));
          releaseHeaders.resolve();
          await run;
          clock.restore();
        }
      }
    );
  });

  it('ends on a nonretryable status and when the monotonic outage budget is spent', async () => {
    loopFixture.client = {
      close: async () => undefined,
      harnessControlFetch: async () => ({ ok: false, status: 404, text: async () => '' }),
      ready: Promise.resolve(),
    } as unknown as SandboxIntegrationClient;
    await expect(runWorkerHarness()).rejects.toThrow(/Harness poll failed with HTTP 404/u);

    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    let attempts = 0;
    loopFixture.client = {
      close: async () => undefined,
      harnessControlFetch: async () => {
        attempts += 1;
        clock += 100_000;
        return { ok: false, status: 502, text: async () => '' };
      },
      ready: Promise.resolve(),
    } as unknown as SandboxIntegrationClient;
    await expect(runWorkerHarness()).rejects.toThrow(/retryable HTTP 502/u);
    expect(attempts).toBeGreaterThan(1);
    expect(attempts).toBeLessThan(5);
  });

  it('stops on a command whose sequence is not the next one for its instance', async () => {
    const controller = new AbortController();
    loopFixture.client = {
      close: async () => undefined,
      harnessControlFetch: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ ...command('harness.drain', 1, {}), harnessInstanceId: 'harness-one' }),
      }),
      ready: Promise.resolve(),
    } as unknown as SandboxIntegrationClient;
    await expect(
      runWorkerHarness({ report: TEST_WORKER_LIVE_REPORT, signal: controller.signal })
    ).rejects.toThrow(/stale or future sequence/u);
  });
});

describe('Worker Harness resident AgentSessions', () => {
  it('registers the bound adapter inference mapping with its loopback credentials', async () => {
    const fake = fakeAdapter();
    const mapping = { headers: [], bodyFields: [], map: () => undefined };
    Object.assign(fake.adapter, { inferenceRuntimeHintMapping: mapping });
    const f = harnessFixture({ adapter: fake });
    expect(await f.open('launch_00000000-0000-7e21-a5ac-a39ca3d5f979')).toMatchObject({
      disposition: 'succeeded',
    });
    expect(
      f.integration.loopbacks.get('launch_00000000-0000-7e21-a5ac-a39ca3d5f979')
    ).toMatchObject({
      inferenceRuntimeHintMapping: mapping,
    });
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-7e21-a5ac-a39ca3d5f979'))
    ).toMatchObject({
      disposition: 'succeeded',
    });
  });

  it.each(['fresh', 'resume'] as const)(
    'refuses the ambiguous DeepSeek pin before native work on %s admission',
    async (kind) => {
      const fake = fakeAdapter({ readyAtOpen: true });
      // The old registry reaches this fake instead of launching the ambiguous runtime.
      const nativeOpen = vi
        .spyOn(deepseekResidentAdapter, 'openSession')
        .mockImplementation(fake.adapter.openSession);
      const f = harnessFixture({ registryAdapterId: 'deepseek' });
      const sessionId = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
      const predecessorId = 'launch_00000000-0000-7f6a-bdd8-7ee572509572';
      const nativeRoot = join(
        f.nativeRoot,
        'th_00000000-0000-730e-88b8-d76794f39a2f',
        'deepseek',
        'native'
      );
      const retainedPath = join(nativeRoot, 'retained-conversation');
      const referencePath = f.referencePath(predecessorId);
      const retained = 'existing native conversation bytes';
      const reference = 'recorded-deepseek-session';
      mkdirSync(nativeRoot, { recursive: true });
      mkdirSync(join(referencePath, '..'), { recursive: true });
      writeFileSync(retainedPath, retained);
      writeFileSync(referencePath, reference);
      try {
        expect(
          await f.open(sessionId, {
            resume:
              kind === 'resume' ? { locator: predecessorId, digest: sha256(reference) } : null,
          })
        ).toMatchObject({ disposition: 'refused', body: { reasonCode: 'unsupported' } });
        expect(nativeOpen).not.toHaveBeenCalled();
        expect(f.integration.calls).toEqual([]);
        expect(f.integration.loopbacks.size).toBe(0);
        expect(existsSync(f.privateRoot)).toBe(false);
        expect(readFileSync(retainedPath, 'utf8')).toBe(retained);
        expect(readFileSync(referencePath, 'utf8')).toBe(reference);
        expect(await f.start(sessionId, 'tu_00000000-0000-7e49-8268-e35715b55d0c')).toMatchObject({
          disposition: 'refused',
        });
        expect(nativeOpen).not.toHaveBeenCalled();
        expect(f.integration.finalStatuses).toEqual([]);
        // Refusal reserves no Thread: another qualified agent can serve this exact Thread.
        const alternativeFake = fakeAdapter();
        registryFixture.adapter = alternativeFake.adapter;
        const alternative = harnessFixture({ root: f.root, registryAdapterId: 'fixture-fourth' });
        alternative.writePackage(sessionId, 'initial');
        try {
          expect(
            await f.send('session.open', {
              ...f.selector(sessionId),
              adapterId: 'fixture-fourth',
              bindingCompatibilityKey: DIGEST,
              capabilityLoopbackCredential: credential(`alternative-capability-${sessionId}`),
              inferenceLoopbackCredential: credential(`alternative-inference-${sessionId}`),
              openAllowanceMs: 60_000,
              effectiveSetupGeneration: 1,
              resume: null,
              threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
              workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
            })
          ).toMatchObject({ disposition: 'succeeded' });
          const nextTurn = 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4';
          alternative.writePackage(sessionId, nextTurn);
          expect(
            await f.send('turn.start', alternative.startBody(sessionId, nextTurn))
          ).toMatchObject({ disposition: 'succeeded' });
          await f.settle(sessionId);
          expect(f.integration.finalStatuses).toMatchObject([{ body: { status: 'completed' } }]);
          expect(nativeOpen).not.toHaveBeenCalled();
        } finally {
          await f.send('session.close', f.selector(sessionId));
          registryFixture.adapter = null;
        }
      } finally {
        await f.send('session.close', f.selector(sessionId));
        nativeOpen.mockRestore();
      }
    }
  );

  it('runs a further runtime through one static registry entry and the unchanged Harness', async () => {
    const fake = fakeAdapter();
    registryFixture.adapter = fake.adapter;
    try {
      const f = harnessFixture({ adapter: fake, registryAdapterId: 'fixture-fourth' });
      expect(await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1')).toMatchObject({
        disposition: 'succeeded',
      });
      expect(fake.residents[0]?.input.stateRoot).toBe(
        join(f.nativeRoot, 'th_00000000-0000-730e-88b8-d76794f39a2f', 'fixture-fourth', 'native')
      );
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      );
      await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      expect(f.integration.finalStatuses).toMatchObject([{ body: { status: 'completed' } }]);
      expect(
        readFileSync(
          join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'items.jsonl'),
          'utf8'
        )
      ).toContain('answer-tu_00000000-0000-7e49-8268-e35715b55d0c');
      expect(
        await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
      ).toMatchObject({
        disposition: 'succeeded',
      });
      // An id without a registry entry is unsupported.
      const unregistered = harnessFixture({ registryAdapterId: 'fixture-fifth' });
      expect(await unregistered.open('launch_00000000-0000-7f6a-bdd8-7ee572509572')).toEqual(
        expect.objectContaining({ body: { reasonCode: 'unsupported' } })
      );
    } finally {
      registryFixture.adapter = null;
    }
  });

  it('delivers the exact admitted logical-model routes and rejects duplicate core models', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c',
        { allowedModels: ['model-a', 'model-b'] }
      )
    ).toMatchObject({ disposition: 'succeeded' });
    expect(f.fake.residents[0]?.turns[0]).toMatchObject({
      llmRoute: { model: 'model-a' },
      allowedLlmRoutes: [{ model: 'model-a' }, { model: 'model-b' }],
    });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
        { allowedModels: ['model-a', 'model-a'] }
      )
    ).toMatchObject({ disposition: 'refused' });
    expect(f.fake.residents[0]?.turns).toHaveLength(1);
  });

  it('keeps the initial MCP definitions stable while selected deferred servers change', async () => {
    const f = harnessFixture();
    const session = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
    await f.open(session);
    for (const [turnId, vendor] of [
      ['tu_00000000-0000-7e49-8268-e35715b55d0c', 'alpha'],
      ['tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4', 'beta'],
    ]) {
      expect(
        await f.start(session, turnId!, { mcpIds: ['openkit-work', 'openkit-generative', vendor!] })
      ).toMatchObject({ disposition: 'succeeded' });
      await f.settle(session);
    }
    expect(f.fake.residents[0]?.turns.map((turn) => turn.mcpServerIds)).toEqual([
      ['openkit-work', '_discovery'],
      ['openkit-work', '_discovery'],
    ]);
  });

  it('runs two Turns on one resident binding and stores the first ready reference', async () => {
    const f = harnessFixture({
      environment: { GITHUB_TOKEN: 'harness-only', HOME: '/home/worker', NO_PROXY: 'internal' },
    });
    expect(
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1', {
        runtimeEnvironment: { VENDOR_TOKEN: 'vendor-secret' },
      })
    ).toMatchObject({
      body: {
        maxActiveTurns: 20,
        nativeHandleDigest: null,
        nativeHandleState: 'pending',
        state: 'open',
      },
      disposition: 'succeeded',
    });
    const [resident] = f.fake.residents;
    expect(resident?.input).toMatchObject({
      launchId: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      loopback: {
        capabilityBaseUrl: 'http://127.0.0.1:17892/capabilities',
        capabilityCredential: credential('capability-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
        inferenceBaseUrl: 'http://127.0.0.1:17892/inference/v1',
        inferenceCredential: credential('inference-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      },
      resumeReference: null,
      stateRoot: join(f.nativeRoot, 'th_00000000-0000-730e-88b8-d76794f39a2f', ADAPTER, 'native'),
    });
    expect(resident?.input.controlRoot.startsWith(f.privateRoot)).toBe(true);
    expect(resident?.input.environment).toMatchObject({
      HOME: '/home/worker',
      NO_PROXY: 'internal,127.0.0.1',
      TMPDIR: '/tmp/openkit-bootstrap',
      VENDOR_TOKEN: 'vendor-secret',
    });
    expect(resident?.input.environment).not.toHaveProperty('GITHUB_TOKEN');
    expect(JSON.stringify(resident?.input.environment)).not.toContain(
      credential('capability-launch_00000000-0000-75b0-a387-3019b80ed6d1')
    );

    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c',
        { runtimeEnvNames: ['VENDOR_TOKEN'] }
      )
    ).toMatchObject({
      body: { nativeHandleDigest: null, nativeHandleState: 'pending', state: 'started' },
      disposition: 'succeeded',
    });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(resident?.turns[0]).toMatchObject({
      mcpServerIds: ['_discovery'],
      llmRoute: { id: 'worker-inference-0', model: 'model-a' },
      turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
      turnInput: 'input for tu_00000000-0000-7e49-8268-e35715b55d0c',
      workingDirectory: f.sandboxRoot,
    });
    const digest = sha256('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: {
        childState: 'running',
        cleanupState: 'clean',
        nativeHandleDigest: digest,
        nativeHandleState: 'ready',
        state: 'open',
      },
    });
    expect(
      readFileSync(f.referencePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
    ).toBe('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      statSync(f.referencePath('launch_00000000-0000-75b0-a387-3019b80ed6d1')).mode & 0o777
    ).toBe(0o600);
    expect(existsSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'))).toBe(false);

    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
        { runtimeEnvNames: ['VENDOR_TOKEN'] }
      )
    ).toMatchObject({
      body: { nativeHandleDigest: digest, nativeHandleState: 'ready', state: 'started' },
    });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      f.integration.finalStatuses.map((status) => [status.lineage.turnId, status.body.status])
    ).toEqual([
      ['tu_00000000-0000-7e49-8268-e35715b55d0c', 'completed'],
      ['tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4', 'completed'],
    ]);
    expect(f.integration.boundTokens).toEqual([
      {
        capabilityToken: credential('capability-token-tu_00000000-0000-7e49-8268-e35715b55d0c'),
        controlToken: credential('control-token-tu_00000000-0000-7e49-8268-e35715b55d0c'),
        inferenceToken: credential('inference-token-tu_00000000-0000-7e49-8268-e35715b55d0c'),
      },
      {
        capabilityToken: credential('capability-token-tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'),
        controlToken: credential('control-token-tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'),
        inferenceToken: credential('inference-token-tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'),
      },
    ]);

    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { childState: 'absent', privateState: 'absent', state: 'closed' },
      disposition: 'succeeded',
    });
    expect(f.integration.calls).toEqual([
      'register:launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'bind:launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'drain:launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'clear:launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'bind:launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'drain:launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'clear:launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'destroy:launch_00000000-0000-75b0-a387-3019b80ed6d1',
    ]);
    expect(resident?.closed).toBe(true);
    expect(
      existsSync(join(f.sandboxRoot, 'sessions', 'launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toBe(false);
    expect(existsSync(resident?.input.controlRoot as string)).toBe(false);
    expect(
      readFileSync(f.referencePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
    ).toBe('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
  });

  it('surfaces retained session work on an exact reopen refusal', async () => {
    const adapter = fakeAdapter({ readyAtOpen: true });
    const f = harnessFixture({ adapter });
    const original = fixtureId('launch', 'retained-native-work-original');
    const successor = fixtureId('launch', 'retained-native-work-successor');
    expect(await f.open(original)).toMatchObject({ disposition: 'succeeded' });
    expect(await f.send('session.close', f.selector(original))).toMatchObject({
      disposition: 'succeeded',
    });
    const reference = readFileSync(f.referencePath(original));
    const open = vi
      .spyOn(adapter.adapter, 'openSession')
      .mockRejectedValueOnce(
        Object.assign(new Error('Private native detail.'), { retainedSessionWork: 'queued' })
      );
    try {
      expect(
        await f.open(successor, {
          resume: { digest: sha256(reference), locator: original },
        })
      ).toMatchObject({
        disposition: 'refused',
        body: { reasonCode: 'dependency_failed', retainedSessionWork: 'queued' },
      });
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({ resumeReference: new Uint8Array(reference) })
      );
      expect(f.integration.loopbacks.size).toBe(0);
      expect(existsSync(f.referencePath(successor))).toBe(false);
      expect(readFileSync(f.referencePath(original))).toEqual(reference);
    } finally {
      open.mockRestore();
    }
  });

  it('resumes a successor from the stored reference and refuses a missing or changed one', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'));
    const digest = sha256('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');

    expect(
      await f.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3', {
        resume: { digest, locator: 'launch_00000000-0000-75b0-a387-3019b80ed6d1' },
      })
    ).toMatchObject({
      body: { nativeHandleDigest: digest, nativeHandleState: 'ready', state: 'open' },
      disposition: 'succeeded',
    });
    expect(Buffer.from(f.fake.residents[1]?.input.resumeReference ?? []).toString()).toBe(
      'reference-launch_00000000-0000-75b0-a387-3019b80ed6d1'
    );
    expect(
      readFileSync(f.referencePath('launch_00000000-0000-7f1d-8ec1-f695d6b796c3'), 'utf8')
    ).toBe('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
    // A proved predecessor makes the successor established before its first Turn, so a failed
    // first Turn leaves it able to take the next one.
    f.fake.script.push({ kind: 'fail' });
    await f.start(
      'launch_00000000-0000-7f1d-8ec1-f695d6b796c3',
      'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
    );
    await f.settle('launch_00000000-0000-7f1d-8ec1-f695d6b796c3');
    expect(
      await f.start(
        'launch_00000000-0000-7f1d-8ec1-f695d6b796c3',
        'tu_00000000-0000-701a-ab45-3210b32e0cff'
      )
    ).toMatchObject({ disposition: 'succeeded' });
    await f.settle('launch_00000000-0000-7f1d-8ec1-f695d6b796c3');
    await f.send('session.close', f.selector('launch_00000000-0000-7f1d-8ec1-f695d6b796c3'));

    const opened = f.fake.residents.length;
    expect(
      await f.open('launch_00000000-0000-7f6a-bdd8-7ee572509572', {
        resume: { digest, locator: 'launch_00000000-0000-7cbd-8a26-b46f3009c280' },
      })
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'missing' }, disposition: 'refused' }));
    writeFileSync(
      f.referencePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      'reference-tampered'
    );
    expect(
      await f.open('launch_00000000-0000-7f6a-bdd8-7ee572509572', {
        resume: { digest, locator: 'launch_00000000-0000-75b0-a387-3019b80ed6d1' },
      })
    ).toEqual(
      expect.objectContaining({ body: { reasonCode: 'conflict' }, disposition: 'refused' })
    );
    expect(f.fake.residents).toHaveLength(opened);
    expect(f.integration.loopbacks.size).toBe(0);
    // The Thread was released by each refusal.
    expect(await f.open('launch_00000000-0000-7f6a-bdd8-7ee572509572')).toMatchObject({
      disposition: 'succeeded',
    });
  });

  it('refuses a resumed open whose runtime does not prove the predecessor reference', async () => {
    const first = harnessFixture();
    await first.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await first.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    await first.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await first.send(
      'session.close',
      first.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1')
    );
    const f = harnessFixture({
      adapter: fakeAdapter({ resumeHandle: { state: 'pending' } }),
      root: first.root,
    });
    expect(
      await f.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3', {
        resume: {
          digest: sha256('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
          locator: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        },
      })
    ).toEqual(
      expect.objectContaining({ body: { reasonCode: 'conflict' }, disposition: 'refused' })
    );
    expect(f.fake.residents[0]?.closed).toBe(true);
    expect(f.integration.calls).toEqual([
      'register:launch_00000000-0000-7f1d-8ec1-f695d6b796c3',
      'destroy:launch_00000000-0000-7f1d-8ec1-f695d6b796c3',
    ]);
    expect(existsSync(f.referencePath('launch_00000000-0000-7f1d-8ec1-f695d6b796c3'))).toBe(false);
  });

  it('refuses a resumed open whose runtime proves a different ready conversation', async () => {
    const first = harnessFixture();
    await first.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await first.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    await first.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await first.send(
      'session.close',
      first.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1')
    );
    const f = harnessFixture({
      adapter: fakeAdapter({
        resumeHandle: { reference: Buffer.from('wrong-native-conversation'), state: 'ready' },
      }),
      root: first.root,
    });
    expect(
      await f.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3', {
        resume: {
          digest: sha256('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
          locator: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        },
      })
    ).toEqual(
      expect.objectContaining({ body: { reasonCode: 'conflict' }, disposition: 'refused' })
    );
    expect(f.fake.residents[0]?.closed).toBe(true);
    expect(existsSync(f.referencePath('launch_00000000-0000-7f1d-8ec1-f695d6b796c3'))).toBe(false);
    expect(
      readFileSync(f.referencePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
    ).toBe('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
  });

  it('keeps the Thread and fences the Harness when a refused open cannot close its host', async () => {
    const f = harnessFixture({
      adapter: fakeAdapter({ closeFails: true, initialHandle: { state: 'unknown' } }),
    });
    expect(await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1')).toEqual(
      expect.objectContaining({ body: { reasonCode: 'cleanup_required' }, disposition: 'refused' })
    );
    expect(f.fake.residents[0]?.closed).toBe(false);
    // Routes are revoked, but the possibly live host keeps its Thread reserved.
    expect(f.integration.loopbacks.size).toBe(0);
    const sibling = harnessFixture({ root: f.root });
    expect(await sibling.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3')).toEqual(
      expect.objectContaining({ body: { reasonCode: 'conflict' }, disposition: 'refused' })
    );
    expect(sibling.fake.residents).toHaveLength(0);
    expect(
      await f.open('launch_00000000-0000-7f6a-bdd8-7ee572509572', {
        threadId: 'th_00000000-0000-779e-b7fd-63d275d430ba',
      })
    ).toEqual(
      expect.objectContaining({
        body: { reasonCode: 'busy', exhaustedBound: 'harness.draining' },
        disposition: 'refused',
      })
    );
    expect(await f.send('harness.drain', {})).toMatchObject({
      body: { activeTurns: 0, openSessions: 1, state: 'draining' },
    });
  });

  it('stops heartbeat scheduling before final-status submission while its accepted response is delayed', async () => {
    const clock = controlSchedulingTime();
    const integration = fakeIntegration();
    const fetch = integration.client.workerControlFetch;
    const finalEntered = observation();
    const releaseFinal = observation();
    const cleared = observation();
    let heartbeatAttempts = 0;
    const clear = integration.client.clearTurnRouteTokens.bind(integration.client);
    vi.spyOn(integration.client, 'clearTurnRouteTokens').mockImplementation((id) => {
      clear(id);
      cleared.resolve();
    });
    vi.spyOn(integration.client, 'workerControlFetch').mockImplementation((async (url, init) => {
      if (url.endsWith('/heartbeat')) heartbeatAttempts += 1;
      const response = await fetch(url, init);
      if (url.endsWith('/final-status')) {
        finalEntered.resolve();
        await releaseFinal.promise;
      }
      return response;
    }) satisfies WorkerControlFetch);
    const f = harnessFixture({ integration });
    try {
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      );
      await finalEntered.promise;
      const before = heartbeatAttempts;
      await clock.advance(3200);
      expect(heartbeatAttempts).toBe(before);
      expect(integration.calls).not.toContain('clear:launch_00000000-0000-75b0-a387-3019b80ed6d1');
    } finally {
      releaseFinal.resolve();
      await cleared.promise;
      clock.restore();
      await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    }
    expect(integration.finalStatuses.map((status) => status.body.status)).toEqual(['completed']);
  });

  it.each(['completed', 'drain-failed'] as const)(
    'joins an in-flight heartbeat before %s final status and sends none while its accepted response is delayed',
    async (outcome) => {
      const clock = controlSchedulingTime();
      const integration = fakeIntegration();
      const fetch = integration.client.workerControlFetch;
      const draining = observation();
      const releaseDrain = observation();
      const heartbeatEntered = observation();
      const releaseHeartbeat = observation();
      const terminalWritten = observation();
      const finalEntered = observation();
      const releaseFinal = observation();
      const cleared = observation();
      let heartbeatPending = false;
      let authorityLive = true;
      let heartbeatAttempts = 0;
      let rejectedHeartbeats = 0;
      const writeTerminal = WorkerTranscriptWriter.prototype.writeTerminalOutcome;
      const terminalSpy = vi
        .spyOn(WorkerTranscriptWriter.prototype, 'writeTerminalOutcome')
        .mockImplementation(async function (this: WorkerTranscriptWriter, input) {
          const record = await writeTerminal.call(this, input);
          terminalWritten.resolve();
          return record;
        });
      const clear = integration.client.clearTurnRouteTokens.bind(integration.client);
      vi.spyOn(integration.client, 'clearTurnRouteTokens').mockImplementation((id) => {
        clear(id);
        cleared.resolve();
      });
      vi.spyOn(integration.client, 'drainTurn').mockImplementation(async () => {
        draining.resolve();
        await releaseDrain.promise;
        if (outcome === 'drain-failed') throw new Error('Integration drain failed.');
        return 0;
      });
      vi.spyOn(integration.client, 'workerControlFetch').mockImplementation((async (url, init) => {
        if (url.endsWith('/heartbeat')) {
          heartbeatAttempts += 1;
          if (JSON.parse(init.body).sequence > 0) {
            heartbeatPending = true;
            heartbeatEntered.resolve();
            await releaseHeartbeat.promise;
            heartbeatPending = false;
          }
          if (!authorityLive) {
            rejectedHeartbeats += 1;
            return {
              ok: false,
              status: 403,
              text: async () => JSON.stringify({ code: 'worker_control_lease_not_live' }),
            };
          }
        }
        const response = await fetch(url, init);
        if (url.endsWith('/final-status')) {
          // Core revokes authority at acceptance, before physical cleanup or response delivery.
          authorityLive = false;
          finalEntered.resolve();
          await releaseFinal.promise;
        }
        return response;
      }) satisfies WorkerControlFetch);
      const f = harnessFixture({ integration });
      try {
        await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        );
        await draining.promise;
        await clock.advance(1000);
        await heartbeatEntered.promise;
        releaseDrain.resolve();
        await terminalWritten.promise;
        await clock.advance(0);
        expect(heartbeatPending).toBe(true);
        expect.soft(integration.finalStatuses).toHaveLength(0);
        releaseHeartbeat.resolve();
        await finalEntered.promise;
        const before = heartbeatAttempts;
        await clock.advance(3200);
        expect.soft(heartbeatAttempts).toBe(before);
        expect.soft(rejectedHeartbeats).toBe(0);
        expect(integration.calls).not.toContain(
          'clear:launch_00000000-0000-75b0-a387-3019b80ed6d1'
        );
      } finally {
        releaseDrain.resolve();
        releaseHeartbeat.resolve();
        releaseFinal.resolve();
        await cleared.promise;
        terminalSpy.mockRestore();
        clock.restore();
        await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      }
      expect(integration.finalStatuses.map((status) => status.body.status)).toEqual([
        outcome === 'completed' ? 'completed' : 'failed',
      ]);
    }
  );

  it.each(['interrupt', 'authority-loss'] as const)(
    'keeps valid heartbeats live while queued and cancels on %s without native launch',
    async (cancellation) => {
      const admission = new NativeStartupAdmission(1);
      const release = observation();
      const occupied = admission.run(() => release.promise);
      const queued = observation();
      const integration = fakeIntegration();
      const fetch = integration.client.workerControlFetch;
      const statuses: string[] = [];
      let authorityLost = false;
      vi.spyOn(integration.client, 'workerControlFetch').mockImplementation((async (url, init) => {
        if (url.endsWith('/heartbeat')) {
          const heartbeat = WorkerControlHeartbeatRequestSchema.parse(JSON.parse(init.body));
          statuses.push(heartbeat.body.status);
          if (authorityLost)
            return {
              ok: false,
              status: 403,
              text: async () => JSON.stringify({ code: 'worker_control_lease_not_live' }),
            };
        }
        return fetch(url, init);
      }) satisfies WorkerControlFetch);
      const f = harnessFixture({ integration });
      const open = f.fake.adapter.openSession;
      const launch = vi.fn();
      vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (input) => {
        const binding = await open(input);
        return {
          ...binding,
          startTurn: (turnInput) => {
            queued.resolve();
            return admission.run(async () => {
              launch();
              return binding.startTurn(turnInput);
            }, turnInput.signal);
          },
        };
      });
      await f.open('launch_00000000-0000-7ee5-ae44-934f49fb40cd');
      const clock = controlSchedulingTime();
      const start = f.start(
        'launch_00000000-0000-7ee5-ae44-934f49fb40cd',
        'tu_00000000-0000-79c3-b36e-c4ac583134e4'
      );
      try {
        await queued.promise;
        expect(statuses).toEqual(['starting']);
        await clock.advance(3_000);
        expect(statuses).toEqual(['starting', 'running', 'running', 'running']);
        expect(launch).not.toHaveBeenCalled();
        if (cancellation === 'interrupt') {
          expect(
            await f.send('turn.interrupt', {
              ...f.selector('launch_00000000-0000-7ee5-ae44-934f49fb40cd'),
              turnId: 'tu_00000000-0000-79c3-b36e-c4ac583134e4',
              leaseId: 'lease-tu_00000000-0000-79c3-b36e-c4ac583134e4',
              purpose: 'interrupt',
            })
          ).toMatchObject({ disposition: 'succeeded', body: { state: 'interrupted' } });
        } else {
          authorityLost = true;
          await clock.advance(1_000);
        }
        expect(await start).toMatchObject({
          disposition: 'refused',
          body: { reasonCode: 'dependency_failed' },
        });
        if (cancellation === 'interrupt')
          expect(integration.finalStatuses.at(-1)?.body.status).toBe('interrupted');
        else expect(integration.finalStatuses).toHaveLength(0);
      } finally {
        release.resolve();
        await occupied;
        await start;
        clock.restore();
      }
      expect(launch).not.toHaveBeenCalled();
    }
  );

  it('preserves an admitted preparation failure when interruption arrives before its rejection', async () => {
    const f = harnessFixture();
    const entered = observation();
    const release = observation();
    const failure = new Error('Native preparation failed.');
    const open = f.fake.adapter.openSession;
    vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (input) => ({
      ...(await open(input)),
      startTurn: async () => {
        entered.resolve();
        await release.promise;
        throw failure;
      },
    }));
    await f.open('launch_00000000-0000-7668-ba13-2ec676e2ce87');
    const start = f.start(
      'launch_00000000-0000-7668-ba13-2ec676e2ce87',
      'tu_00000000-0000-752c-b4f4-9dede9370a5b'
    );
    await entered.promise;
    const interruption = f.send('turn.interrupt', {
      ...f.selector('launch_00000000-0000-7668-ba13-2ec676e2ce87'),
      turnId: 'tu_00000000-0000-752c-b4f4-9dede9370a5b',
      leaseId: 'lease-tu_00000000-0000-752c-b4f4-9dede9370a5b',
      purpose: 'interrupt',
    });
    release.resolve();
    await interruption;
    expect(await start).toMatchObject({
      disposition: 'refused',
      body: { reasonCode: 'dependency_failed' },
    });
    expect(f.integration.finalStatuses.at(-1)?.body).toMatchObject({
      status: 'failed',
      diagnostics: { native: 'Native preparation failed.' },
    });
  });

  it.each(['settlement', 'drain', 'terminal'] as const)(
    'keeps advancing lease heartbeats through a quiet Turn and delayed %s acceptance',
    async (stage) => {
      const clock = controlSchedulingTime();
      const integration = fakeIntegration();
      const fetch = integration.client.workerControlFetch;
      const heartbeats: number[] = [];
      let lastAcceptedAt = Date.now();
      let authorityLive = true;
      const started = observation();
      const firstEvent = observation();
      const blocked = observation();
      const release = observation();
      const cleared = observation();
      const clear = integration.client.clearTurnRouteTokens.bind(integration.client);
      vi.spyOn(integration.client, 'clearTurnRouteTokens').mockImplementation((id) => {
        clear(id);
        cleared.resolve();
      });
      vi.spyOn(integration.client, 'workerControlFetch').mockImplementation((async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith('/heartbeat')) {
          if (!authorityLive || Date.now() - lastAcceptedAt > 2500) {
            authorityLive = false;
            return {
              ok: false,
              status: 403,
              text: async () => JSON.stringify({ code: 'worker_control_lease_not_live' }),
            };
          }
          expect(body.sequence).toBe(heartbeats.length);
          heartbeats.push(body.sequence);
          lastAcceptedAt = Date.now();
        }
        if (body.record?.event.data.status === 'turn.started') started.resolve();
        if (body.record?.event.data.status === 'running') firstEvent.resolve();
        if (stage === 'settlement' && body.record?.event.data.status === 'turn.settled') {
          blocked.resolve();
          await release.promise;
        }
        const result = await fetch(url, init);
        if (url.endsWith('/final-status')) authorityLive = false;
        return result;
      }) satisfies WorkerControlFetch);
      const writeTerminal = WorkerTranscriptWriter.prototype.writeTerminalOutcome;
      const terminalSpy = vi
        .spyOn(WorkerTranscriptWriter.prototype, 'writeTerminalOutcome')
        .mockImplementation(async function (this: WorkerTranscriptWriter, input) {
          const record = await writeTerminal.call(this, input);
          if (stage === 'terminal') {
            blocked.resolve();
            await release.promise;
          }
          return record;
        });
      if (stage === 'drain')
        vi.spyOn(integration.client, 'drainTurn').mockImplementation(async () => {
          blocked.resolve();
          await release.promise;
          return 0;
        });
      const f = harnessFixture({ integration });
      f.fake.script.push({ kind: 'hold' });
      try {
        await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        );
        await started.promise;
        await clock.advance(1000);
        await firstEvent.promise;
        await clock.advance(0);
        expect(heartbeats.length).toBeGreaterThanOrEqual(2);
        // Normal completion preserves live lease authority through each delayed publication barrier.
        f.fake.residents[0]!.finish('Completed quiet native work.');
        await blocked.promise;
        const before = heartbeats.length;
        // Controlled scheduling crosses the same injected deadline without relying on CI wall time.
        await clock.advance(3200);
        expect(authorityLive).toBe(true);
        expect(heartbeats.length).toBeGreaterThanOrEqual(before + 3);
        expect(integration.finalStatuses).toHaveLength(0);
      } finally {
        release.resolve();
        f.fake.residents[0]?.finish();
        await cleared.promise;
        const accepted = heartbeats.length;
        await clock.advance(1100);
        expect(heartbeats).toHaveLength(accepted);
        terminalSpy.mockRestore();
        clock.restore();
        await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      }
      expect(integration.finalStatuses.at(-1)?.body.status).toBe('completed');
      expect(f.fake.residents[0]?.interrupts).toBe(0);
    }
  );

  it.each([5, 1_500])(
    'reserves a fresh heartbeat from Core acceptance with %i ms transit and spreads the recovery send gaps',
    async (transitMs) => {
      const clock = controlSchedulingTime();
      const integration = fakeIntegration();
      const fetch = integration.client.workerControlFetch;
      const live = observation();
      const sends: number[] = [];
      let launchAt = 0;
      let deadline = Infinity;
      let recovered = false;
      let expired = false;
      vi.spyOn(integration.client, 'workerControlFetch').mockImplementation(async (url, init) => {
        const body = JSON.parse(init.body);
        if (body.record?.event.data.status === 'turn.started') live.resolve();
        if (!url.endsWith('/heartbeat')) return fetch(url, init);
        if (body.sequence === 0) return fetch(url, init);
        const sentAt = performance.now();
        if (body.sequence === 1) launchAt = sentAt;
        else {
          sends.push(sentAt - launchAt);
          // Forwarding loses requests until 28 seconds after Core accepted the launch proof.
          if (sentAt < launchAt + transitMs + 28_000) return new Promise(() => {});
        }
        await delay(transitMs);
        if (performance.now() >= deadline) {
          expired = true;
          return {
            ok: false,
            status: 403,
            text: async () => JSON.stringify({ code: 'worker_control_lease_not_live' }),
          };
        }
        deadline = performance.now() + 30_000;
        if (body.sequence > 1) recovered = true;
        const response = await fetch(url, init);
        return {
          ...response,
          text: async () => {
            if (body.sequence === 1) await delay(6_000);
            return response.text();
          },
        };
      });
      const f = harnessFixture({ integration });
      const launchId = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
      const turnId = 'tu_00000000-0000-7e49-8268-e35715b55d0c';
      f.fake.script.push({ kind: 'hold' });
      try {
        await f.open(launchId);
        await f.start(launchId, turnId);
        await live.promise;
        await clock.advance(34_000);
        // The liveness owner renews only a new sequence accepted before the 30-second cutoff.
        expect(expired).toBe(false);
        expect(recovered).toBe(true);
        const outageSends = sends.filter((at) => at <= 28_000 + transitMs);
        expect(outageSends.at(-1)).toBeGreaterThanOrEqual(28_000 + transitMs);
        const afterLaunchBody = outageSends.filter((at) => at >= 6_000 + transitMs);
        expect(afterLaunchBody[0]).toBeLessThanOrEqual(6_000 + transitMs);
        expect(
          Math.max(...afterLaunchBody.slice(1).map((at, index) => at - afterLaunchBody[index]!))
        ).toBeLessThanOrEqual(5_501);
      } finally {
        f.fake.residents[0]?.finish();
        await clock.advance(11_000);
        await f.settle(launchId);
        clock.restore();
      }
    }
  );

  it.each([
    'late-replay',
    'lost-next',
    'bounded-response',
    'reordered-ack',
    'forwarding-restored',
    'finite-bodies',
    'late-refusal',
    'exact-next-reconnect',
    'negative-envelope',
    'malformed-json',
    ...[500, 3_000, 6_000, 9_000].flatMap((ackDelay) =>
      [20_000, 24_000, 26_000, 27_000, 27_500, 28_000].map(
        (recovery) => `sweep:${ackDelay}:${recovery}` as const
      )
    ),
  ] as const)(
    'keeps the lease through %s while tools and slow inference use the bridge',
    async (fault) => {
      const [, ackDelay, recovery] = fault.split(':').map(Number);
      const sweep =
        ackDelay !== undefined && recovery !== undefined ? { ackDelay, recovery } : null;
      const sweepSends: number[] = [];
      const lostAges: number[] = [];
      let launchAt = 0;
      let sweepLaunchSendAt: number | undefined;
      type TrackedExchange = {
        clientAborted: boolean;
        clientHeadersSettled: boolean;
        clientBodySettled: boolean;
        serverStreamSeen: boolean;
        serverArrived: boolean;
        serverSentHeaders: boolean;
        serverSentEnd: boolean;
        serverClosed: boolean;
      };
      const exchanges = new Map<string, TrackedExchange>();
      let nextExchangeId = 1;
      let activeTranscriptOps = 0;
      const waiters = new Set<() => void>();
      const notifyQuiescence = () => {
        for (const wake of [...waiters]) wake();
      };
      const hasInFlightIo = () => {
        if (activeTranscriptOps > 0) return true;
        for (const ex of exchanges.values()) {
          if (!ex.serverArrived && !ex.clientAborted) return true;
          if (ex.serverSentHeaders && !ex.clientHeadersSettled && !ex.clientAborted) return true;
          if (ex.serverSentEnd && !ex.clientBodySettled && !ex.clientAborted) return true;
          if (ex.clientAborted && ex.serverStreamSeen && !ex.serverClosed) return true;
        }
        return false;
      };
      const waitIdleOnce = () =>
        new Promise<void>((resolve) => {
          if (!hasInFlightIo()) {
            resolve();
            return;
          }
          const check = () => {
            if (!hasInFlightIo()) {
              waiters.delete(check);
              resolve();
            }
          };
          waiters.add(check);
        });
      const quiesce = async () => {
        for (;;) {
          await waitIdleOnce();
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (!hasInFlightIo()) return;
        }
      };
      let nowMs = 0;
      const epochBase = Date.UTC(2026, 11, 9, 0, 0, 0);
      let nextTimerId = 1;
      type TimerEntry = { id: number; dueAt: number; fire: () => void };
      const timers = new Map<number, TimerEntry>();
      const clock: WorkerClock & { advance(ms: number): Promise<void> } = {
        now: () => nowMs,
        epochMs: () => epochBase + nowMs,
        sleep: (ms, signal) =>
          new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
              return;
            }
            const id = nextTimerId++;
            const onAbort = () => {
              timers.delete(id);
              reject(
                signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
              );
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            timers.set(id, {
              id,
              dueAt: nowMs + Math.max(0, ms),
              fire: () => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
              },
            });
          }),
        advance: async (ms: number) => {
          const target = nowMs + ms;
          for (;;) {
            await quiesce();
            let earliest: TimerEntry | undefined;
            for (const entry of timers.values()) {
              if (
                entry.dueAt <= target &&
                (!earliest ||
                  entry.dueAt < earliest.dueAt ||
                  (entry.dueAt === earliest.dueAt && entry.id < earliest.id))
              ) {
                earliest = entry;
              }
            }
            if (!earliest) {
              nowMs = target;
              await quiesce();
              return;
            }
            nowMs = earliest.dueAt;
            if (timers.delete(earliest.id)) earliest.fire();
          }
        },
      };
      const trackTranscriptOp = <T>(work: Promise<T>): Promise<T> => {
        activeTranscriptOps += 1;
        return work.finally(() => {
          activeTranscriptOps -= 1;
          notifyQuiescence();
        });
      };
      const originalWriteEvent = WorkerTranscriptWriter.prototype.writeAndAppendEvent;
      const originalWriteTerminal = WorkerTranscriptWriter.prototype.writeTerminalOutcome;
      const originalWriteAssistant = WorkerTranscriptWriter.prototype.writeAssistantMessage;
      const transcriptSpies = [
        vi
          .spyOn(WorkerTranscriptWriter.prototype, 'writeAndAppendEvent')
          .mockImplementation(function (this: WorkerTranscriptWriter, ...args) {
            return trackTranscriptOp(originalWriteEvent.apply(this, args));
          }),
        vi
          .spyOn(WorkerTranscriptWriter.prototype, 'writeTerminalOutcome')
          .mockImplementation(function (this: WorkerTranscriptWriter, ...args) {
            return trackTranscriptOp(originalWriteTerminal.apply(this, args));
          }),
        vi
          .spyOn(WorkerTranscriptWriter.prototype, 'writeAssistantMessage')
          .mockImplementation(function (this: WorkerTranscriptWriter, ...args) {
            return trackTranscriptOp(originalWriteAssistant.apply(this, args));
          }),
      ];
      const listener = createListener();
      const wire = new SandboxIntegrationClient(listener, createHttpServer());
      const bridge = createBridgeServer();
      const integration = fakeIntegration();
      const f = harnessFixture({ clock, integration });
      const live = observation();
      const launchId = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
      const turnId = 'tu_00000000-0000-7e49-8268-e35715b55d0c';
      const tokens = f.startBody(launchId, turnId);
      const controlToken = tokens.workerControlToken;
      const inferenceToken = tokens.inferenceToken;
      const capabilityToken = tokens.capabilityToken;
      const accepted: Array<{ sequence: number; at: number }> = [];
      const expired: number[] = [];
      const incoming: number[] = [];
      const readAcks: number[] = [];
      const tools: number[] = [];
      const heartbeatStreams = new Set<ServerHttp2Stream>();
      let peakHeartbeatStreams = 0;
      const inferences: ServerHttp2Stream[] = [];
      let deadline = Infinity;
      let newest = -1;
      let adopted = false;
      const proofs: number[] = [];
      const openedAt = clock.now();
      const held = new Map<ServerHttp2Stream, () => void>();
      const resetAges: number[] = [];
      let stopping = false;
      const reconnect = fault === 'exact-next-reconnect';
      const badAck = fault === 'negative-envelope' || fault === 'malformed-json';
      const respondStream = (
        stream: ServerHttp2Stream,
        ex: TrackedExchange | undefined,
        headers: OutgoingHttpHeaders
      ) => {
        if (ex) ex.serverSentHeaders = true;
        stream.respond(headers);
        notifyQuiescence();
      };
      const endStream = (
        stream: ServerHttp2Stream,
        ex: TrackedExchange | undefined,
        body?: string
      ) => {
        if (ex) ex.serverSentEnd = true;
        if (body === undefined) stream.end();
        else stream.end(body);
        notifyQuiescence();
      };
      const finishAfter = (stream: ServerHttp2Stream, ms: number, finish: () => void) => {
        const startedAt = clock.now();
        if (stopping || ms === 0) {
          if (!stream.closed && !stream.destroyed) finish();
          return;
        }
        const cancelTimer = new AbortController();
        const deliver = () => {
          held.delete(stream);
          cancelTimer.abort();
          if (!stream.closed && !stream.destroyed) finish();
        };
        void clock.sleep(ms, cancelTimer.signal).then(deliver, () => undefined);
        held.set(stream, deliver);
        stream.once('close', () => {
          if (!held.delete(stream)) return;
          cancelTimer.abort();
          resetAges.push(clock.now() - startedAt);
        });
      };
      const send = (
        stream: ServerHttp2Stream,
        ex: TrackedExchange | undefined,
        status: number,
        body: object
      ) => {
        respondStream(stream, ex, { ':status': status });
        endStream(stream, ex, JSON.stringify(body));
      };
      let socket: ReturnType<typeof connect> | undefined;

      bridge.on('stream', (stream: ServerHttp2Stream, headers) => {
        stream.on('error', () => undefined);
        const exId =
          typeof headers['x-test-exchange-id'] === 'string'
            ? headers['x-test-exchange-id']
            : undefined;
        const ex = exId ? exchanges.get(exId) : undefined;
        if (ex) {
          ex.serverStreamSeen = true;
          stream.once('close', () => {
            ex.serverClosed = true;
            ex.serverArrived = true;
            notifyQuiescence();
          });
        }
        if (headers[':path'] === '/worker-control/heartbeat') {
          heartbeatStreams.add(stream);
          stream.once('close', () => heartbeatStreams.delete(stream));
          peakHeartbeatStreams = Math.max(
            peakHeartbeatStreams,
            [...heartbeatStreams].filter((active) => !active.closed).length
          );
        }
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.once('end', () => {
          try {
            if (headers[':path'] === '/inference/v1/responses') {
              stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
              stream.write('data: {"delta":"partial"}\n\n');
              inferences.push(stream);
              return;
            }
            if (headers[':path'] === '/capabilities/mcp/tool') {
              tools.push(JSON.parse(Buffer.concat(chunks).toString()).step);
            }
            const ack = { accepted: true, diagnostics: [], schemaVersion: 2 };
            if (headers[':path'] !== '/worker-control/heartbeat') {
              respondStream(stream, ex, { ':status': 200 });
              endStream(stream, ex, JSON.stringify(ack));
              return;
            }
            const { sequence, reconnectKey } = WorkerControlHeartbeatRequestSchema.parse(
              JSON.parse(Buffer.concat(chunks).toString())
            );
            const initialTwo = sequence === 2 && !incoming.includes(2);
            incoming.push(sequence);
            if (sweep && sequence > 1) {
              const sentAt = clock.now();
              const elapsed = sentAt - launchAt;
              sweepSends.push(elapsed);
              // Keep the reviewer’s lost requests open until their own I/O deadline.
              if (elapsed < sweep.recovery) {
                stream.once('close', () => lostAges.push(clock.now() - sentAt));
                return;
              }
            }
            if (reconnect && clock.now() >= 6_250 && !adopted) {
              if (!reconnectKey) {
                send(stream, ex, 503, { code: 'worker_control_reconnect_required' });
                return;
              }
              proofs.push(sequence);
              if (sequence !== newest + 1) {
                send(stream, ex, 409, { code: 'worker_control_sequence_stale' });
                return;
              }
              adopted = true;
            }
            if (reconnect && sequence >= 3 && !adopted) {
              finishAfter(stream, 2_100, () =>
                send(stream, ex, 503, { code: 'worker_control_unavailable' })
              );
              return;
            }
            const refuse = () => send(stream, ex, 403, { code: 'worker_control_lease_not_live' });
            if (fault === 'late-refusal' && sequence >= 2) {
              finishAfter(stream, 3_500, refuse);
              return;
            }
            if (fault === 'reordered-ack' && sequence >= 3) {
              refuse();
              return;
            }
            if (badAck && sequence >= 3) {
              respondStream(stream, ex, { ':status': 403 });
              finishAfter(stream, 900, () =>
                endStream(stream, ex, '{"code":"worker_control_lease_not_live"}')
              );
              return;
            }
            if (
              fault === 'lost-next' &&
              sequence === 2 &&
              incoming.filter((value) => value === 2).length <= 2
            )
              return;

            const decide = () => {
              if (clock.now() >= deadline) {
                expired.push(sequence);
                refuse();
                return;
              }
              const replay = accepted.some((point) => point.sequence === sequence);
              if (sequence < newest && !replay) {
                send(stream, ex, 409, { code: 'worker_control_sequence_stale' });
                return;
              }
              if (!replay) {
                newest = sequence;
                const at = sequence === 1 ? (sweepLaunchSendAt ?? clock.now()) : clock.now();
                if (sequence === 1) launchAt = at;
                deadline = at + 30_000;
                accepted.push({ sequence, at });
              }
              const envelope = { ...ack, nextExpectedSequence: newest + 1 };
              if (reconnect && sequence === 2) {
                finishAfter(stream, 3_500, () => send(stream, ex, 200, envelope));
                return;
              }
              respondStream(stream, ex, { ':status': 200 });
              const body = JSON.stringify(envelope);
              if (badAck && sequence === 2) {
                finishAfter(stream, 1_300, () =>
                  endStream(
                    stream,
                    ex,
                    fault === 'malformed-json'
                      ? '---'
                      : JSON.stringify({
                          ...envelope,
                          accepted: false,
                          nextExpectedSequence: sequence,
                        })
                  )
                );
                return;
              }
              if (fault === 'finite-bodies' && sequence >= 2) {
                finishAfter(stream, initialTwo ? 12_000 : 3_500, () => endStream(stream, ex, body));
                return;
              }
              if (sequence === 1) {
                if (sweep) {
                  const remaining = Math.max(0, launchAt + sweep.ackDelay - clock.now());
                  finishAfter(stream, remaining, () => endStream(stream, ex, body));
                  return;
                }
                if (fault === 'bounded-response' || fault === 'reordered-ack') {
                  const after = fault === 'reordered-ack' ? 1_500 : replay ? 9_600 : 10_100;
                  finishAfter(stream, after, () => endStream(stream, ex, body));
                  return;
                }
                if (fault === 'late-replay' || fault === 'lost-next') {
                  if (!replay) {
                    stream.write(body.slice(0, 12));
                    return;
                  }
                  // Every replay keeps the original lease deadline.
                  const after =
                    fault === 'late-replay' ? Math.max(0, deadline - clock.now() - 500) : 4_000;
                  finishAfter(stream, after, () => endStream(stream, ex, body));
                  return;
                }
              }
              endStream(stream, ex, body);
            };
            const forwardDelay =
              fault === 'forwarding-restored' && sequence >= 2 && clock.now() - openedAt < 35_000
                ? initialTwo
                  ? 12_000
                  : 3_500
                : 0;
            finishAfter(stream, forwardDelay, decide);
          } finally {
            if (ex) {
              ex.serverArrived = true;
              notifyQuiescence();
            }
          }
        });
      });
      listener.on('connection', (peer) => wire.accept(peer));
      vi.spyOn(integration.client, 'workerControlFetch').mockImplementation(async (path, init) => {
        if (
          sweep &&
          sweepLaunchSendAt === undefined &&
          path.endsWith('/heartbeat') &&
          JSON.parse(init.body).sequence === 1
        ) {
          sweepLaunchSendAt = clock.now();
        }
        const id = String(nextExchangeId++);
        const ex: TrackedExchange = {
          clientAborted: Boolean(init.signal?.aborted),
          clientHeadersSettled: false,
          clientBodySettled: false,
          serverStreamSeen: false,
          serverArrived: false,
          serverSentHeaders: false,
          serverSentEnd: false,
          serverClosed: false,
        };
        exchanges.set(id, ex);
        init.signal?.addEventListener(
          'abort',
          () => {
            ex.clientAborted = true;
            notifyQuiescence();
          },
          { once: true }
        );
        let result: Awaited<ReturnType<WorkerControlFetch>>;
        try {
          result = await wire.workerControlFetch(path, {
            ...init,
            headers: { ...init.headers, 'x-test-exchange-id': id },
          });
        } catch (error) {
          ex.clientHeadersSettled = true;
          ex.clientBodySettled = true;
          notifyQuiescence();
          throw error;
        }
        ex.clientHeadersSettled = true;
        if (path.endsWith('/events/append') && init.body.includes('turn.started')) live.resolve();
        if (!path.endsWith('/heartbeat')) {
          ex.clientBodySettled = true;
          notifyQuiescence();
          return result;
        }
        notifyQuiescence();
        return {
          ...result,
          text: async () => {
            try {
              const body = await result.text();
              if (result.status === 200) readAcks.push(JSON.parse(init.body).sequence);
              return body;
            } finally {
              ex.clientBodySettled = true;
              notifyQuiescence();
            }
          },
        };
      });
      const step = async (index: number) => {
        const tool = await wire.request('/capabilities/mcp/tool', {
          body: JSON.stringify({ step: index }),
          headers: { authorization: `Bearer ${capabilityToken}` },
          method: 'POST',
        });
        expect(tool.status).toBe(200);
        for await (const _chunk of tool.body) {
          // Consume the completed tool response before starting the next inference.
        }
        const inference = await wire.request('/inference/v1/responses', {
          headers: { authorization: `Bearer ${inferenceToken}` },
          method: 'POST',
        });
        return (async () => {
          let result = '';
          for await (const chunk of inference.body) result += chunk.toString();
          return result;
        })();
      };
      const advance = async (ms: number) => {
        await clock.advance(ms);
      };
      f.fake.script.push({ kind: 'hold' });
      try {
        listener.listen(0, '127.0.0.1');
        await once(listener, 'listening');
        socket = connect((listener.address() as AddressInfo).port, '127.0.0.1');
        bridge.emit('connection', socket);
        await wire.ready;
        wire.registerSessionLoopback(launchId, {
          capabilityCredential: credential('capability'),
          inferenceCredential: credential('inference'),
        });
        wire.bindTurnRouteTokens(launchId, { capabilityToken, controlToken, inferenceToken });
        await f.open(launchId);
        await f.start(launchId, turnId);
        await live.promise;

        const runStep = async (index: number, ms: number) => {
          const pending = step(index);
          await expect.poll(() => inferences.length, { interval: 10 }).toBe(index);
          await advance(ms);
          inferences[index - 1]?.end('data: [DONE]\n\n');
          await expect(pending).resolves.toContain('[DONE]');
        };
        if (sweep) {
          for (let index = 1; index <= 3; index += 1) await runStep(index, 13_000);
        } else if (fault === 'reordered-ack') {
          await runStep(1, 1_500);
          await runStep(2, 1_150);
          await runStep(3, 1_000);
        } else if (
          ['forwarding-restored', 'finite-bodies', 'late-refusal'].includes(fault) ||
          reconnect ||
          badAck
        ) {
          const stepMs =
            fault === 'finite-bodies'
              ? 110_000
              : fault === 'forwarding-restored'
                ? 15_000
                : fault === 'late-refusal'
                  ? 4_000
                  : 5_000;
          for (let stepIndex = 1; stepIndex <= 3; stepIndex += 1) await runStep(stepIndex, stepMs);
        } else {
          await runStep(1, 12_000);
          await runStep(2, 12_000);
          await runStep(3, fault === 'bounded-response' ? 24_000 : 15_000);
        }

        const nativeFailure = () => {
          const records = readFileSync(join(f.capturePath(turnId), 'events.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line).event);
          return records.find((event) => event.type === 'turn.failed')?.data.diagnostics?.native;
        };
        const terminalFailure = fault === 'reordered-ack' || fault === 'late-refusal' || badAck;
        if (sweep) {
          const firstRenewal = accepted.find(({ sequence }) => sequence > 1);
          const gap = firstRenewal ? firstRenewal.at - launchAt : null;
          const survived = gap !== null && gap < 30_000 && !nativeFailure() && expired.length === 0;
          console.info(
            'Heartbeat recovery sweep',
            JSON.stringify({ ...sweep, gap, survived, sweepSends })
          );
          expect(tools).toEqual([1, 2, 3]);
          expect(peakHeartbeatStreams).toBeLessThanOrEqual(2);
          expect(lostAges.length).toBeGreaterThan(0);
          expect(lostAges.every((age) => age >= 9_950)).toBe(true);
          expect(survived).toBe(true);
        } else if (terminalFailure) {
          const expectedFailure =
            fault === 'negative-envelope'
              ? 'worker_control_not_accepted'
              : fault === 'malformed-json'
                ? 'worker_control_invalid_response'
                : 'worker_control_lease_not_live';
          await expect.poll(nativeFailure).toContain(expectedFailure);
          if (fault === 'reordered-ack') {
            expect(readAcks).toEqual([0, 2, 1]);
            expect(nativeFailure()).toMatch(/lastSent=3@\S+ lastAck=2@/);
          }
        } else {
          expect(nativeFailure()).toBeUndefined();
          const launch = accepted.find(({ sequence }) => sequence === 1)!;
          const firstRenewal = accepted.find(({ sequence }) => sequence > 1);
          expect(firstRenewal, `lease refusals ${expired}`).toBeDefined();
          const gap = firstRenewal!.at - launch.at;
          expect(gap).toBeLessThan(fault === 'bounded-response' ? 24_000 : 30_000);
          if (fault === 'bounded-response')
            console.info(`Bounded response renewal gap: ${Math.round(gap)} ms`);
          if (fault === 'forwarding-restored' || fault === 'finite-bodies') {
            expect(deadline).toBeGreaterThan(clock.now());
            expect(readAcks.at(-1)).toBeGreaterThan(2);
            expect(resetAges).toHaveLength(1);
            expect(resetAges[0]).toBeGreaterThan(9_500);
            console.info(
              `${fault}: gap ${Math.round(gap)} ms, latest ACK ${readAcks.at(-1)}, exchange deadline ${Math.round(resetAges[0]!)} ms`
            );
          }
          if (reconnect) {
            expect(adopted).toBe(true);
            expect(proofs).toEqual([3]);
            expect(readAcks.at(-1)).toBeGreaterThan(3);
          }
          expect(expired).toEqual([]);
        }
        expect(tools).toEqual([1, 2, 3]);
        expect(peakHeartbeatStreams).toBeLessThanOrEqual(2);
      } finally {
        stopping = true;
        for (const release of [...held.values()]) release();
        for (const activeStream of [...heartbeatStreams]) {
          if (!activeStream.closed && !activeStream.destroyed) {
            activeStream.close(http2Constants.NGHTTP2_CANCEL);
          }
        }
        for (const inferenceStream of inferences) {
          if (!inferenceStream.closed && !inferenceStream.destroyed) inferenceStream.end();
        }
        try {
          f.fake.residents[0]?.finish();
        } catch {
          /* The failed Turn may already have stopped. */
        }
        await f.settle(launchId);
        for (const spy of transcriptSpies) spy.mockRestore();
        await wire.close();
        socket?.destroy();
        bridge.close();
      }
    },
    30_000
  );

  it('keeps lease heartbeats independent of an unanswered event through timeout and retry during quiet native work', async () => {
    const clock = controlSchedulingTime();
    const integration = fakeIntegration();
    const fetch = integration.client.workerControlFetch;
    const heartbeats: number[] = [];
    const attempts: string[] = [];
    const acceptedEvents: number[] = [];
    const acceptedRecords: unknown[] = [];
    const postCancellationEffects: string[] = [];
    const finalRequests: Array<{
      operation: string;
      schemaVersion: number;
      lineage: unknown;
      sequence: number;
      body: Record<string, unknown>;
    }> = [];
    const sealedAtFinal: string[] = [];
    let cancellationStarted = false;
    let lastAcceptedAt = Date.now();
    let retrySequence: number | undefined;
    let timeoutReason: unknown;
    const started = observation();
    const blocked = observation();
    const retried = observation();
    const cleared = observation();
    const clear = integration.client.clearTurnRouteTokens.bind(integration.client);
    vi.spyOn(integration.client, 'clearTurnRouteTokens').mockImplementation((id) => {
      clear(id);
      cleared.resolve();
    });
    vi.spyOn(integration.client, 'workerControlFetch').mockImplementation((async (url, init) => {
      const body = JSON.parse(init.body);
      if (cancellationStarted && !url.endsWith('/final-status')) {
        postCancellationEffects.push(url);
      }
      if (url.endsWith('/final-status')) {
        finalRequests.push(body);
        sealedAtFinal.push(
          readFileSync(
            join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'events.jsonl'),
            'utf8'
          )
        );
      }
      if (url.endsWith('/heartbeat')) {
        expect(Date.now() - lastAcceptedAt).toBeLessThan(2500);
        expect(body.sequence).toBe(heartbeats.length);
        heartbeats.push(body.sequence);
        lastAcceptedAt = Date.now();
      }
      if (url.endsWith('/events/append')) {
        const record = body.record;
        if (record.event.data.status === 'turn.started') started.resolve();
        if (retrySequence === undefined && record.event.data.status === 'running') {
          retrySequence = record.sequence;
          attempts.push(init.body);
          blocked.resolve();
          // No response is supplied, even under controlled time; only the real request deadline cancels it.
          await new Promise<never>((_resolve, reject) => {
            init.signal?.addEventListener(
              'abort',
              () => {
                timeoutReason = init.signal?.reason;
                reject(timeoutReason);
              },
              { once: true }
            );
          });
        }
        if (record.sequence === retrySequence) {
          attempts.push(init.body);
          retried.resolve();
        }
      }
      const response = await fetch(url, init);
      return {
        ...response,
        text: async () => {
          const text = await response.text();
          if (url.endsWith('/events/append')) {
            acceptedEvents.push(body.record.sequence);
            acceptedRecords.push(body.record);
          }
          return text;
        },
      };
    }) satisfies WorkerControlFetch);
    const f = harnessFixture({ integration });
    f.fake.script.push({ kind: 'hold' });
    try {
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      );
      await started.promise;
      await clock.advance(1000);
      await blocked.promise;
      const before = heartbeats.length;
      const earlierEvents = [...acceptedEvents];
      await clock.advance(3200);
      expect(heartbeats.length).toBeGreaterThanOrEqual(before + 3);
      expect(acceptedEvents).toEqual(earlierEvents);
      expect(attempts).toHaveLength(1);
      expect(integration.finalStatuses).toHaveLength(0);
      // Advance through the unchanged ten-second deadline and 250 ms immutable retry interval.
      await clock.advance(7050);
      await retried.promise;
      expect(timeoutReason).toMatchObject({ code: 'worker_control_request_timeout' });
      expect(heartbeats.length).toBeGreaterThanOrEqual(before + 9);
      expect(integration.finalStatuses).toHaveLength(0);
    } finally {
      // Also release the unanswered base-code counterfactual after its deciding assertion failed.
      await clock.advance(10_250);
      cancellationStarted = true;
      await f.send('turn.interrupt', {
        ...f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
        turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
        leaseId: 'lease-tu_00000000-0000-7e49-8268-e35715b55d0c',
        purpose: 'interrupt',
      });
      await cleared.promise;
      clock.restore();
      await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    }
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    const events = readFileSync(
      join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'events.jsonl'),
      'utf8'
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const ordinary = events.filter((record) => record.event.type !== 'turn.failed');
    // P11 cancellation seals ordinary admission. Queued local evidence cannot become accepted output during cleanup.
    expect(ordinary.slice(0, acceptedRecords.length)).toEqual(acceptedRecords);
    const unaccepted = ordinary.slice(acceptedRecords.length);
    expect(unaccepted.length).toBeGreaterThan(0);
    expect(unaccepted.every((record) => record.sequence > acceptedEvents.at(-1)!)).toBe(true);
    expect(unaccepted.some((record) => acceptedEvents.includes(record.sequence))).toBe(false);
    expect(postCancellationEffects).toEqual([]);
    expect(new Set(acceptedEvents).size).toBe(acceptedEvents.length);
    const terminal = events.at(-1)!;
    expect(events.filter((record) => record.event.type === 'turn.failed')).toEqual([terminal]);
    expect(terminal.event.data).toMatchObject({ status: 'interrupted', stopReason: 'aborted' });
    expect(terminal.sequence).toBe(ordinary.at(-1)!.sequence + 1);
    expect(terminal.event.data).toHaveProperty('diagnostics');
    expect(
      Object.values((terminal.event.data.diagnostics ?? {}) as Record<string, string>).some(
        (value) => /\bincomplete\b/i.test(value)
      )
    ).toBe(true);
    expect(finalRequests).toEqual([
      {
        operation: 'final_status',
        schemaVersion: 2,
        lineage: terminal.lineage,
        sequence: terminal.sequence,
        body: terminal.event.data,
      },
    ]);
    expect(integration.finalStatuses).toEqual(finalRequests);
    expect(sealedAtFinal).toEqual([
      readFileSync(
        join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'events.jsonl'),
        'utf8'
      ),
    ]);
  });

  it('stops lease heartbeats and retains their last send and ACK when authority is lost during drain', async () => {
    const clock = controlSchedulingTime();
    const integration = fakeIntegration();
    const fetch = integration.client.workerControlFetch;
    let heartbeatAttempts = 0;
    let authorityLost = false;
    const draining = observation();
    const release = observation();
    const cleared = observation();
    const clear = integration.client.clearTurnRouteTokens.bind(integration.client);
    vi.spyOn(integration.client, 'clearTurnRouteTokens').mockImplementation((id) => {
      clear(id);
      cleared.resolve();
    });
    vi.spyOn(integration.client, 'drainTurn').mockImplementation(async () => {
      draining.resolve();
      await release.promise;
      return 0;
    });
    vi.spyOn(integration.client, 'workerControlFetch').mockImplementation((async (url, init) => {
      if (url.endsWith('/heartbeat')) {
        heartbeatAttempts += 1;
        if (heartbeatAttempts === 3) authorityLost = true;
      }
      if (authorityLost)
        return {
          ok: false,
          status: 403,
          text: async () => JSON.stringify({ code: 'worker_control_lease_not_live' }),
        };
      return fetch(url, init);
    }) satisfies WorkerControlFetch);
    const f = harnessFixture({ integration });
    try {
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      );
      await draining.promise;
      await clock.advance(2000);
      expect(authorityLost).toBe(true);
      await cleared.promise;
      const stopped = heartbeatAttempts;
      await clock.advance(1100);
      expect(heartbeatAttempts).toBe(stopped);
      expect(integration.finalStatuses).toHaveLength(0);
      const events = readFileSync(
        join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'events.jsonl'),
        'utf8'
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(events.at(-1).event).toMatchObject({
        type: 'turn.failed',
        data: {
          status: 'failed',
          diagnostics: {
            native: expect.stringMatching(
              /Heartbeat lastSent=2@\d{4}-\d{2}-\d{2}T\S+Z lastAck=1@\d{4}-\d{2}-\d{2}T\S+Z\./
            ),
          },
        },
      });
      expect(
        events.slice(0, -1).every((record) => !JSON.stringify(record).includes('lastSent='))
      ).toBe(true);
    } finally {
      release.resolve();
      clock.restore();
      await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    }
  });

  it.each(['accepted', 'authority-lost'] as const)(
    'drains a delayed live event before failing-drain publication when delivery is %s',
    async (delivery) => {
      const clock = controlSchedulingTime();
      const integration = fakeIntegration();
      const fetch = integration.client.workerControlFetch;
      const draining = observation();
      const failDrain = observation();
      const eventEntered = observation();
      const releaseEvent = observation();
      const terminalWritten = observation();
      const cleared = observation();
      const acceptedEvents: number[] = [];
      const finalSequences: number[] = [];
      const publicationOrder: boolean[] = [];
      const heartbeats: number[] = [];
      let lastAcceptedAt = Date.now();
      let eventPending = false;
      const writeTerminal = WorkerTranscriptWriter.prototype.writeTerminalOutcome;
      const terminalSpy = vi
        .spyOn(WorkerTranscriptWriter.prototype, 'writeTerminalOutcome')
        .mockImplementation(async function (this: WorkerTranscriptWriter, input) {
          const record = await writeTerminal.call(this, input);
          terminalWritten.resolve();
          return record;
        });
      const clear = integration.client.clearTurnRouteTokens.bind(integration.client);
      vi.spyOn(integration.client, 'clearTurnRouteTokens').mockImplementation((id) => {
        clear(id);
        cleared.resolve();
      });
      vi.spyOn(integration.client, 'drainTurn').mockImplementation(async () => {
        draining.resolve();
        await failDrain.promise;
        throw new Error('Integration drain failed.');
      });
      vi.spyOn(integration.client, 'workerControlFetch').mockImplementation((async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith('/heartbeat')) {
          expect(Date.now() - lastAcceptedAt).toBeLessThan(2500);
          expect(body.sequence).toBe(heartbeats.length);
          heartbeats.push(body.sequence);
          lastAcceptedAt = Date.now();
        }
        if (url.endsWith('/events/append')) {
          if (body.record.event.data.status === 'running') {
            eventPending = true;
            eventEntered.resolve();
            await releaseEvent.promise;
            eventPending = false;
            if (delivery === 'authority-lost')
              return {
                ok: false,
                status: 403,
                text: async () => JSON.stringify({ code: 'worker_control_lease_not_live' }),
              };
          }
          acceptedEvents.push(body.record.sequence);
        }
        if (url.endsWith('/final-status')) {
          finalSequences.push(body.sequence);
          publicationOrder.push(
            !eventPending &&
              acceptedEvents.length === body.sequence &&
              acceptedEvents.every((sequence, index) => sequence === index)
          );
        }
        return fetch(url, init);
      }) satisfies WorkerControlFetch);
      const f = harnessFixture({ integration });
      try {
        await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        );
        await draining.promise;
        await clock.advance(1000);
        await eventEntered.promise;
        failDrain.resolve();
        await terminalWritten.promise;
        await clock.advance(0);
        expect(eventPending).toBe(true);
        expect(finalSequences).toHaveLength(0);
        expect(integration.calls).not.toContain(
          'clear:launch_00000000-0000-75b0-a387-3019b80ed6d1'
        );
        const before = heartbeats.length;
        await clock.advance(3200);
        expect(heartbeats.length).toBeGreaterThanOrEqual(before + 3);
        expect(finalSequences).toHaveLength(0);
      } finally {
        failDrain.resolve();
        releaseEvent.resolve();
        await cleared.promise;
        terminalSpy.mockRestore();
        clock.restore();
        await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      }
      const terminal = readFileSync(
        join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'events.jsonl'),
        'utf8'
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .at(-1);
      expect(terminal.event).toMatchObject({
        type: 'turn.failed',
        data: { status: 'failed', diagnostics: { native: 'Integration drain failed.' } },
      });
      expect(finalSequences).toEqual(delivery === 'accepted' ? [terminal.sequence] : []);
      expect(publicationOrder).toEqual(delivery === 'accepted' ? [true] : []);
    }
  );

  it.each(['readiness', 'heartbeat', 'final-status'] as const)(
    'joins the unsettled %s request before clearing Turn routes',
    async (kind) => {
      const clock = controlSchedulingTime();
      const integration = fakeIntegration();
      const fetch = integration.client.workerControlFetch;
      const started = observation();
      const eventEntered = observation();
      const rejectEvent = observation();
      const requestEntered = observation();
      const requestAborted = observation();
      const releaseJoin = observation();
      const terminalWritten = observation();
      const cleared = observation();
      let heartbeatCalls = 0;
      let requestSettled = false;
      let terminalStarted = false;
      const recordHeartbeat = WorkerControlClient.prototype.recordHeartbeat;
      const recordFinalStatus = WorkerControlClient.prototype.recordFinalStatus;
      const heartbeatSpy = vi
        .spyOn(WorkerControlClient.prototype, 'recordHeartbeat')
        .mockImplementation(async function (this: WorkerControlClient, input, signal) {
          const joining = kind === 'readiness';
          try {
            return await recordHeartbeat.call(this, input, signal);
          } finally {
            if (joining) {
              requestAborted.resolve();
              await releaseJoin.promise;
              requestSettled = true;
            }
          }
        });
      const heartbeatTick = WorkerControlClient.prototype[controlClient.workerHeartbeatTick];
      const tickSpy = vi
        .spyOn(WorkerControlClient.prototype, controlClient.workerHeartbeatTick)
        .mockImplementation(async function (
          this: WorkerControlClient,
          signal,
          stopScheduling,
          onSend
        ) {
          const joining = kind === 'heartbeat' && ++heartbeatCalls === 2;
          try {
            return await heartbeatTick.call(this, signal, stopScheduling, onSend);
          } finally {
            if (joining) {
              requestAborted.resolve();
              await releaseJoin.promise;
              requestSettled = true;
            }
          }
        });
      const finalSpy = vi
        .spyOn(WorkerControlClient.prototype, 'recordFinalStatus')
        .mockImplementation(async function (this: WorkerControlClient, input, signal) {
          try {
            return await recordFinalStatus.call(this, input, signal);
          } finally {
            if (kind === 'final-status') {
              requestAborted.resolve();
              await releaseJoin.promise;
              requestSettled = true;
            }
          }
        });
      const writeTerminal = WorkerTranscriptWriter.prototype.writeTerminalOutcome;
      const terminalSpy = vi
        .spyOn(WorkerTranscriptWriter.prototype, 'writeTerminalOutcome')
        .mockImplementation(async function (this: WorkerTranscriptWriter, input) {
          terminalStarted = true;
          const record = await writeTerminal.call(this, input);
          terminalWritten.resolve();
          return record;
        });
      const clear = integration.client.clearTurnRouteTokens.bind(integration.client);
      vi.spyOn(integration.client, 'clearTurnRouteTokens').mockImplementation((id) => {
        clear(id);
        cleared.resolve();
      });
      vi.spyOn(integration.client, 'workerControlFetch').mockImplementation((async (url, init) => {
        const body = JSON.parse(init.body);
        if (body.record?.event.data.status === 'turn.started') started.resolve();
        if (kind === 'heartbeat' && body.record?.event.data.status === 'running') {
          eventEntered.resolve();
          await rejectEvent.promise;
          return {
            ok: false,
            status: 403,
            text: async () => JSON.stringify({ code: 'worker_control_lease_not_live' }),
          };
        }
        if (kind === 'final-status' && url.endsWith('/final-status')) {
          requestEntered.resolve();
          return {
            ok: false,
            status: 403,
            text: async () => JSON.stringify({ code: 'worker_control_lease_not_live' }),
          };
        }
        if (
          (kind === 'readiness' && url.endsWith('/heartbeat') && body.sequence === 0) ||
          (kind === 'heartbeat' && url.endsWith('/heartbeat') && body.sequence === 2)
        ) {
          requestEntered.resolve();
          return new Promise<never>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return fetch(url, init);
      }) satisfies WorkerControlFetch);
      const f = harnessFixture({ integration });
      if (kind === 'heartbeat') f.fake.script.push({ kind: 'hold' });
      let start: ReturnType<typeof f.start> | undefined;
      try {
        await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
        start = f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        );
        if (kind === 'readiness') {
          await requestEntered.promise;
          await clock.advance(10_000);
        } else if (kind === 'heartbeat') {
          await start;
          await started.promise;
          await clock.advance(1000);
          await eventEntered.promise;
          await clock.advance(1000);
          await requestEntered.promise;
          rejectEvent.resolve();
        } else {
          await start;
          await started.promise;
          await requestEntered.promise;
          await clock.advance(1000);
        }
        await requestAborted.promise;
        await clock.advance(0);
        if (kind === 'readiness') expect(terminalStarted).toBe(false);
        else {
          await terminalWritten.promise;
          await clock.advance(0);
        }
        expect(requestSettled).toBe(false);
        expect(integration.calls).not.toContain(
          'clear:launch_00000000-0000-75b0-a387-3019b80ed6d1'
        );
      } finally {
        rejectEvent.resolve();
        releaseJoin.resolve();
        await cleared.promise;
        await start;
        heartbeatSpy.mockRestore();
        tickSpy.mockRestore();
        finalSpy.mockRestore();
        terminalSpy.mockRestore();
        clock.restore();
        await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      }
      expect(requestSettled).toBe(true);
    }
  );

  it('does not cancel live heartbeat append during the successful Turn barrier', async () => {
    const clock = controlSchedulingTime();
    const integration = fakeIntegration();
    const fetch = integration.client.workerControlFetch;
    const acceptedSequences: number[] = [];
    const drainEntered = observation();
    const drainRelease = observation();
    const runningHeartbeatEntered = observation();
    const runningHeartbeatRelease = observation();
    let runningHeartbeats = 0;
    vi.spyOn(integration.client, 'workerControlFetch').mockImplementation((async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith('/events/append')) {
        const record = body.record;
        // Force a heartbeat written during drain to outlive the drain's completion while honoring request abort.
        if (record.event.data.status === 'running') {
          runningHeartbeats += 1;
          runningHeartbeatEntered.resolve();
          await new Promise<void>((resolve, reject) => {
            if (init.signal?.aborted) {
              reject(init.signal.reason);
              return;
            }
            const onAbort = () => reject(init.signal?.reason);
            init.signal?.addEventListener('abort', onAbort, { once: true });
            void runningHeartbeatRelease.promise.then(() => {
              init.signal?.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }
        acceptedSequences.push(record.sequence);
      }
      return fetch(url, init);
    }) satisfies WorkerControlFetch);
    vi.spyOn(integration.client, 'drainTurn').mockImplementation(async () => {
      drainEntered.resolve();
      await drainRelease.promise;
      return 0;
    });
    const f = harnessFixture({ integration });
    try {
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      expect(
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        )
      ).toMatchObject({ disposition: 'succeeded' });
      await drainEntered.promise;
      await clock.advance(1_100);
      await runningHeartbeatEntered.promise;
      drainRelease.resolve();
      await clock.advance(0);
      runningHeartbeatRelease.resolve();
      await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    } finally {
      drainRelease.resolve();
      runningHeartbeatRelease.resolve();
      clock.restore();
    }
    const events = readFileSync(
      join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'events.jsonl'),
      'utf8'
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(runningHeartbeats).toBeGreaterThanOrEqual(1);
    expect(integration.finalStatuses.at(-1)?.body.status).toBe('completed');
    expect(
      events
        .filter((record) => record.event.type !== 'turn.completed')
        .map((record) => record.sequence)
    ).toEqual(acceptedSequences);
  });

  it('keeps a Turn whose native stop was not proved and fences its binding', async () => {
    const f = harnessFixture({ integration: fakeIntegration({ readyAppendStatus: 409 }) });
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.fake.script.push({ kind: 'stuck' });
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    ).toMatchObject({ disposition: 'succeeded' });
    await vi.waitFor(async () => {
      expect(
        await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
      ).toMatchObject({
        body: { cleanupState: 'unknown', state: 'failed' },
      });
    });
    expect(f.fake.residents[0]?.interrupts).toBe(1);
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      )
    ).toEqual(
      expect.objectContaining({ body: { reasonCode: 'conflict' }, disposition: 'refused' })
    );
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toEqual(
      expect.objectContaining({ body: { reasonCode: 'cleanup_required' }, disposition: 'refused' })
    );
    expect(await f.send('harness.drain', {})).toMatchObject({
      body: { activeTurns: 1, openSessions: 1, state: 'draining' },
    });
    expect(f.fake.residents[0]?.turns).toHaveLength(1);
  });

  it.each([false, true])('handles rejected settlement with stop proof %s', async (stopProved) => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.fake.script.push({ kind: 'reject-settlement', stopProved });
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    ).toMatchObject({ disposition: 'succeeded' });
    await vi.waitFor(() => expect(f.fake.residents[0]?.interrupts).toBe(1));
    // Interrupt invocation precedes asynchronous input cleanup; await the owned outcome.
    await vi.waitFor(async () => {
      expect(
        await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
      ).toMatchObject({
        body: stopProved
          ? { cleanupState: 'clean', state: 'open' }
          : { cleanupState: 'unknown', state: 'failed' },
      });
    });
    expect(
      f.integration.finalStatuses.find(
        (status) => status.lineage.turnId === 'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    ).toMatchObject({
      body: { status: 'failed', diagnostics: { native: 'native settlement unproved' } },
    });
    expect(await f.send('harness.drain', {})).toMatchObject({
      body: { activeTurns: stopProved ? 0 : 1, openSessions: 1 },
    });
    if (!stopProved) {
      expect(
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
        )
      ).toMatchObject({ disposition: 'refused' });
      expect(
        await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
      ).toMatchObject({
        body: { reasonCode: 'cleanup_required' },
        disposition: 'refused',
      });
    }
  });

  it.each(['completed', 'failed'] as const)(
    'keeps native %s when interrupt races settlement',
    async (status) => {
      const f = harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) });
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      f.fake.script.push({ kind: 'interrupt-race', status });
      expect(
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        )
      ).toMatchObject({ disposition: 'succeeded' });
      expect(
        await f.send('turn.interrupt', {
          ...f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
          leaseId: 'lease-tu_00000000-0000-7e49-8268-e35715b55d0c',
          purpose: 'interrupt',
          turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
        })
      ).toMatchObject({ disposition: 'succeeded' });
      expect(f.integration.finalStatuses.at(-1)).toMatchObject({ body: { status } });
    }
  );

  it('refuses an interrupt whose native stop was not proved', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.fake.script.push({ kind: 'stuck' });
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    expect(
      await f.send('turn.interrupt', {
        ...f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
        leaseId: 'lease-tu_00000000-0000-7e49-8268-e35715b55d0c',
        purpose: 'interrupt',
        turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
      })
    ).toEqual(
      expect.objectContaining({ body: { reasonCode: 'cleanup_required' }, disposition: 'refused' })
    );
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { cleanupState: 'unknown', state: 'failed' },
    });
    expect(await f.send('harness.drain', {})).toMatchObject({ body: { activeTurns: 1 } });
  });

  it('keeps one current binding per Thread across Harness instances and fixes the adapter', async () => {
    const one = harnessFixture({ extraAdapters: { other: fakeAdapter().adapter } });
    const two = harnessFixture({ root: one.root });
    expect(await one.open('launch_00000000-0000-75b0-a387-3019b80ed6d1')).toMatchObject({
      disposition: 'succeeded',
    });
    expect(await two.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3')).toEqual(
      expect.objectContaining({ body: { reasonCode: 'conflict' }, disposition: 'refused' })
    );
    expect(
      await one.open('launch_00000000-0000-75b0-a387-3019b80ed6d1', {
        threadId: 'th_00000000-0000-779e-b7fd-63d275d430ba',
      })
    ).toEqual(
      expect.objectContaining({ body: { reasonCode: 'conflict' }, disposition: 'refused' })
    );
    expect(
      await one.send('session.open', {
        bindingCompatibilityKey: DIGEST,
        adapterId: 'other',
        launchId: 'launch_00000000-0000-7c0f-8cd6-40b7b6b21d7a',
        harnessHandleId: 'binding-as-x',
        capabilityLoopbackCredential: credential('cx'),
        effectiveSetupGeneration: 1,
        inferenceLoopbackCredential: credential('ix'),
        openAllowanceMs: 60_000,
        resume: null,
        threadId: 'th_00000000-0000-76d0-bc98-c9196d069bf7',
        workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
      })
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'unsupported' } }));
    expect(
      await one.open('as.dotted', { threadId: 'th_00000000-0000-7b13-a4f5-571fcecd2dda' })
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'unsupported' } }));
    await one.send('session.close', one.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'));
    expect(await two.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3')).toMatchObject({
      disposition: 'succeeded',
    });
    await two.send('session.close', two.selector('launch_00000000-0000-7f1d-8ec1-f695d6b796c3'));
  });

  it('keeps a binding whose runtime created a ready handle at open after a failed first Turn', async () => {
    const f = harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) });
    const digest = sha256('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1')).toMatchObject({
      body: { nativeHandleDigest: digest, nativeHandleState: 'ready', state: 'open' },
    });
    f.fake.script.push({ kind: 'fail' });
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    ).toMatchObject({ disposition: 'succeeded' });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { nativeHandleDigest: digest, nativeHandleState: 'ready', state: 'open' },
    });
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      )
    ).toMatchObject({ disposition: 'succeeded' });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'));
  });

  it('fences a binding whose first Turn did not complete', async () => {
    for (const outcome of ['fail', 'interrupt'] as const) {
      const f = harnessFixture();
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      if (outcome === 'interrupt') {
        f.fake.script.push({ kind: 'hold' });
        expect(
          await f.start(
            'launch_00000000-0000-75b0-a387-3019b80ed6d1',
            'tu_00000000-0000-7e49-8268-e35715b55d0c'
          )
        ).toMatchObject({ disposition: 'succeeded' });
        expect(
          await f.send('turn.interrupt', {
            ...f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
            leaseId: 'lease-tu_00000000-0000-7e49-8268-e35715b55d0c',
            purpose: 'interrupt',
            turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
          })
        ).toMatchObject({ body: { state: 'interrupted' }, disposition: 'succeeded' });
      } else {
        f.fake.script.push({ kind: outcome });
        const started = await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        );
        expect(started.disposition).toBe('succeeded');
        await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      }
      expect(
        await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
      ).toMatchObject({
        body: { nativeHandleDigest: null, nativeHandleState: 'pending' },
      });
      expect(
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
        ),
        outcome
      ).toEqual(
        expect.objectContaining({ body: { reasonCode: 'conflict' }, disposition: 'refused' })
      );
      expect(existsSync(f.referencePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'))).toBe(
        false
      );
      expect(
        await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
      ).toMatchObject({
        disposition: 'succeeded',
      });
    }
  });

  it('does not copy adapter diagnostics into a refusal', async () => {
    const f = harnessFixture();
    const sessionId = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
    await f.open(sessionId);
    f.fake.script.push({
      kind: 'reject',
      error: Object.assign(new Error('private cause'), {
        diagnostics: [
          {
            code: 'native_config_collision',
            message:
              'Warning: an authored MCP entry conflicts with a protected OpenKit id. Rename the authored entry before retrying this Turn.',
          },
        ],
      }),
    });
    const result = await f.start(sessionId, 'tu_00000000-0000-7e49-8268-e35715b55d0c');
    expect(result.disposition).toBe('refused');
    expect(result.body.reasonCode).toBe('dependency_failed');
    expect(result.body).not.toHaveProperty('diagnostics');
    await f.send('session.close', f.selector(sessionId));
  });

  it('names the required MCP entry of the person that did not connect, without its address', async () => {
    const f = harnessFixture({ adapterId: 'codex' });
    const sessionId = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
    const turnId = 'tu_00000000-0000-7e49-8268-e35715b55d0c';
    const adapter = createCodexResidentAdapter({ binaryPath: codexBinary() });
    vi.spyOn(f.fake.adapter, 'openSession').mockImplementation((input) => {
      writeFileSync(
        join(input.stateRoot, 'config.toml'),
        '[mcp_servers.healthy]\nenabled = false\ncommand = "PRIVATEVALUE"\n[mcp_servers.mine]\nurl = "http://127.0.0.1:9/PRIVATEVALUE"\nrequired = true\n'
      );
      return adapter.openSession(input);
    });
    expect(await f.open(sessionId)).toMatchObject({ disposition: 'succeeded' });
    f.writePackage(sessionId, turnId, { mcpIds: ['openkit-work'] });
    const receipt = await f.send('turn.start', f.startBody(sessionId, turnId));
    expect(receipt).toMatchObject({
      disposition: 'refused',
      body: {
        reasonCode: 'dependency_failed',
        nativeConfiguration: { entry: 'mine', problem: 'required_not_connected' },
      },
    });
    const final = f.integration.finalStatuses.at(-1);
    expect(final?.body.diagnostics?.native).toBe(
      'Codex did not start the Thread, because a required MCP entry of its configuration did not connect: "mine".'
    );
    expect(JSON.stringify([receipt, f.integration.finalStatuses])).not.toContain('PRIVATEVALUE');
    await f.send('session.close', f.selector(sessionId));
  }, 60_000);

  it.each([
    ['command_and_url', 'command = "/bin/true"\nurl = "http://127.0.0.1:9/PRIVATEVALUE"\n'],
    ['no_command_or_url', 'startup_timeout_sec = 5\n'],
    ['wrong_field_type', 'command = "/bin/true"\nargs = "PRIVATEVALUE"\n'],
    ['unsupported_field', 'url = "http://127.0.0.1:9/x"\nbearer_token = "PRIVATEVALUE"\n'],
    ['invalid', 'command = "/bin/true"\ndefault_tools_approval_mode = "PRIVATEVALUE"\n'],
    ['invalid', 'command = "PRIVATEVALUE\n', null],
  ])(
    'names the MCP entry of the person that Codex finds invalid, without its values: %s, %s',
    async (problem, fields, entry: string | null = 'mine') => {
      const f = harnessFixture({ adapterId: 'codex' });
      const adapter = createCodexResidentAdapter({ binaryPath: codexBinary() });
      vi.spyOn(f.fake.adapter, 'openSession').mockImplementation((input) => {
        writeFileSync(join(input.stateRoot, 'config.toml'), `[mcp_servers.mine]\n${fields}`);
        return adapter.openSession(input);
      });
      const receipt = await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      expect(receipt).toMatchObject({ disposition: 'refused' });
      expect(receipt.body).toEqual({
        reasonCode: 'dependency_failed',
        nativeConfiguration: { entry, problem },
      });
    },
    60_000
  );

  it('refuses damaged or unsupported Skill supply and names the Skill before native work', async () => {
    const f = harnessFixture();
    const badLaunch = 'launch_00000000-0000-75b0-a387-3019b80ed701';
    f.writePackage(badLaunch, 'initial', {
      skills: [
        {
          id: 'house-rules',
          materialization: { kind: 'remote-url', targetPath: 'https://example.invalid/skill' },
        },
      ],
    });
    const unsupported = await f.open(badLaunch);
    expect(unsupported).toMatchObject({
      disposition: 'refused',
      body: {
        reasonCode: 'dependency_failed',
        skillSupply: { entry: 'house-rules', problem: 'unsupported_entry' },
      },
    });
    expect(f.fake.residents).toHaveLength(0);

    const loadFailLaunch = 'launch_00000000-0000-75b0-a387-3019b80ed702';
    const turnId = 'tu_00000000-0000-7e49-8268-e35715b55702';
    const skillDir = join(f.sandboxRoot, 'sessions', loadFailLaunch, 'supply', 'inputs', 'bad-pi');
    mkdirSync(skillDir, { recursive: true });
    const markdown = Buffer.from('---\nname: bad-pi\n---\nMissing description.\n');
    writeFileSync(join(skillDir, 'SKILL.md'), markdown, { mode: 0o600 });
    const digest = hashOpenKitTreeEntries([{ path: 'SKILL.md', kind: 1, content: markdown }]);
    const skillEntry = {
      id: 'bad-pi',
      digestFormat: 'openkit-tree-v1',
      integrity: { sha256: digest },
      materialization: { kind: 'filesystem-copy', targetPath: skillDir },
    };
    f.writePackage(loadFailLaunch, turnId, { skills: [skillEntry] });
    expect(await f.open(loadFailLaunch)).toMatchObject({ disposition: 'succeeded' });
    f.fake.script.push({
      kind: 'reject',
      error: Object.assign(new Error('Pi host could not load Skill bad-pi.'), {
        skillSupply: { entry: 'bad-pi', problem: 'runtime_load_failed' },
      }),
    });
    const refusedTurn = await f.send('turn.start', f.startBody(loadFailLaunch, turnId));
    expect(refusedTurn).toMatchObject({
      disposition: 'refused',
      body: {
        reasonCode: 'dependency_failed',
        skillSupply: { entry: 'bad-pi', problem: 'runtime_load_failed' },
      },
    });
    await f.send('session.close', f.selector(loadFailLaunch));
  });

  it('removes a Worker Skill supply on Sandbox reuse without touching a sibling Worker or person files', async () => {
    const f = harnessFixture();
    const threadA = 'th_00000000-0000-730e-88b8-d76794f39a10';
    const threadB = 'th_00000000-0000-730e-88b8-d76794f39a20';
    const launchA1 = 'launch_00000000-0000-75b0-a387-3019b80ed711';
    const launchA2 = 'launch_00000000-0000-75b0-a387-3019b80ed712';
    const launchB = 'launch_00000000-0000-75b0-a387-3019b80ed721';
    const turnA1 = 'tu_00000000-0000-7e49-8268-e35715b55711';
    const turnA2 = 'tu_00000000-0000-7e49-8268-e35715b55712';
    const turnB = 'tu_00000000-0000-7e49-8268-e35715b55721';

    const makeSkill = (launchId: string, id: string, rule: string) => {
      const targetPath = join(f.sandboxRoot, 'sessions', launchId, 'supply', 'inputs', id);
      mkdirSync(targetPath, { recursive: true });
      const markdown = Buffer.from(`---\nname: ${id}\ndescription: ${rule}\n---\n${rule}\n`);
      writeFileSync(join(targetPath, 'SKILL.md'), markdown, { mode: 0o600 });
      return {
        targetPath,
        entry: {
          id,
          digestFormat: 'openkit-tree-v1',
          integrity: {
            sha256: hashOpenKitTreeEntries([{ path: 'SKILL.md', kind: 1, content: markdown }]),
          },
          materialization: { kind: 'filesystem-copy', targetPath },
        },
      };
    };

    const skillA = makeSkill(launchA1, 'skill-a', 'Worker A rule');
    const skillB = makeSkill(launchB, 'skill-b', 'Worker B rule');
    const personFile = join(f.sandboxRoot, 'worktrees', launchA1, 'person-notes.txt');
    mkdirSync(join(f.sandboxRoot, 'worktrees', launchA1), { recursive: true });
    writeFileSync(personFile, 'Keep this file intact.');
    const nativePersonalSkill = join(
      f.nativeRoot,
      threadA,
      ADAPTER,
      'native',
      'skills',
      'personal',
      'SKILL.md'
    );
    mkdirSync(join(f.nativeRoot, threadA, ADAPTER, 'native', 'skills', 'personal'), {
      recursive: true,
    });
    writeFileSync(nativePersonalSkill, 'Personal native skill.');

    f.writePackage(launchA1, turnA1, { threadId: threadA, skills: [skillA.entry] });
    f.writePackage(launchB, turnB, { threadId: threadB, skills: [skillB.entry] });
    expect(await f.open(launchA1, { threadId: threadA })).toMatchObject({
      disposition: 'succeeded',
    });
    expect(await f.open(launchB, { threadId: threadB })).toMatchObject({
      disposition: 'succeeded',
    });
    f.fake.script.push({ kind: 'hold' }, { kind: 'complete' });
    expect(
      await f.send('turn.start', { ...f.startBody(launchB, turnB), threadId: threadB })
    ).toMatchObject({ disposition: 'succeeded' });
    expect(
      await f.send('turn.start', { ...f.startBody(launchA1, turnA1), threadId: threadA })
    ).toMatchObject({ disposition: 'succeeded' });
    await vi.waitFor(() =>
      expect(f.integration.finalStatuses.some((entry) => entry.lineage.turnId === turnA1)).toBe(
        true
      )
    );
    expect(await f.send('session.close', f.selector(launchA1))).toMatchObject({
      disposition: 'succeeded',
    });

    // Worker A's removed Skill is gone on reuse, while sibling Worker B and the person's files stay untouched.
    expect(existsSync(skillA.targetPath)).toBe(false);
    expect(readFileSync(join(skillB.targetPath, 'SKILL.md'), 'utf8')).toContain('Worker B rule');
    expect(readFileSync(personFile, 'utf8')).toBe('Keep this file intact.');
    expect(readFileSync(nativePersonalSkill, 'utf8')).toBe('Personal native skill.');

    f.writePackage(launchA2, turnA2, { threadId: threadA, skills: [] });
    expect(await f.open(launchA2, { threadId: threadA })).toMatchObject({
      disposition: 'succeeded',
    });
    expect(
      await f.send('turn.start', { ...f.startBody(launchA2, turnA2), threadId: threadA })
    ).toMatchObject({ disposition: 'succeeded' });
    expect(f.fake.residents.at(-1)?.turns.at(-1)?.skillTargetPaths).toEqual([]);
    expect(readFileSync(join(skillB.targetPath, 'SKILL.md'), 'utf8')).toContain('Worker B rule');
    expect(readFileSync(personFile, 'utf8')).toBe('Keep this file intact.');
    expect(readFileSync(nativePersonalSkill, 'utf8')).toBe('Personal native skill.');

    f.fake.residents[1]?.finish();
    await vi.waitFor(() =>
      expect(f.integration.finalStatuses.some((entry) => entry.lineage.turnId === turnB)).toBe(true)
    );
    await f.send('session.close', f.selector(launchB));
    await f.send('session.close', f.selector(launchA2));
  });

  it('keeps a pending binding non-reusable after a refused first native Turn', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.fake.script.push({ kind: 'reject' });
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    ).toMatchObject({
      body: {
        reasonCode: 'dependency_failed',
        startupFailure: { reason: 'failed', stage: 'native_spawn' },
      },
      disposition: 'refused',
    });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: {
        childState: 'running',
        cleanupState: 'clean',
        nativeHandleState: 'pending',
        nativeHandleDigest: null,
        state: 'open',
      },
    });
    expect(f.fake.residents[0]?.turns).toHaveLength(0);
    expect(
      f.integration.finalStatuses.find(
        (status) => status.lineage.turnId === 'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    ).toMatchObject({ body: { status: 'failed' } });
    expect(f.integration.calls).toContain('clear:launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(existsSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'))).toBe(false);
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      )
    ).toMatchObject({
      body: { reasonCode: 'conflict' },
      disposition: 'refused',
    });
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { state: 'closed', privateState: 'absent' },
      disposition: 'succeeded',
    });
    expect(await f.send('harness.drain', {})).toMatchObject({
      body: { activeTurns: 0, openSessions: 0 },
    });
  });

  it('retains a bounded redacted first-Turn refusal cause in final-status diagnostics', async () => {
    const f = harnessFixture();
    const runtimeSecret = 'private-vault-value';
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1', {
      runtimeEnvironment: { FIXTURE_SECRET: runtimeSecret },
    });
    const secrets = [
      runtimeSecret,
      credential('inference-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      credential('capability-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      credential('control-token-tu_00000000-0000-7e49-8268-e35715b55d0c'),
      credential('inference-token-tu_00000000-0000-7e49-8268-e35715b55d0c'),
      credential('capability-token-tu_00000000-0000-7e49-8268-e35715b55d0c'),
    ];
    const prefix = `Codex setup rejected: ${secrets.join(' ')} Authorization: Bearer unknown-bearer api_key=unknown-key ghp_unknown`;
    f.fake.script.push({ kind: 'reject', error: new Error(`${prefix} ${'界'.repeat(20_000)}`) });
    const result = await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c',
      { runtimeEnvNames: ['FIXTURE_SECRET'] }
    );
    expect(result).toMatchObject({
      body: {
        reasonCode: 'dependency_failed',
        startupFailure: { stage: 'native_spawn', reason: 'failed' },
      },
      disposition: 'refused',
    });
    expect(Object.keys(result.body).sort()).toEqual(['reasonCode', 'startupFailure']);
    expect(result.body.startupFailure).toEqual({ stage: 'native_spawn', reason: 'failed' });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    const final = f.integration.finalStatuses.find(
      (status) => status.lineage.turnId === 'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    expect(final).toMatchObject({
      body: {
        status: 'failed',
        diagnostics: { native: expect.stringContaining('Codex setup rejected:') },
      },
    });
    const diagnostic = final?.body.diagnostics?.native ?? '';
    expect(diagnostic.length).toBeLessThanOrEqual(1000);
    expect(Buffer.byteLength(diagnostic, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    for (const secret of [...secrets, 'unknown-bearer', 'unknown-key', 'ghp_unknown']) {
      expect(JSON.stringify(final)).not.toContain(secret);
      expect(
        readFileSync(
          join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'events.jsonl'),
          'utf8'
        )
      ).not.toContain(secret);
    }
    expect(diagnostic).toContain('[redacted]');
    await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'));
  });

  it('keeps an established binding usable and resumable after a refused later native Turn', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7f5a-8ae5-f5fe10d8fa6b'
      )
    ).toMatchObject({ disposition: 'succeeded' });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    const digest = sha256('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
    const before = f.fake.residents[0]?.turns.length ?? 0;
    f.fake.script.push({ kind: 'reject' });
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7eb4-95e8-3f9483ed62e1'
      )
    ).toMatchObject({
      body: {
        reasonCode: 'dependency_failed',
        startupFailure: { stage: 'native_spawn', reason: 'failed' },
      },
      disposition: 'refused',
    });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(f.fake.residents[0]?.turns).toHaveLength(before);
    expect(f.fake.residents[0]?.interrupts).toBe(0);
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: {
        childState: 'running',
        cleanupState: 'clean',
        nativeHandleState: 'ready',
        nativeHandleDigest: digest,
        state: 'open',
      },
    });
    expect(f.integration.calls.at(-1)).toBe('clear:launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(existsSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'))).toBe(false);
    expect(existsSync(f.contextRoot('launch_00000000-0000-75b0-a387-3019b80ed6d1'))).toBe(false);
    expect(
      f.integration.finalStatuses.find(
        (status) => status.lineage.turnId === 'tu_00000000-0000-7eb4-95e8-3f9483ed62e1'
      )
    ).toMatchObject({ body: { status: 'failed' } });
    // The next original-supply Turn requires free occupancy and an undrained Harness.
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7ebd-a7b3-908bd37e11b9'
      )
    ).toMatchObject({ disposition: 'succeeded' });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      f.integration.finalStatuses.find(
        (status) => status.lineage.turnId === 'tu_00000000-0000-7ebd-a7b3-908bd37e11b9'
      )
    ).toMatchObject({ body: { status: 'completed' } });
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { state: 'closed', privateState: 'absent' },
      disposition: 'succeeded',
    });
    expect(
      readFileSync(f.referencePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
    ).toBe('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      await f.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3', {
        resume: { locator: 'launch_00000000-0000-75b0-a387-3019b80ed6d1', digest },
      })
    ).toMatchObject({
      disposition: 'succeeded',
      body: { nativeHandleState: 'ready', nativeHandleDigest: digest },
    });
    expect(f.fake.residents[1]?.input.resumeReference).toEqual(
      new Uint8Array(Buffer.from('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    );
    expect(
      await f.start(
        'launch_00000000-0000-7f1d-8ec1-f695d6b796c3',
        'tu_00000000-0000-74f0-ab64-2b4dad2c8904'
      )
    ).toMatchObject({ disposition: 'succeeded' });
    await f.settle('launch_00000000-0000-7f1d-8ec1-f695d6b796c3');
    expect(
      f.integration.finalStatuses.find(
        (status) => status.lineage.turnId === 'tu_00000000-0000-74f0-ab64-2b4dad2c8904'
      )
    ).toMatchObject({ body: { status: 'completed' } });
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-7f1d-8ec1-f695d6b796c3'))
    ).toMatchObject({
      body: { cleanupState: 'clean', nativeHandleState: 'ready', nativeHandleDigest: digest },
    });
    expect(
      readFileSync(f.referencePath('launch_00000000-0000-7f1d-8ec1-f695d6b796c3'), 'utf8')
    ).toBe('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-7f1d-8ec1-f695d6b796c3'))
    ).toMatchObject({
      disposition: 'succeeded',
    });
    expect(await f.send('harness.drain', {})).toMatchObject({
      body: { activeTurns: 0, openSessions: 0 },
    });
  });

  it('interrupts only the exact active Turn, answers after it settled, and keeps the binding', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.fake.script.push({ kind: 'hold' });
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      )
    ).toMatchObject({ disposition: 'succeeded' });
    const interrupt = (turnId: string, leaseId: string) =>
      f.send('turn.interrupt', {
        ...f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
        leaseId,
        purpose: 'interrupt',
        turnId,
      });

    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-701a-ab45-3210b32e0cff'
      )
    ).toMatchObject({
      disposition: 'refused',
      body: { reasonCode: 'busy', exhaustedBound: 'harnessHandle.activeTurn' },
    });
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      disposition: 'refused',
      body: { reasonCode: 'busy', exhaustedBound: 'harnessHandle.activeTurn' },
    });
    expect(await interrupt('tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4', 'lease-other')).toEqual(
      expect.objectContaining({ disposition: 'refused', body: { reasonCode: 'conflict' } })
    );
    expect(
      await interrupt(
        'tu_00000000-0000-7e49-8268-e35715b55d0c',
        'lease-tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      )
    ).toEqual(
      expect.objectContaining({ disposition: 'refused', body: { reasonCode: 'conflict' } })
    );
    expect(f.fake.residents[0]?.interrupts).toBe(0);
    expect(
      await interrupt(
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
        'lease-tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      )
    ).toMatchObject({
      body: { childState: 'running', state: 'interrupted' },
      disposition: 'succeeded',
    });
    expect(f.fake.residents[0]?.interrupts).toBe(1);
    expect(f.integration.finalStatuses.at(-1)).toMatchObject({
      body: { status: 'interrupted' },
      lineage: { turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4' },
    });
    expect(
      await interrupt(
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
        'lease-tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      )
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'stale' } }));
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-701a-ab45-3210b32e0cff'
      )
    ).toMatchObject({
      body: {
        nativeHandleDigest: sha256('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
        nativeHandleState: 'ready',
      },
      disposition: 'succeeded',
    });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(f.integration.finalStatuses.at(-1)).toMatchObject({ body: { status: 'completed' } });
  });

  it('drains by refusing new work while existing bindings still close', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.fake.script.push({ kind: 'hold' });
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
    );
    expect(await f.send('harness.drain', {})).toMatchObject({
      body: { activeTurns: 1, openSessions: 1, state: 'draining' },
      disposition: 'succeeded',
    });
    expect(
      await f.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3', {
        threadId: 'th_00000000-0000-779e-b7fd-63d275d430ba',
      })
    ).toEqual(
      expect.objectContaining({ body: { reasonCode: 'busy', exhaustedBound: 'harness.draining' } })
    );
    await f.send('turn.interrupt', {
      ...f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      leaseId: 'lease-tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
      purpose: 'interrupt',
      turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
    });
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-701a-ab45-3210b32e0cff'
      )
    ).toMatchObject({
      disposition: 'refused',
      body: { reasonCode: 'busy', exhaustedBound: 'harness.draining' },
    });
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      disposition: 'succeeded',
    });
    expect(await f.send('harness.drain', {})).toMatchObject({
      body: { activeTurns: 0, openSessions: 0, state: 'draining' },
    });
  });

  it('refuses malformed bodies, reserved runtime names, and excess sessions before any effect', async () => {
    const f = harnessFixture();
    const baseOpen = {
      ...f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      adapterId: ADAPTER,
      bindingCompatibilityKey: DIGEST,
      capabilityLoopbackCredential: credential('c'),
      effectiveSetupGeneration: 1,
      inferenceLoopbackCredential: credential('i'),
      openAllowanceMs: 60_000,
      resume: null,
      threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
      workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
    };
    for (const body of [
      { ...baseOpen, storageRef: 'retired' },
      { ...baseOpen, inferenceLoopbackCredential: credential('c') },
      { ...baseOpen, capabilityLoopbackCredential: 'short' },
      { ...baseOpen, resume: undefined },
    ]) {
      expect(await f.send('session.open', body)).toEqual(
        expect.objectContaining({ body: { reasonCode: 'unsupported' }, disposition: 'refused' })
      );
    }
    for (const name of [
      'SHELL',
      'HOME',
      'NODE_OPTIONS',
      'OPENKIT_ROUTE',
      'npm_config_nodedir',
      'TMPDIR',
    ]) {
      expect(
        await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1', {
          runtimeEnvironment: { [name]: 'value' },
        }),
        name
      ).toEqual(expect.objectContaining({ body: { reasonCode: 'unsupported' } }));
    }
    expect(f.fake.residents).toHaveLength(0);
    expect(f.integration.calls).toEqual([]);

    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    const { turnSequence: _omitted, ...missing } = f.startBody(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    f.writePackage(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    expect(await f.send('turn.start', missing)).toEqual(
      expect.objectContaining({ body: { reasonCode: 'unsupported' } })
    );
    expect(
      await f.send('turn.start', {
        ...f.startBody(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        ),
        contextPackageId: 'ctxpkg_other',
      })
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'stale' } }));
    expect(
      await f.send('turn.start', {
        ...f.startBody(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        ),
        harnessHandleId: 'binding-other',
      })
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'missing' } }));
    expect(
      await f.send('turn.start', {
        ...f.startBody(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        ),
        launchId: 'launch_00000000-0000-78d0-a1c0-373db23f805e',
      })
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'conflict' } }));
    expect(
      await f.send('turn.interrupt', {
        ...f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
        leaseId: 'l',
        turnId: 't',
      })
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'unsupported' } }));
    expect(f.fake.residents[0]?.turns).toHaveLength(0);

    for (let index = 1; index < 20; index += 1) {
      expect(
        await f.open(allocateEntityId('launch'), { threadId: allocateEntityId('th') })
      ).toMatchObject({
        disposition: 'succeeded',
      });
    }
    expect(
      await f.open('launch_00000000-0000-721c-91b6-b13e82cfda5a', {
        threadId: 'th_00000000-0000-7835-96fa-6c5acce77e68',
      })
    ).toMatchObject({
      disposition: 'refused',
      body: { reasonCode: 'busy', exhaustedBound: 'harness.openSessions' },
    });
  });

  it.each(['missing_file', 'invalid_json'] as const)(
    'reports a value-free startup failure for the package: %s',
    async (reason) => {
      const f = harnessFixture();
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      f.writePackage(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      );
      if (reason === 'missing_file') {
        rmSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'));
      } else {
        writeFileSync(
          f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
          '{ secret-canary-that-must-not-escape'
        );
      }
      const result = await f.send(
        'turn.start',
        f.startBody(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        )
      );
      expect(result).toMatchObject({
        body: {
          reasonCode: 'dependency_failed',
          startupFailure: { reason, stage: 'package_validation' },
        },
        disposition: 'refused',
      });
      expect(Object.keys(result.body).sort()).toEqual(['reasonCode', 'startupFailure']);
      expect(JSON.stringify(result)).not.toContain('secret-canary');
      expect(JSON.stringify(result)).not.toContain(f.root);
      expect(f.fake.residents[0]?.turns).toHaveLength(0);
      expect(existsSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'))).toBe(false);
    }
  );

  it('refuses a Turn whose runtime environment declaration differs from the session', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1', {
      runtimeEnvironment: { VENDOR_TOKEN: 'vendor-secret' },
    });
    for (const names of [[], ['VENDOR_TOKEN', 'OTHER_TOKEN'], ['OTHER_TOKEN']]) {
      const g = names.length === 0 ? f : harnessFixture();
      if (g !== f)
        await g.open('launch_00000000-0000-75b0-a387-3019b80ed6d1', {
          runtimeEnvironment: { VENDOR_TOKEN: 'vendor-secret' },
        });
      expect(
        await g.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c',
          { runtimeEnvNames: names }
        ),
        names.join()
      ).toMatchObject({
        body: {
          reasonCode: 'dependency_failed',
          startupFailure: { reason: 'failed', stage: 'package_validation' },
        },
      });
      expect(g.fake.residents[0]?.turns).toHaveLength(0);
    }
  });

  it('refuses a Turn whose package adapter disagrees with the opened Harness session', async () => {
    const f = harnessFixture({ adapterId: 'codex' });
    const launchId = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
    const turnId = 'tu_00000000-0000-7e49-8268-e35715b55d0c';
    expect((await f.open(launchId)).disposition).toBe('succeeded');
    f.writePackage(launchId, turnId);
    const pkg = JSON.parse(readFileSync(f.packagePath(launchId), 'utf8'));
    pkg.control.adapter.targetRuntime = 'pi';
    writeFileSync(f.packagePath(launchId), JSON.stringify(pkg));

    expect(await f.send('turn.start', f.startBody(launchId, turnId))).toMatchObject({
      disposition: 'refused',
      body: {
        reasonCode: 'dependency_failed',
        startupFailure: { reason: 'failed', stage: 'package_validation' },
      },
    });
    expect(f.fake.residents[0]?.turns).toHaveLength(0);
  });

  it('fails a Turn whose assistant output carries a session credential or runtime value', async () => {
    for (const leaked of [
      credential('capability-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      credential('inference-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      'vendor-secret',
    ]) {
      const f = harnessFixture();
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1', {
        runtimeEnvironment: { VENDOR_TOKEN: 'vendor-secret' },
      });
      f.fake.script.push({ kind: 'complete', text: `here it is: ${leaked}` });
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c',
        { runtimeEnvNames: ['VENDOR_TOKEN'] }
      );
      await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      expect(f.integration.finalStatuses).toMatchObject([{ body: { status: 'failed' } }]);
      expect(
        readFileSync(
          join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'events.jsonl'),
          'utf8'
        )
      ).not.toContain(leaked);
      expect(
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
          { runtimeEnvNames: ['VENDOR_TOKEN'] }
        )
      ).toEqual(expect.objectContaining({ body: { reasonCode: 'conflict' } }));
    }
  });

  it('contains throwing fact getters at the shared recorder boundary', () => {
    const timeline = new TurnTimeline();
    expect(() =>
      timeline.record({
        get label(): 'host_exit' {
          throw new Error('fact getter fault');
        },
      })
    ).not.toThrow();
    timeline.record({ label: 'untrusted-native-value' as never });
    timeline.record({
      label: 'host_exit',
      code: 17,
      reason: 'untrusted-native-value' as never,
      signal: 'untrusted-native-value' as never,
    });
    const snapshot = timeline.seal();
    expect(snapshot).not.toContain('untrusted-native-value');
    expect(JSON.parse(snapshot).entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: 'host_exit', code: 17 })])
    );
  });

  it.each(['completed', 'failed'] as const)(
    'publishes %s terminal evidence despite a throwing timeline snapshot',
    async (status) => {
      const snapshot = vi.spyOn(TurnTimeline.prototype, 'seal').mockImplementation(() => {
        throw new Error('snapshot fault');
      });
      const f = harnessFixture();
      if (status === 'failed') f.fake.script.push({ kind: 'fail' });
      try {
        await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
        await f.start(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        );
        await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
        expect(f.integration.finalStatuses).toHaveLength(1);
        expect(f.integration.finalStatuses[0]?.body.status).toBe(status);
        expect(f.integration.finalStatuses[0]?.body.diagnostics?.timeline).toBeUndefined();
        expect(snapshot).toHaveBeenCalledTimes(status === 'failed' ? 1 : 0);
        const events = readFileSync(
          join(f.capturePath('tu_00000000-0000-7e49-8268-e35715b55d0c'), 'events.jsonl'),
          'utf8'
        )
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(events.at(-1).event.data.status).toBe(status);
      } finally {
        snapshot.mockRestore();
      }
    }
  );

  it('admits only primitive vocabulary values from changing fact getters', () => {
    const timeline = new TurnTimeline();
    let reads = 0;
    timeline.record({
      label: 'native_stop',
      get reason() {
        return (++reads <= 2 ? 'proved' : 'untrusted-native-value') as 'proved';
      },
    });
    timeline.record({
      label: 'host_exit',
      signal: {
        credential: 'untrusted-native-value',
        [Symbol.toPrimitive]: () => 'SIGKILL',
      } as never,
    });
    const snapshot = timeline.seal();
    expect(snapshot).not.toContain('untrusted-native-value');
    const entries = JSON.parse(snapshot).entries as Array<Record<string, unknown>>;
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'native_stop', reason: 'proved' }),
        expect.objectContaining({ label: 'host_exit' }),
      ])
    );
    expect(entries.find((entry) => entry.label === 'host_exit')?.signal).toBeUndefined();
    expect(
      entries.every(
        (entry) =>
          (entry.reason === undefined || entry.reason === 'proved') && entry.signal === undefined
      )
    ).toBe(true);
  });

  it('preserves JSON and publication when a numeric credential collides with an exit code', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1', {
      runtimeEnvironment: { VENDOR_TOKEN: '17' },
    });
    f.fake.script.push({ kind: 'hold' });
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c',
      { runtimeEnvNames: ['VENDOR_TOKEN'] }
    );
    const resident = f.fake.residents[0]!;
    resident.turns[0]!.recordLifecycleFact!({ label: 'host_exit', code: 17 });
    resident.exit();
    await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(1));
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(f.integration.finalStatuses).toHaveLength(1);
    expect(f.integration.finalStatuses[0]?.body.status).toBe('failed');
    const timeline = JSON.parse(f.integration.finalStatuses[0]!.body.diagnostics!.timeline!);
    expect(timeline.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: 'host_exit', code: 17 })])
    );
  });

  it('publishes a bounded failure timeline after heartbeats and host exit, but none on success', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(f.integration.finalStatuses[0]?.body.diagnostics?.timeline).toBeUndefined();
    const clock = controlSchedulingTime();
    const started = observation();
    const cleared = observation();
    const fetch = f.integration.client.workerControlFetch;
    const clear = f.integration.client.clearTurnRouteTokens.bind(f.integration.client);
    let heartbeats = 0;
    vi.spyOn(f.integration.client, 'workerControlFetch').mockImplementation(async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith('/heartbeat')) heartbeats += 1;
      if (url.endsWith('/final-status')) {
        // Publication is after sealing: even an observation here must stay outside the payload.
        f.fake.residents[0]!.turns[1]!.recordLifecycleFact?.({ label: 'interrupt' });
      }
      const result = await fetch(url, init);
      if (body.record?.event.data.status === 'turn.started') started.resolve();
      return result;
    });
    vi.spyOn(f.integration.client, 'clearTurnRouteTokens').mockImplementation((id) => {
      clear(id);
      cleared.resolve();
    });
    f.fake.script.push({ kind: 'hold' });
    try {
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
      );
      await started.promise;
      const record = f.fake.residents[0]!.turns[1]!.recordLifecycleFact!;
      record({ label: 'native_event' });
      await clock.advance(180_000);
      expect(heartbeats).toBeGreaterThan(30);
      record({ label: 'native_event' });
      // Even a malformed native contribution cannot copy arbitrary values into the snapshot.
      record(
        Object.assign(
          {
            label: 'host_exit' as const,
            code: 17,
            signal: 'SIGKILL' as const,
            reason: credential('inference-launch_00000000-0000-75b0-a387-3019b80ed6d1') as never,
          },
          { payload: credential('inference-launch_00000000-0000-75b0-a387-3019b80ed6d1') }
        )
      );
      f.fake.residents[0]?.exit();
      await cleared.promise;
    } finally {
      clock.restore();
      await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    }
    const diagnostics = f.integration.finalStatuses[1]?.body.diagnostics;
    expect(diagnostics?.timeline).toEqual(expect.any(String));
    const timeline = JSON.parse(diagnostics!.timeline!);
    expect(new Date(timeline.startedAt).toISOString()).toBe(timeline.startedAt);
    expect(timeline.dropped).toBeGreaterThan(0);
    expect(timeline.entries[0]).toMatchObject({ label: 'turn_start', ms: 0 });
    expect(timeline.entries.at(-1)).toMatchObject({ label: 'sealed' });
    expect(timeline.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'heartbeat', reason: 'accepted' }),
        expect.objectContaining({ label: 'host_exit', code: 17, signal: 'SIGKILL' }),
        expect.objectContaining({ label: 'native_last', count: 2 }),
        expect.objectContaining({ label: 'terminal', reason: 'failed' }),
        expect.objectContaining({ label: 'transcript', count: expect.any(Number) }),
      ])
    );
    const offsets = timeline.entries.map((entry: { label: string; ms: number }) => {
      expect(TURN_TIMELINE_LABELS).toContain(entry.label);
      return entry.ms;
    });
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    expect(timeline.entries.some((entry: { label: string }) => entry.label === 'interrupt')).toBe(
      false
    );
    expect(
      timeline.entries.filter((entry: { label: string }) => entry.label === 'heartbeat')
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'attempt' }),
        expect.objectContaining({ reason: 'accepted', durationMs: expect.any(Number) }),
      ])
    );
    expect(
      Buffer.byteLength(JSON.stringify({ timeline: diagnostics!.timeline }))
    ).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(JSON.stringify(diagnostics))).toBeLessThan(16 * 1024);
    expect(JSON.stringify(diagnostics)).not.toContain(
      credential('inference-launch_00000000-0000-75b0-a387-3019b80ed6d1')
    );
  });

  it('fails the binding when its resident host ends on its own', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.fake.script.push({ kind: 'hold' });
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
    );
    f.fake.residents[0]?.exit();
    await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(2));
    expect(f.integration.finalStatuses[1]).toMatchObject({
      body: { status: 'failed' },
      lineage: { turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4' },
    });
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { childState: 'running', state: 'failed' },
    });
    // The ended host proves its native work stopped, so no native interrupt is needed.
    expect(f.fake.residents[0]?.interrupts).toBe(0);
    // Failed-binding admission rejects before AEP reads; writing new inputs would race the cleanup owner.
    expect(
      await f.send(
        'turn.start',
        f.startBody(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-701a-ab45-3210b32e0cff'
        )
      )
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'conflict' } }));
    // Close answers busy until the failed Turn finished its cleanup.
    await vi.waitFor(async () => {
      expect(
        await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
      ).toMatchObject({
        disposition: 'succeeded',
      });
    });
  });

  it('reports a changed native handle as unknown and never replaces the stored reference', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    await f.start(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    const resident = f.fake.residents[0] as FakeResident;
    resident.handleOverride = { reference: Buffer.from('reference-changed'), state: 'ready' };
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { nativeHandleDigest: null, nativeHandleState: 'unknown' },
    });
    resident.handleOverride = { state: 'pending' };
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { nativeHandleDigest: null, nativeHandleState: 'unknown' },
    });
    expect(
      readFileSync(f.referencePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
    ).toBe('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1');
  });

  it('cleans up an open that fails and reports close failure as cleanup required', async () => {
    const failing = harnessFixture({ adapter: fakeAdapter({ openFails: true }) });
    expect(await failing.open('launch_00000000-0000-75b0-a387-3019b80ed6d1')).toEqual(
      expect.objectContaining({ body: { reasonCode: 'dependency_failed' } })
    );
    expect(failing.integration.calls).toEqual([
      'register:launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'destroy:launch_00000000-0000-75b0-a387-3019b80ed6d1',
    ]);
    expect(existsSync(failing.privateRoot) ? readdirSync(failing.privateRoot) : []).toEqual([]);

    const conflicting = harnessFixture({
      integration: fakeIntegration({ registerFails: true }),
      root: failing.root,
    });
    expect(await conflicting.open('launch_00000000-0000-75b0-a387-3019b80ed6d1')).toEqual(
      expect.objectContaining({ body: { reasonCode: 'conflict' } })
    );
    // Both refusals released the Thread.
    const f = harnessFixture({ root: failing.root });
    expect(await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1')).toMatchObject({
      disposition: 'succeeded',
    });
    (f.fake.residents[0] as FakeResident).closeFails = true;
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'cleanup_required' } }));
    // A failed close leaves an explicit non-reusable binding and a fenced Harness.
    expect(f.integration.loopbacks.size).toBe(0);
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { cleanupState: 'unknown', state: 'failed' },
    });
    expect(
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    ).toEqual(expect.objectContaining({ body: { reasonCode: 'conflict' } }));
    expect(
      await f.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3', {
        threadId: 'th_00000000-0000-779e-b7fd-63d275d430ba',
      })
    ).toEqual(
      expect.objectContaining({ body: { reasonCode: 'busy', exhaustedBound: 'harness.draining' } })
    );
  });

  it('fences a rejected resident close even when the child is already absent', async () => {
    const f = harnessFixture();
    expect(await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1')).toMatchObject({
      disposition: 'succeeded',
    });
    const resident = f.fake.residents[0] as FakeResident;
    resident.closed = true;
    resident.closeFails = true;
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { reasonCode: 'cleanup_required' },
    });
    expect(
      await f.send('session.inspect', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
    ).toMatchObject({
      body: { cleanupState: 'unknown', state: 'failed' },
    });
    expect(
      await f.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3', {
        threadId: 'th_00000000-0000-779e-b7fd-63d275d430ba',
      })
    ).toMatchObject({
      body: { reasonCode: 'busy' },
    });
  });
});

describe('N4b immediate exceptional settlement', () => {
  it.each([false, true])(
    'handles immediate settlement rejection with event writing held %s',
    async (holdEvent) => {
      let releaseEvent!: () => void;
      let eventPending = false;
      let rejectSettlement!: (error: Error) => void;
      const eventGate = new Promise<void>((resolve) => {
        releaseEvent = resolve;
      });
      const originalWrite = WorkerTranscriptWriter.prototype.writeAndAppendEvent;
      const write = vi
        .spyOn(WorkerTranscriptWriter.prototype, 'writeAndAppendEvent')
        .mockImplementation(async function (this: WorkerTranscriptWriter, event) {
          if (holdEvent && event.type === 'worker.ready') {
            eventPending = true;
            await eventGate;
          }
          return originalWrite.call(this, event);
        });
      const fake = fakeAdapter({ readyAtOpen: true });
      const originalOpen = fake.adapter.openSession;
      fake.adapter.openSession = async (input) => {
        const resident = await originalOpen(input);
        return {
          ...resident,
          async startTurn() {
            return {
              settled: holdEvent
                ? new Promise<WorkerAdapterResult>((_resolve, reject) => {
                    rejectSettlement = reject;
                  })
                : Promise.reject<WorkerAdapterResult>(new Error('N4b immediate settlement loss')),
              async interrupt() {},
            };
          },
        };
      };
      const f = harnessFixture({ adapter: fake });
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      await f.start(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      );
      if (holdEvent) {
        await vi.waitFor(() => expect(eventPending).toBe(true));
        rejectSettlement(new Error('N4b settlement loss during event writing'));
        // Cross a process rejection-reporting turn while the writer is still pending.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(f.integration.finalStatuses).toHaveLength(0);
      }
      releaseEvent();
      write.mockRestore();
      await vi.waitFor(() =>
        expect(f.integration.finalStatuses.at(-1)).toMatchObject({ body: { status: 'failed' } })
      );
      await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      expect(
        await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
      ).toMatchObject({
        disposition: 'succeeded',
      });
    }
  );
});

/** Mutable JSON fixture at the shim's untrusted package boundary. */
interface RouteProbePackage {
  llm: {
    routes: [
      Record<string, unknown> & { endpoint: Record<string, unknown> },
      Record<string, unknown> & { endpoint: Record<string, unknown> },
      ...Array<Record<string, unknown> & { endpoint: Record<string, unknown> }>,
    ];
    mode: string;
  };
}

describe('N4b independent route admission probes', () => {
  it.each([
    [
      'duplicate route identity',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].id = pkg.llm.routes[0].id;
      },
    ],
    [
      'empty route identity',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].id = '';
      },
    ],
    [
      'empty provider identity',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].providerInstanceId = '';
      },
    ],
    [
      'malformed upstream reference',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].endpoint.upstream = { kind: 'nanocore-gateway', baseUrlRef: 12 };
      },
    ],
    [
      'empty upstream reference',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].endpoint.upstream = { kind: 'nanocore-gateway', baseUrlRef: '' };
      },
    ],
    [
      'missing upstream',
      (pkg: RouteProbePackage) => {
        delete pkg.llm.routes[1].endpoint.upstream;
      },
    ],
    [
      'coerced upstream kind',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].endpoint.upstream = { kind: ['nanocore-gateway'] };
      },
    ],
    [
      'wrong mode credential',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].credentialVisibility = 'environment';
      },
    ],
    [
      'wrong mode endpoint',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].endpoint.kind = 'provider-compatible';
      },
    ],
    [
      'wrong mode upstream',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].endpoint.upstream = { kind: 'direct-provider' };
      },
    ],
    [
      'forbidden worker URL',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].endpoint.workerBaseUrl = 'https://example.invalid/v1';
      },
    ],
    [
      'non-gateway multiple routes',
      (pkg: RouteProbePackage) => {
        pkg.llm.mode = 'backend-local';
        for (const route of pkg.llm.routes) {
          route.credentialVisibility = 'none';
          route.endpoint = { kind: 'backend-local', upstream: { kind: 'backend-local' } };
        }
      },
    ],
    [
      'invalid context window',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].modelParameters = {
          contextWindow: 0,
          maxOutputTokens: 50,
          inputModalities: ['text'],
          reasoning: false,
        };
      },
    ],
    [
      'fractional context window',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].modelParameters = {
          contextWindow: 1.5,
          maxOutputTokens: 50,
          inputModalities: ['text'],
          reasoning: false,
        };
      },
    ],
    [
      'invalid output tokens',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].modelParameters = {
          contextWindow: 100,
          maxOutputTokens: -1,
          inputModalities: ['text'],
          reasoning: false,
        };
      },
    ],
    [
      'fractional output tokens',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].modelParameters = {
          contextWindow: 100,
          maxOutputTokens: 1.5,
          inputModalities: ['text'],
          reasoning: false,
        };
      },
    ],
    [
      'non-array modalities',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].modelParameters = {
          contextWindow: 100,
          maxOutputTokens: 50,
          inputModalities: 'text',
          reasoning: false,
        };
      },
    ],
    [
      'coerced modality',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].modelParameters = {
          contextWindow: 100,
          maxOutputTokens: 50,
          inputModalities: [['text']],
          reasoning: false,
        };
      },
    ],
    [
      'non-boolean reasoning',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].modelParameters = {
          contextWindow: 100,
          maxOutputTokens: 50,
          inputModalities: ['text'],
          reasoning: 'false',
        };
      },
    ],
    [
      'duplicate non-preferred model',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes.push({ ...pkg.llm.routes[1], id: 'duplicate-b' });
      },
    ],
    [
      'coerced endpoint kind',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].endpoint.kind = ['openai-compatible'];
      },
    ],
    [
      'coerced credential visibility',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].credentialVisibility = ['placeholder'];
      },
    ],
    [
      'unknown model parameter modality',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].modelParameters = {
          contextWindow: 100,
          maxOutputTokens: 50,
          inputModalities: ['future'],
          reasoning: false,
        };
      },
    ],
    [
      'missing required model parameter',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].modelParameters = {
          contextWindow: 100,
          maxOutputTokens: 50,
          inputModalities: ['text'],
        };
      },
    ],
    [
      'empty model id',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].model = '';
      },
    ],
    [
      'malformed optional worker URL',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].endpoint.workerBaseUrl = 12;
      },
    ],
    [
      'unknown endpoint kind',
      (pkg: RouteProbePackage) => {
        pkg.llm.routes[1].endpoint.kind = 'future';
      },
    ],
  ])('refuses %s before native start', async (_label, corrupt) => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.writePackage(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c',
      { allowedModels: ['model-a', 'model-b'] }
    );
    const pkg = JSON.parse(
      readFileSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
    );
    pkg.llm.routes.forEach((route: RouteProbePackage['llm']['routes'][number], i: number) => {
      route.id = `route-${i}`;
    });
    (corrupt as (pkg: RouteProbePackage) => void)(pkg);
    writeFileSync(
      f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      JSON.stringify(pkg)
    );
    const result = await f.send(
      'turn.start',
      f.startBody(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    );
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect({
      disposition: result.disposition,
      nativeStarts: f.fake.residents[0]?.turns.length,
    }).toEqual({ disposition: 'refused', nativeStarts: 0 });
  });
  it.each(['gateway', 'backend-local', 'direct-external'] as const)(
    'admits the complete %s mode route',
    async (mode) => {
      const f = harnessFixture();
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      f.writePackage(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      );
      const pkg = JSON.parse(
        readFileSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
      );
      pkg.llm.mode = mode;
      const route = pkg.llm.routes[0];
      const authority =
        mode === 'gateway'
          ? ['placeholder', 'openai-compatible', 'nanocore-gateway']
          : mode === 'backend-local'
            ? ['none', 'backend-local', 'backend-local']
            : ['environment', 'provider-compatible', 'direct-provider'];
      route.credentialVisibility = authority[0];
      route.endpoint = { kind: authority[1], upstream: { kind: authority[2] } };
      route.modelParameters = {
        contextWindow: 100,
        maxOutputTokens: 50,
        inputModalities: ['text', 'image', 'audio', 'video', 'pdf'],
        reasoning: true,
      };
      writeFileSync(
        f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
        JSON.stringify(pkg)
      );
      expect(
        await f.send(
          'turn.start',
          f.startBody(
            'launch_00000000-0000-75b0-a387-3019b80ed6d1',
            'tu_00000000-0000-7e49-8268-e35715b55d0c'
          )
        )
      ).toMatchObject({
        disposition: 'succeeded',
      });
      await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      expect(f.fake.residents[0]?.turns[0]?.allowedLlmRoutes).toEqual([route]);
    }
  );
  it.each([
    ['contextWindow', 9007199254740992, 'refused'],
    ['maxOutputTokens', 9007199254740992, 'refused'],
    ['contextWindow', 9007199254740991, 'succeeded'],
    ['maxOutputTokens', 9007199254740991, 'succeeded'],
  ] as const)('enforces safe-integer %s limit %s (%s)', async (field, limit, disposition) => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.writePackage(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c',
      { allowedModels: ['model-a', 'model-b'] }
    );
    const pkg = JSON.parse(
      readFileSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
    );
    const parameters = {
      contextWindow: 100,
      maxOutputTokens: 50,
      inputModalities: ['text'],
      reasoning: false,
      [field]: limit,
    };
    pkg.llm.routes[1].modelParameters = { ...parameters, futureOptional: 'ignored' };
    writeFileSync(
      f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      JSON.stringify(pkg)
    );
    const result = await f.send(
      'turn.start',
      f.startBody(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    );
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect({
      disposition: result.disposition,
      nativeStarts: f.fake.residents[0]?.turns.length,
    }).toEqual({ disposition, nativeStarts: disposition === 'refused' ? 0 : 1 });
    if (disposition === 'succeeded') {
      expect(f.fake.residents[0]?.turns[0]?.allowedLlmRoutes[1]?.modelParameters).toEqual(
        parameters
      );
    }
  });

  it('omits an unknown additive route field from the adapter input', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.writePackage(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c',
      { allowedModels: ['model-a', 'model-b'] }
    );
    const pkg = JSON.parse(
      readFileSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
    );
    pkg.llm.routes[1].futureOptional = 'ignored';
    pkg.llm.routes[1].endpoint.futureOptional = 'ignored';
    pkg.llm.routes[1].endpoint.upstream = {
      kind: 'nanocore-gateway',
      baseUrlRef: 'provider-ref',
      futureOptional: 'ignored',
    };
    pkg.llm.routes[1].modelParameters = {
      contextWindow: 100,
      maxOutputTokens: 50,
      inputModalities: ['text'],
      reasoning: false,
      futureOptional: 'ignored',
    };
    writeFileSync(
      f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      JSON.stringify(pkg)
    );
    expect(
      await f.send(
        'turn.start',
        f.startBody(
          'launch_00000000-0000-75b0-a387-3019b80ed6d1',
          'tu_00000000-0000-7e49-8268-e35715b55d0c'
        )
      )
    ).toMatchObject({
      disposition: 'succeeded',
    });
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(f.fake.residents[0]?.turns[0]?.allowedLlmRoutes[1]).toEqual({
      id: 'worker-inference-1',
      model: 'model-b',
      providerInstanceId: 'provider-a',
      credentialVisibility: 'placeholder',
      endpoint: {
        kind: 'openai-compatible',
        upstream: { kind: 'nanocore-gateway', baseUrlRef: 'provider-ref' },
      },
      modelParameters: {
        contextWindow: 100,
        maxOutputTokens: 50,
        inputModalities: ['text'],
        reasoning: false,
      },
    });
  });
});

describe('N4c local input cleanup proof', () => {
  it.each(['reject', 'complete'] as const)(
    'retains occupancy and fences siblings after %s with failed input cleanup',
    async (outcome) => {
      const f = harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) });
      await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
      await f.open('launch_00000000-0000-7f1d-8ec1-f695d6b796c3', {
        threadId: 'th_00000000-0000-779e-b7fd-63d275d430ba',
      });
      f.fake.script.push({ kind: outcome });
      f.writePackage(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7284-ad4a-925c8b639663'
      );
      const inputRoot = join(
        f.sandboxRoot,
        'sessions',
        'launch_00000000-0000-75b0-a387-3019b80ed6d1'
      );
      const mode = statSync(inputRoot).mode & 0o777;
      let result: Awaited<ReturnType<typeof f.send>>;
      let inspection: Awaited<ReturnType<typeof f.send>>;
      try {
        // The slots stay writable internally, but their parent cannot unlink them.
        chmodSync(inputRoot, 0o500);
        result = await f.send(
          'turn.start',
          f.startBody(
            'launch_00000000-0000-75b0-a387-3019b80ed6d1',
            'tu_00000000-0000-7284-ad4a-925c8b639663'
          )
        );
        await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
        inspection = await f.send(
          'session.inspect',
          f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1')
        );
      } finally {
        chmodSync(inputRoot, mode);
      }
      f.writePackage(
        'launch_00000000-0000-7f1d-8ec1-f695d6b796c3',
        'tu_00000000-0000-7844-bcf4-193003261f58',
        { threadId: 'th_00000000-0000-779e-b7fd-63d275d430ba' }
      );
      const sibling = await f.send('turn.start', {
        ...f.startBody(
          'launch_00000000-0000-7f1d-8ec1-f695d6b796c3',
          'tu_00000000-0000-7844-bcf4-193003261f58'
        ),
        threadId: 'th_00000000-0000-779e-b7fd-63d275d430ba',
      });
      await f.settle('launch_00000000-0000-7f1d-8ec1-f695d6b796c3');
      const newSession = await f.open('launch_00000000-0000-7f6a-bdd8-7ee572509572', {
        threadId: 'th_00000000-0000-7aec-9e8c-32361ee0a8f2',
      });
      const drain = await f.send('harness.drain', {});
      expect(result).toMatchObject(
        outcome === 'reject'
          ? {
              disposition: 'refused',
              body: {
                reasonCode: 'dependency_failed',
                startupFailure: { stage: 'native_spawn', reason: 'failed' },
              },
            }
          : { disposition: 'succeeded' }
      );
      expect(f.fake.residents[0]?.turns).toHaveLength(outcome === 'reject' ? 0 : 1);
      expect({
        inspection,
        sibling,
        activeTurns: drain.body.activeTurns,
        nativeSiblingStarts: f.fake.residents[1]?.turns.length,
      }).toMatchObject({
        inspection: {
          body: {
            state: 'failed',
            cleanupState: 'unknown',
            childState: 'running',
            nativeHandleState: 'ready',
            nativeHandleDigest: sha256('reference-launch_00000000-0000-75b0-a387-3019b80ed6d1'),
          },
        },
        sibling: { disposition: 'refused', body: { reasonCode: 'busy' } },
        activeTurns: 1,
        nativeSiblingStarts: 0,
      });
      expect(
        f.integration.finalStatuses.find(
          (status) => status.lineage.turnId === 'tu_00000000-0000-7284-ad4a-925c8b639663'
        )
      ).toMatchObject({ body: { status: outcome === 'reject' ? 'failed' : 'completed' } });
      expect(newSession).toMatchObject({ disposition: 'refused', body: { reasonCode: 'busy' } });
      expect(f.integration.calls).toContain('clear:launch_00000000-0000-75b0-a387-3019b80ed6d1');
      expect(
        await f.send('session.close', f.selector('launch_00000000-0000-75b0-a387-3019b80ed6d1'))
      ).toMatchObject({
        disposition: 'refused',
        body: { reasonCode: 'cleanup_required' },
      });
    }
  );
});

describe('Turn handoff and input cleanup ordering', () => {
  it('finishes Turn input cleanup before final status so an immediate next Turn is accepted and keeps its files', async () => {
    const cleanupEntered = observation();
    const releaseCleanup = observation();
    let holdCleanup = true;
    const removedPaths: string[] = [];
    const fake = fakeAdapter({ acknowledgeInput: true, readyAtOpen: true });
    const f = workerLifetimeFixture(
      harnessFixture({
        adapter: fake,
        removeInputSlot: async (path) => {
          removedPaths.push(path);
          if (holdCleanup) {
            cleanupEntered.resolve();
            await releaseCleanup.promise;
          }
          await files.rm(path, { force: true, recursive: true });
        },
      })
    );
    const worker = f.admit('held-cleanup-worker');
    await f.shim.start(worker);
    fake.script.push({ kind: 'hold' });
    const first = f.admitInput(worker, 'held-cleanup-first');
    expect(await f.shim.keyedTurnInput(first)).toBe('accepted');
    const native = f.fake.residents[0]!;
    try {
      native.finish();
      await cleanupEntered.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Final status must wait for disposable input cleanup so Core never materializes Turn 2 into an active rm.
      expect(f.integration.finalStatuses).toHaveLength(0);
      holdCleanup = false;
      releaseCleanup.resolve();
      await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(1));
      expect(existsSync(f.packagePath(worker.launchId))).toBe(false);
      const removedBeforeNext = removedPaths.length;

      // Immediately after final status is accepted, Turn 2 is materialized and sent without any extra wait.
      const next = f.admitInput(worker, 'held-cleanup-second');
      expect(existsSync(f.packagePath(worker.launchId))).toBe(true);
      expect(await f.shim.keyedTurnInput(next)).toBe('accepted');
      await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(2));
      expect(removedPaths.length).toBeGreaterThan(removedBeforeNext);
      expect(native.turns.map((turn) => turn.turnId)).toEqual([first.turnId, next.turnId]);
      expect(native.closed).toBe(false);
      expect(f.integration.finalStatuses.map((entry) => entry.body.status)).toEqual([
        'completed',
        'completed',
      ]);
    } finally {
      releaseCleanup.resolve();
      await f.shim.stop(worker.workerId);
    }
  });

  it('accepts a next Turn arriving while post-final-status teardown finishes, and orders route clear before next bind', async () => {
    const clearEntered = observation();
    const releaseClear = observation();
    let holdClear = true;
    const fake = fakeAdapter({ acknowledgeInput: true, readyAtOpen: true });
    const base = harnessFixture({ adapter: fake });
    const originalClear = base.integration.client.clearTurnRouteTokens.bind(
      base.integration.client
    );
    vi.spyOn(base.integration.client, 'clearTurnRouteTokens').mockImplementation(
      async (launchId) => {
        if (holdClear) {
          holdClear = false;
          clearEntered.resolve();
          await releaseClear.promise;
        }
        return originalClear(launchId);
      }
    );
    const f = workerLifetimeFixture(base);
    const worker = f.admit('teardown-handoff-worker');
    await f.shim.start(worker);
    fake.script.push({ kind: 'hold' });
    const first = f.admitInput(worker, 'teardown-handoff-first');
    expect(await f.shim.keyedTurnInput(first)).toBe('accepted');
    const native = f.fake.residents[0]!;
    try {
      native.finish();
      await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(1));
      await clearEntered.promise;
      expect(existsSync(f.packagePath(worker.launchId))).toBe(false);

      const next = f.admitInput(worker, 'teardown-handoff-second');
      const nextDisposition = f.shim.keyedTurnInput(next);
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Turn 2 must wait until Turn 1 has cleared its route tokens before binding its own.
      expect(f.integration.boundTokens).toHaveLength(1);
      releaseClear.resolve();

      expect(await nextDisposition).toBe('accepted');
      await vi.waitFor(() => expect(f.integration.finalStatuses).toHaveLength(2));
      const relevant = f.integration.calls.filter(
        (call) => call === `bind:${worker.launchId}` || call === `clear:${worker.launchId}`
      );
      expect(relevant).toEqual([
        `bind:${worker.launchId}`,
        `clear:${worker.launchId}`,
        `bind:${worker.launchId}`,
        `clear:${worker.launchId}`,
      ]);
      expect(native.turns.map((turn) => turn.turnId)).toEqual([first.turnId, next.turnId]);
    } finally {
      releaseClear.resolve();
      await f.shim.stop(worker.workerId);
    }
  });

  it('bounds a hung input cleanup, fences the session, and still sends final status', async () => {
    const clock = controlSchedulingTime();
    const cleanupEntered = observation();
    const releaseHungCleanup = observation();
    const launchId = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
    const turnId = 'tu_00000000-0000-7284-ad4a-925c8b639663';
    try {
      const f = harnessFixture({
        adapter: fakeAdapter({ readyAtOpen: true }),
        removeInputSlot: async () => {
          cleanupEntered.resolve();
          await releaseHungCleanup.promise;
        },
      });
      await f.open(launchId);
      f.fake.script.push({ kind: 'hold' });
      expect(await f.start(launchId, turnId)).toMatchObject({ disposition: 'succeeded' });
      f.fake.residents[0]!.finish();
      await cleanupEntered.promise;
      expect(f.integration.finalStatuses).toHaveLength(0);

      await clock.advance(LIFECYCLE_DEFAULTS.nativeStopMs);
      expect(f.integration.finalStatuses).toMatchObject([
        { lineage: { turnId }, body: { status: 'completed' } },
      ]);
      expect(await f.send('session.inspect', f.selector(launchId))).toMatchObject({
        body: { cleanupState: 'unknown', state: 'failed' },
      });
      expect(await f.start(launchId, 'tu_00000000-0000-7844-bcf4-193003261f58')).toMatchObject({
        disposition: 'refused',
        body: { reasonCode: 'conflict' },
      });
      expect(
        await f.open('launch_00000000-0000-7f6a-bdd8-7ee572509572', {
          threadId: 'th_00000000-0000-7aec-9e8c-32361ee0a8f2',
        })
      ).toMatchObject({ disposition: 'refused', body: { reasonCode: 'busy' } });
      expect(await f.send('session.close', f.selector(launchId))).toMatchObject({
        disposition: 'refused',
        body: { reasonCode: 'cleanup_required' },
      });

      // Late completion of the hung rm must never clear the fence.
      releaseHungCleanup.resolve();
      await clock.advance(0);
      expect(await f.send('session.inspect', f.selector(launchId))).toMatchObject({
        body: { cleanupState: 'unknown', state: 'failed' },
      });
    } finally {
      releaseHungCleanup.resolve();
      clock.restore();
    }
  });

  it('bounds waiting on hung post-final-status teardown and still refuses a Turn beside a running one', async () => {
    const clock = controlSchedulingTime();
    const clearEntered = observation();
    const releaseHungClear = observation();
    const launchId = 'launch_00000000-0000-75b0-a387-3019b80ed6d1';
    try {
      const f = harnessFixture({ adapter: fakeAdapter({ readyAtOpen: true }) });
      const originalClear = f.integration.client.clearTurnRouteTokens.bind(f.integration.client);
      vi.spyOn(f.integration.client, 'clearTurnRouteTokens').mockImplementation(async (id) => {
        clearEntered.resolve();
        await releaseHungClear.promise;
        return originalClear(id);
      });
      await f.open(launchId);
      f.fake.script.push({ kind: 'hold' });
      expect(await f.start(launchId, 'tu_00000000-0000-7e49-8268-e35715b55d0c')).toMatchObject({
        disposition: 'succeeded',
      });

      // While Turn 1 is still running native work, a second Turn is immediately refused without waiting.
      expect(await f.start(launchId, 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')).toMatchObject({
        disposition: 'refused',
        body: { reasonCode: 'busy', exhaustedBound: 'harnessHandle.activeTurn' },
      });

      f.fake.residents[0]!.finish();
      await clearEntered.promise;
      expect(f.integration.finalStatuses).toHaveLength(1);

      const second = f.start(launchId, 'tu_00000000-0000-701a-ab45-3210b32e0cff');
      await clock.advance(LIFECYCLE_DEFAULTS.nativeRequestMs);
      expect(await second).toMatchObject({
        disposition: 'refused',
        body: { reasonCode: 'busy', exhaustedBound: 'harnessHandle.activeTurn' },
      });
    } finally {
      releaseHungClear.resolve();
      clock.restore();
    }
  });
});

describe('shared lifecycle evidence and deadlines', () => {
  it('preserves separate native proofs in the Turn result without inferring close from exit', async () => {
    const f = harnessFixture();
    f.writePackage('launch_00000000-0000-7b77-b8dc-4e80c02dd4a0', fixtureId('tu', 'turn-evidence'));
    const nativeEvidence = {
      nativeTerminal: true,
      processExited: true,
      pipesDrained: false,
      persistencePreservingClose: false,
    };
    const result = await runResidentTurn({
      adapterId: ADAPTER,
      credentialValues: [],
      environment: {},
      integration: f.integration.client,
      lineage: {
        launchId: 'launch_00000000-0000-7b77-b8dc-4e80c02dd4a0',
        packageSnapshotId: 'package-turn-evidence',
        threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
        turnId: fixtureId('tu', 'turn-evidence'),
        workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
      },
      onStarted() {},
      packagePath: f.packagePath('launch_00000000-0000-7b77-b8dc-4e80c02dd4a0'),
      resident: {
        exited: new Promise(() => undefined),
        childState: () => 'absent',
        close: async () => {
          throw new Error('Retaining close is unproved.');
        },
        nativeHandle: async () => ({ state: 'unknown' }),
        startTurn: async () => ({
          interrupt: async () => undefined,
          settled: Promise.resolve({
            assistantText: null,
            status: 'failed',
            stopReason: 'native-failure',
            nativeEvidence,
          }),
        }),
      },
      runtimeEnvironmentNames: new Set(),
      nativeEnvironment: null,
      sessionDir: join(f.sandboxRoot, 'session'),
      signal: new AbortController().signal,
      tokens: {
        controlToken: 'control',
        inferenceToken: 'inference',
        capabilityToken: 'capability',
      },
      turnDirectory: join(f.privateRoot, fixtureId('tu', 'turn-evidence')),
    });
    expect(result).toEqual({ status: 'failed', nativeEvidence });
    expect(f.integration.finalStatuses.at(-1)?.body).not.toHaveProperty('nativeEvidence');
    expect(f.integration.finalStatuses.at(-1)?.body.diagnostics).not.toHaveProperty(
      'nativeEvidence'
    );
  });

  it('keeps binding evidence local while inspection obeys its wire schema', async () => {
    const f = harnessFixture({ adapter: fakeAdapter({ closeFails: true }) });
    const nativeEvidence = {
      processExited: true,
      pipesDrained: true,
      persistencePreservingClose: false,
    };
    const open = f.fake.adapter.openSession;
    vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (input) => ({
      ...(await open(input)),
      childState: () => 'absent',
      nativeEvidence: () => nativeEvidence,
    }));
    await f.open('launch_00000000-0000-708b-8224-d45a1b21af30');
    const inspection = await f.send(
      'session.inspect',
      f.selector('launch_00000000-0000-708b-8224-d45a1b21af30')
    );
    expect(inspection).toMatchObject({
      body: { childState: 'absent' },
    });
    expect(HarnessSuccessBodySchemas['session.inspect'].safeParse(inspection.body).success).toBe(
      true
    );
    expect(inspection.body).not.toHaveProperty('nativeEvidence');
    expect(
      await f.send('session.close', f.selector('launch_00000000-0000-708b-8224-d45a1b21af30'))
    ).toMatchObject({
      disposition: 'refused',
      body: { reasonCode: 'cleanup_required' },
    });
    const failedInspection = await f.send(
      'session.inspect',
      f.selector('launch_00000000-0000-708b-8224-d45a1b21af30')
    );
    expect(failedInspection).toMatchObject({
      body: { cleanupState: 'unknown', state: 'failed' },
    });
    expect(
      HarnessSuccessBodySchemas['session.inspect'].safeParse(failedInspection.body).success
    ).toBe(true);
    expect(failedInspection.body).not.toHaveProperty('nativeEvidence');
  });

  it('passes one stop deadline with a reserved cleanup tail to the adapter', async () => {
    const f = harnessFixture();
    const entered = observation();
    let deadline: import('./lifecycle-deadline.js').LifecycleDeadline | undefined;
    let finish!: () => void;
    const open = f.fake.adapter.openSession;
    vi.spyOn(f.fake.adapter, 'openSession').mockImplementation(async (input) => {
      const binding = await open(input);
      return {
        ...binding,
        startTurn: async (input) => {
          const turn = await binding.startTurn(input);
          return {
            ...turn,
            interrupt: async (enclosing) => {
              deadline = enclosing;
              entered.resolve();
              await new Promise<void>((resolve) => {
                finish = resolve;
              });
              await turn.interrupt(enclosing);
            },
          };
        },
      };
    });
    await f.open('launch_00000000-0000-7d9b-8598-5f5520f7c847');
    f.fake.script.push({ kind: 'hold' });
    const clock = controlSchedulingTime();
    let interruption: ReturnType<typeof f.send> | undefined;
    try {
      await f.start(
        'launch_00000000-0000-7d9b-8598-5f5520f7c847',
        'tu_00000000-0000-76aa-848a-d7a68cae2589'
      );
      interruption = f.send('turn.interrupt', {
        ...f.selector('launch_00000000-0000-7d9b-8598-5f5520f7c847'),
        leaseId: 'lease-tu_00000000-0000-76aa-848a-d7a68cae2589',
        purpose: 'interrupt',
        turnId: 'tu_00000000-0000-76aa-848a-d7a68cae2589',
      });
      await entered.promise;
      expect(deadline).toBeDefined();
      expect(deadline!.remainingMs()).toBe(10_000);
      expect(deadline!.workRemainingMs()).toBe(6_000);
      await clock.advance(6_000);
      expect(deadline!.workRemainingMs()).toBe(0);
      expect(deadline!.remainingMs()).toBe(4_000);
      await clock.advance(4_000);
      await interruption;
      expect(
        await f.send('session.inspect', f.selector('launch_00000000-0000-7d9b-8598-5f5520f7c847'))
      ).toMatchObject({
        body: { cleanupState: 'unknown', state: 'failed' },
      });
      expect(deadline!.remainingMs()).toBe(0);
    } finally {
      finish?.();
      await clock.advance(10_000);
      if (interruption) await interruption;
      clock.restore();
    }
  });

  it('caps worker-control recovery requests by the same remaining outage budget', async () => {
    const clock = controlSchedulingTime();
    const failed = observation();
    const held = observation();
    const controller = new AbortController();
    let time = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => time);
    let requests = 0;
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      lineage: {
        launchId: 'launch_00000000-0000-79c9-966e-d16fa517d688',
        packageSnapshotId: 'package-tail',
        requestId: null,
        threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
        turnId: 'tu_00000000-0000-7b81-ad78-531a4942d24d',
        workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
      },
      token: 'control',
      fetch: async (_url, init) => {
        requests += 1;
        if (requests === 1) {
          failed.resolve();
          return { ok: false, status: 503, text: async () => '{}' };
        }
        held.resolve();
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      },
    });
    client.enablePostLaunchRecovery();
    let finished = false;
    const outcome = client
      .recordHeartbeat({ status: 'running' }, controller.signal)
      .catch(() => undefined)
      .finally(() => {
        finished = true;
      });
    try {
      await failed.promise;
      // Let the retry owner record its first failure at the original clock anchor.
      await clock.advance(0);
      time = 299_750;
      await clock.advance(250);
      await held.promise;
      time = 300_000;
      await clock.advance(250);
      expect(finished).toBe(true);
      expect(requests).toBe(2);
    } finally {
      controller.abort(new Error('fixture-complete'));
      await outcome;
      vi.restoreAllMocks();
      clock.restore();
    }
  });

  it('caps each private request by the enclosing outage deadline instead of restarting its timeout', async () => {
    const clock = controlSchedulingTime();
    const controller = new AbortController();
    const firstRequest = observation();
    const secondRequest = observation();
    let time = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => time);
    let requests = 0;
    loopFixture.client = {
      ready: Promise.resolve(),
      close: async () => undefined,
      harnessControlFetch: async (_path: string, init: { signal: AbortSignal }) => {
        requests += 1;
        if (requests === 1) {
          time = 299_500;
          firstRequest.resolve();
          return { ok: false, status: 503, text: async () => '' };
        }
        time = 299_750;
        secondRequest.resolve();
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        });
      },
    } as unknown as SandboxIntegrationClient;
    let finished = false;
    const run = runWorkerHarness({
      report: TEST_WORKER_LIVE_REPORT,
      signal: controller.signal,
    });
    const outcome = run
      .catch(() => undefined)
      .finally(() => {
        finished = true;
      });
    try {
      await firstRequest.promise;
      // Controlled elapsed time leaves just one retry interval and a partial request window.
      time = 299_750;
      await clock.advance(250);
      await secondRequest.promise;
      expect(performance.now()).toBe(299_750);
      time = 300_000;
      await clock.advance(250);
      expect(finished).toBe(true);
      expect(requests).toBe(2);
    } finally {
      controller.abort(new Error('fixture-complete'));
      await outcome;
      vi.restoreAllMocks();
      clock.restore();
    }
  });
});

describe('launch_00000000-0000-7365-a591-c8020c856a67 public native environment', () => {
  // Exact child bootstrap names from pinned OpenShell child_env.rs; use distinct CA paths.
  const managedBootstrap = {
    ALL_PROXY: 'http://10.200.0.1:3128',
    HTTP_PROXY: 'http://10.200.0.1:3128',
    HTTPS_PROXY: 'http://10.200.0.1:3128',
    NO_PROXY: '127.0.0.1,localhost,::1',
    http_proxy: 'http://10.200.0.1:3128',
    https_proxy: 'http://10.200.0.1:3128',
    no_proxy: '127.0.0.1,localhost,::1',
    grpc_proxy: 'http://10.200.0.1:3128',
    NODE_USE_ENV_PROXY: '1',
    NODE_EXTRA_CA_CERTS: '/etc/openshell-tls/openshell-ca.pem',
    DENO_CERT: '/etc/openshell-tls/openshell-ca.pem',
    SSL_CERT_FILE: '/etc/openshell-tls/ca-bundle.pem',
    REQUESTS_CA_BUNDLE: '/etc/openshell-tls/ca-bundle.pem',
    CURL_CA_BUNDLE: '/etc/openshell-tls/ca-bundle.pem',
    GIT_SSL_CAINFO: '/etc/openshell-tls/ca-bundle.pem',
  };

  it.each<Record<string, string>>([{}, { HELLO_NATIVE: 'hello', EMPTY_NATIVE: '' }])(
    'preserves every managed proxy/TLS bootstrap value with public map %j',
    async (nativeEnvironment) => {
      const f = harnessFixture({
        environment: { ...managedBootstrap, UNRELATED_HOST_SETTING: 'host-only' },
      });
      expect(
        await f.open('launch_00000000-0000-7e6b-9e5f-56743ec556be', { nativeEnvironment })
      ).toMatchObject({
        disposition: 'succeeded',
      });
      const environment = f.fake.residents[0]!.input.environment;
      for (const [name, value] of Object.entries(managedBootstrap))
        expect.soft(environment[name], name).toBe(value);
      expect(environment).toMatchObject(nativeEnvironment);
      expect(environment).not.toHaveProperty('UNRELATED_HOST_SETTING');
    }
  );

  it.each(Object.keys(managedBootstrap))(
    'refuses public and runtime-env override of managed bootstrap %s before child creation',
    async (name) => {
      for (const extra of [
        { nativeEnvironment: { [name]: 'untrusted' } },
        { runtimeEnvironment: { [name]: 'untrusted' } },
      ]) {
        const f = harnessFixture({ environment: managedBootstrap });
        expect(await f.open('launch_00000000-0000-79fc-bd0a-8bf48c7b5215', extra)).toMatchObject({
          disposition: 'refused',
          body: { reasonCode: 'unsupported' },
        });
        expect(f.fake.residents).toHaveLength(0);
        expect(f.integration.loopbacks.size).toBe(0);
      }
    }
  );

  it.each<{
    nativeEnvironment?: Record<string, string>;
    runtimeEnvironment?: Record<string, string>;
  }>([
    { nativeEnvironment: { HOME: '/user' } },
    { nativeEnvironment: { OPENKIT_ROUTE: 'user' } },
    { nativeEnvironment: { SETTING: 'public' }, runtimeEnvironment: { SETTING: 'credential' } },
  ])(
    'refuses protected or credential-colliding public delivery before child creation: %j',
    async (extra) => {
      const f = harnessFixture();
      expect(await f.open('launch_00000000-0000-7446-a6b2-77ec480a07fc', extra)).toMatchObject({
        disposition: 'refused',
      });
      expect(f.fake.residents).toHaveLength(0);
    }
  );

  it.each(['missing', 'different', 'extra', 'omitted-package'] as const)(
    'refuses %s session/AEP public delivery before native work',
    async (variant) => {
      const f = harnessFixture();
      await f.open(
        'launch_00000000-0000-7446-a6b2-77ec480a07fc',
        variant === 'missing' ? {} : { nativeEnvironment: { SETTING: 'session' } }
      );
      f.writePackage(
        'launch_00000000-0000-7446-a6b2-77ec480a07fc',
        'tu_00000000-0000-7982-9f56-89708739a5cb'
      );
      const pkg = JSON.parse(
        readFileSync(f.packagePath('launch_00000000-0000-7446-a6b2-77ec480a07fc'), 'utf8')
      );
      if (variant !== 'omitted-package')
        pkg.runtime.environment = {
          imageDigest: `sha256:${'a'.repeat(64)}`,
          defaultsDigest: `sha256:${'b'.repeat(64)}`,
          values:
            variant === 'different'
              ? { SETTING: 'changed' }
              : variant === 'extra'
                ? { SETTING: 'session', EXTRA: '' }
                : { SETTING: 'session' },
        };
      writeFileSync(
        f.packagePath('launch_00000000-0000-7446-a6b2-77ec480a07fc'),
        JSON.stringify(pkg)
      );
      expect(
        await f.send(
          'turn.start',
          f.startBody(
            'launch_00000000-0000-7446-a6b2-77ec480a07fc',
            'tu_00000000-0000-7982-9f56-89708739a5cb'
          )
        )
      ).toMatchObject({
        disposition: 'refused',
      });
      expect(f.fake.residents[0]?.turns).toHaveLength(0);
    }
  );

  it('checks exact values on every Turn and never mutates an already resident map', async () => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-7446-a6b2-77ec480a07fc', {
      nativeEnvironment: { SETTING: 'session', EMPTY: '' },
    });
    f.writePackage(
      'launch_00000000-0000-7446-a6b2-77ec480a07fc',
      'tu_00000000-0000-7982-9f56-89708739a5cb'
    );
    const pkg = JSON.parse(
      readFileSync(f.packagePath('launch_00000000-0000-7446-a6b2-77ec480a07fc'), 'utf8')
    );
    pkg.runtime.environment = {
      imageDigest: `sha256:${'a'.repeat(64)}`,
      defaultsDigest: `sha256:${'b'.repeat(64)}`,
      values: { EMPTY: '', SETTING: 'session' },
      inertMetadata: true,
    };
    writeFileSync(
      f.packagePath('launch_00000000-0000-7446-a6b2-77ec480a07fc'),
      JSON.stringify(pkg)
    );
    expect(
      await f.send(
        'turn.start',
        f.startBody(
          'launch_00000000-0000-7446-a6b2-77ec480a07fc',
          'tu_00000000-0000-7982-9f56-89708739a5cb'
        )
      )
    ).toMatchObject({
      disposition: 'succeeded',
    });
    await f.settle('launch_00000000-0000-7446-a6b2-77ec480a07fc');
    f.writePackage(
      'launch_00000000-0000-7446-a6b2-77ec480a07fc',
      'tu_00000000-0000-74a4-be6b-7e0d730e577e'
    );
    const changed = JSON.parse(
      readFileSync(f.packagePath('launch_00000000-0000-7446-a6b2-77ec480a07fc'), 'utf8')
    );
    changed.runtime.environment = {
      ...pkg.runtime.environment,
      values: { SETTING: 'changed', EMPTY: '' },
    };
    writeFileSync(
      f.packagePath('launch_00000000-0000-7446-a6b2-77ec480a07fc'),
      JSON.stringify(changed)
    );
    expect(
      await f.send(
        'turn.start',
        f.startBody(
          'launch_00000000-0000-7446-a6b2-77ec480a07fc',
          'tu_00000000-0000-74a4-be6b-7e0d730e577e'
        )
      )
    ).toMatchObject({
      disposition: 'refused',
    });
    expect(f.fake.residents[0]?.input.environment.SETTING).toBe('session');
    expect(f.fake.residents[0]?.turns).toHaveLength(1);
  });

  it('applies benign and empty values only to the addressed child', async () => {
    const f = harnessFixture();
    const opened = await f.open('launch_00000000-0000-7446-a6b2-77ec480a07fc', {
      nativeEnvironment: { HELLO_NATIVE: 'hello', EMPTY_NATIVE: '' },
    });
    expect(opened.disposition).toBe('succeeded');
    await f.open('launch_00000000-0000-7ab7-b38f-79a3e328c12f', {
      threadId: 'th_00000000-0000-7c33-b001-514907f3409a',
    });
    expect(f.fake.residents[0]?.input.environment.HELLO_NATIVE).toBe('hello');
    expect(f.fake.residents[0]?.input.environment.EMPTY_NATIVE).toBe('');
    expect(f.fake.residents[1]?.input.environment.HELLO_NATIVE).toBeUndefined();
    expect(process.env.HELLO_NATIVE).toBeUndefined();
  });
});

it('projects canonical effort and empty advertised levels while parsing a per-Turn package', async () => {
  const f = harnessFixture();
  await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
  f.writePackage(
    'launch_00000000-0000-75b0-a387-3019b80ed6d1',
    'tu_00000000-0000-7e49-8268-e35715b55d0c'
  );
  const pkg = JSON.parse(
    readFileSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
  );
  pkg.llm.reasoningEffort = 'none';
  pkg.llm.routes[0].reasoningEffortLevels = [];
  writeFileSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), JSON.stringify(pkg));
  expect(
    await f.send(
      'turn.start',
      f.startBody(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    )
  ).toMatchObject({
    disposition: 'succeeded',
  });
  await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
  expect(f.fake.residents[0]?.turns).toHaveLength(1);
  expect(f.fake.residents[0]?.turns[0]?.reasoningEffort).toBe('none');
  expect(f.fake.residents[0]?.turns[0]?.allowedLlmRoutes[0]?.reasoningEffortLevels).toEqual([]);
});

it.each(['turn', 'route'])(
  'rejects an unknown %s effort before native Turn effects',
  async (where) => {
    const f = harnessFixture();
    await f.open('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    f.writePackage(
      'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      'tu_00000000-0000-7e49-8268-e35715b55d0c'
    );
    const pkg = JSON.parse(
      readFileSync(f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'), 'utf8')
    );
    if (where === 'turn') pkg.llm.reasoningEffort = 'ultra';
    else pkg.llm.routes[0].reasoningEffortLevels = ['ultra'];
    writeFileSync(
      f.packagePath('launch_00000000-0000-75b0-a387-3019b80ed6d1'),
      JSON.stringify(pkg)
    );
    await f.send(
      'turn.start',
      f.startBody(
        'launch_00000000-0000-75b0-a387-3019b80ed6d1',
        'tu_00000000-0000-7e49-8268-e35715b55d0c'
      )
    );
    await f.settle('launch_00000000-0000-75b0-a387-3019b80ed6d1');
    expect(f.fake.residents[0]?.turns).toHaveLength(0);
  }
);

describe('Harness same-Turn live steer', () => {
  it('rechecks the exact active lineage and digest before one native admission', async () => {
    const native = vi.fn(
      async (input: import('./adapter-registry.js').WorkerResidentSteerInput) => ({
        disposition: 'accepted' as const,
        inputItemId: input.inputItemId,
        inputDigest: input.inputDigest,
      })
    );
    const fake = fakeAdapter({ steer: native });
    fake.script.push({ kind: 'hold' });
    const f = harnessFixture({ adapter: fake });
    const launchId = fixtureId('launch', 'steer');
    const turnId = fixtureId('tu', 'steer');
    await f.open(launchId);
    expect((await f.start(launchId, turnId)).disposition).toBe('succeeded');
    const start = f.startBody(launchId, turnId);
    const input = '  exact text\n';
    const body = {
      ...f.selector(launchId),
      workspaceId: start.workspaceId,
      threadId: start.threadId,
      turnId,
      leaseId: start.leaseId,
      packageSnapshotId: start.packageSnapshotId,
      turnSequence: start.turnSequence,
      inputItemId: 'it_00000000-0000-7000-8000-000000000801',
      input,
      inputDigest: sha256(input),
    };
    for (const patch of [
      { turnId: fixtureId('tu', 'other-steer') },
      { leaseId: 'wrong' },
      { packageSnapshotId: 'wrong' },
      { turnSequence: 9 },
      { threadId: fixtureId('th', 'wrong-steer') },
      { inputDigest: 'f'.repeat(64) },
    ]) {
      expect((await f.send('turn.steer', { ...body, ...patch })).disposition).toBe('refused');
    }
    expect(native).not.toHaveBeenCalled();
    expect(await f.send('turn.steer', body)).toMatchObject({
      disposition: 'succeeded',
      body: {
        state: 'accepted',
        turnId,
        inputItemId: body.inputItemId,
        inputDigest: body.inputDigest,
      },
    });
    expect(native).toHaveBeenCalledTimes(1);
    expect(native.mock.calls[0]![0]).toEqual({
      inputItemId: body.inputItemId,
      inputDigest: body.inputDigest,
      input,
    });
    await f.send('turn.interrupt', {
      ...f.selector(launchId),
      turnId,
      leaseId: start.leaseId,
      purpose: 'interrupt',
    });
    expect(await f.send('turn.steer', body)).toMatchObject({
      disposition: 'refused',
      body: { reasonCode: 'stale' },
    });
    expect(native).toHaveBeenCalledTimes(1);
  });
  it.each(['unknown', 'lost-response', 'wrong-input'] as const)(
    'fences native uncertainty without another steer or successor work: %s',
    async (fault) => {
      const native = vi.fn(
        async (input: import('./adapter-registry.js').WorkerResidentSteerInput) => {
          if (fault === 'lost-response') throw new Error('Injected native response loss.');
          if (fault === 'unknown')
            return { disposition: 'unknown' as const, reasonCode: 'outcome_unknown' as const };
          return {
            disposition: 'accepted' as const,
            inputItemId: fixtureId('it', 'wrong-native-steer'),
            inputDigest: input.inputDigest,
          };
        }
      );
      const fake = fakeAdapter({ steer: native });
      fake.script.push({ kind: 'hold' });
      const f = harnessFixture({ adapter: fake });
      const launchId = fixtureId('launch', `uncertain-steer-${fault}`);
      const turnId = fixtureId('tu', `uncertain-steer-${fault}`);
      await f.open(launchId);
      expect((await f.start(launchId, turnId)).disposition).toBe('succeeded');
      const start = f.startBody(launchId, turnId);
      const input = 'Exact original instruction';
      const body = {
        ...f.selector(launchId),
        workspaceId: start.workspaceId,
        threadId: start.threadId,
        turnId,
        leaseId: start.leaseId,
        packageSnapshotId: start.packageSnapshotId,
        turnSequence: start.turnSequence,
        inputItemId: fixtureId('it', `uncertain-steer-${fault}`),
        input,
        inputDigest: sha256(input),
      };
      try {
        expect(await f.send('turn.steer', body)).toMatchObject({
          disposition: 'unknown',
          body: { reasonCode: 'outcome_unknown' },
        });
        expect((await f.send('turn.steer', body)).disposition).toBe('refused');
        expect(
          (await f.start(launchId, fixtureId('tu', `successor-after-${fault}`))).disposition
        ).toBe('refused');
        expect(native).toHaveBeenCalledTimes(1);
        expect(fake.residents[0]!.turns).toHaveLength(1);
      } finally {
        await f.send('turn.interrupt', {
          ...f.selector(launchId),
          turnId,
          leaseId: start.leaseId,
          purpose: 'interrupt',
        });
      }
    }
  );
});

/**
 * Builds current version 1 wire metadata for an isolated Worker plumbing test. The Vault entries below
 * are syntax-only package projections, not Core grants, Policy evidence or permission proofs.
 * Only the resident and the external Integration response are scripted; Harness and Turn owners run.
 */
function nativeLoginHolderFixture(mode: 'harness' | 'gateway' = 'harness') {
  const f = harnessFixture();
  const launchId = allocateEntityId('launch');
  const turnId = allocateEntityId('tu');
  const threadId = f.startBody(launchId, turnId).threadId;
  const workspaceId = f.startBody(launchId, turnId).workspaceId;
  const vaultId = allocateEntityId('vault');
  const grantId = allocateEntityId('grant');
  const residents = f.fake;
  const harness = new WorkerHarness({
    adapters: { codex: residents.adapter },
    environment: {},
    integration: f.integration.client,
    threadRootDirectory: f.nativeRoot,
    rootDirectory: f.privateRoot,
    sandboxRoot: f.sandboxRoot,
  });
  let sequence = 0;
  const send = (
    operation: Parameters<WorkerHarness['handle']>[0]['operation'],
    body: Readonly<Record<string, unknown>>
  ) =>
    harness.handle({
      body,
      harnessInstanceId: 'native-holder',
      operation,
      operationId: sha256(`${f.root}:native-holder:${sequence}`),
      schemaVersion: 2,
      sequence: sequence++,
    });
  const writePackage = (currentTurnId = turnId) => {
    const transcriptRoot = `/openkit/threads/${threadId}/codex/capture/${currentTurnId}`;
    const routes = ['logical-first', 'logical-preferred'].map((id) =>
      mode === 'harness'
        ? {
            id,
            model: 'gpt-5.1-codex',
            providerInstanceId: 'native-metadata',
            credentialVisibility: 'runtime-token',
            endpoint: {
              kind: 'openai-compatible',
              workerBaseUrl: 'https://chatgpt.com/backend-api',
            },
            modelParameters: {
              contextWindow: 128_000,
              maxOutputTokens: 16_000,
              inputModalities: ['text', 'image'],
              reasoning: true,
            },
          }
        : {
            id: `gateway-${id}`,
            model: id,
            providerInstanceId: 'gateway-metadata',
            credentialVisibility: 'placeholder',
            endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
          }
    );
    const value = AgentEnvironmentPackageSchema.parse({
      schemaVersion: 1,
      packageId: 'aepkg_native_holder',
      snapshotId: `package-${currentTurnId}`,
      createdAt: '2026-11-09T00:00:00.000Z',
      scope: {
        workspaceId,
        threadId,
        turnId: currentTurnId,
        launchId,
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        requestId: `request-${currentTurnId}`,
      },
      agent: {
        agentId: 'codex-holder',
        profileId: null,
        displayName: 'Codex holder',
        runtimeKind: 'codex',
        runtimeVersion: '0.180.0',
        instructions: [],
        capabilityRequests: [],
      },
      runtime: {
        image: { kind: 'reference', ref: `fixture@sha256:${DIGEST}`, pullPolicy: 'never' },
        binaries: [
          { id: 'node', path: '/usr/local/bin/node' },
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'codex-native', path: '/usr/local/lib/codex/bin/codex' },
        ],
        command: {
          argv: ['openkit-worker-shim'],
          workingDirectory: f.sandboxRoot,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
        process: { user: 'openkit-worker', group: 'openkit-worker', umask: '0022' },
        session: { reuse: 'never', resumeHandleRef: null },
      },
      workspace: { root: f.sandboxRoot, inputs: [], generatedFiles: [], outputs: [] },
      supply: { skills: [], mcpServers: [], services: [] },
      control: {
        protocol: 'openkit-worker-control-v1',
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
        transcript: {
          root: transcriptRoot,
          eventsPath: `${transcriptRoot}/events.jsonl`,
          itemsPath: `${transcriptRoot}/items.jsonl`,
          flush: 'line',
          import: 'turn-end',
          required: true,
        },
        channels: { events: 'batch', artifacts: 'batch', heartbeats: true, logs: 'summary-only' },
        events: ['worker.ready', 'turn.started', 'turn.completed'],
        adapter: { kind: 'openkit-worker-shim', targetRuntime: 'codex' },
      },
      capabilities: { protocol: 'openkit-worker-capability-v1', mode: 'disabled', routes: [] },
      credentials: {
        declarations:
          mode === 'harness'
            ? [
                {
                  id: 'login',
                  requirementId: 'login',
                  vaultGrantId: grantId,
                  visibility: 'runtime-token',
                  consumer: 'codex-login',
                },
              ]
            : [],
      },
      vault: {
        references: mode === 'harness' ? [{ id: vaultId, kind: 'runtime-ref' }] : [],
        grants: mode === 'harness' ? [{ id: grantId, vaultRefId: vaultId, scope: 'launch' }] : [],
      },
      policy: {
        snapshotId: 'isolated-holder',
        filesystem: { default: 'deny', rules: [] },
        network: { default: 'deny', rules: [] },
        process: { default: 'deny', rules: [] },
        inference: { allowedProviderInstanceIds: ['native-metadata', 'gateway-metadata'] },
        secrets: { visibility: 'placeholder-only' },
        artifacts: { outputsMustBeDeclared: true },
      },
      llm: { mode, preferredLogicalModelId: 'logical-preferred', routes },
      resources: {},
      observability: {
        captureCoverage: { scope: 'server', value: 'off' },
        audit: { required: true, formats: { preferred: 'ocsf-json' } },
        evidence: { collectBackendLogs: false, collectSessionFiles: false },
      },
      backend: {
        preferred: 'openshell',
        allowedKinds: ['openshell'],
        requiredCapabilities: [],
        degrade: { allowHostMode: false, allowMissingAudit: false },
      },
      extensions: {
        openkit: {
          turnInput: 'Exercise isolated native Login holder plumbing.',
          sessionWorkspace: {
            layout: {
              slots: [
                {
                  kind: 'worktree',
                  access: 'read-write',
                  path: join(f.sandboxRoot, 'worktree'),
                },
              ],
            },
          },
        },
      },
    });
    mkdirSync(join(f.sandboxRoot, 'sessions', launchId, 'config'), { recursive: true });
    writeFileSync(f.packagePath(launchId), JSON.stringify(value));
    return value;
  };
  const open = () =>
    send('session.open', {
      ...f.selector(launchId),
      adapterId: 'codex',
      bindingCompatibilityKey: DIGEST,
      capabilityLoopbackCredential: credential(`capability-${launchId}`),
      inferenceLoopbackCredential: credential(`inference-${launchId}`),
      openAllowanceMs: 60_000,
      effectiveSetupGeneration: 1,
      resume: null,
      threadId,
      workspaceId,
    });
  const settle = async () => {
    await vi.waitFor(
      async () => {
        const inspected = await send('session.inspect', f.selector(launchId));
        expect(inspected.body.state).not.toBe('active');
      },
      { interval: 10, timeout: 5_000 }
    );
  };
  return {
    ...f,
    launchId,
    turnId,
    threadId,
    workspaceId,
    harness,
    send,
    writePackage,
    open,
    settle,
    close: () => send('session.close', f.selector(launchId)),
  };
}

describe('current version 1 native Login holder plumbing (isolated, not Core authorization)', () => {
  it('joins logical IDs to the preferred native route and permits one native model for two logical IDs', async () => {
    const f = nativeLoginHolderFixture();
    f.writePackage();
    try {
      expect((await f.open()).disposition).toBe('succeeded');
      const started = await f.send('turn.start', f.startBody(f.launchId, f.turnId));
      expect(started.disposition).toBe('succeeded');
      await f.settle();
      const turn = f.fake.residents[0]?.turns[0];
      expect(turn?.llmRoute.id).toBe('logical-preferred');
      expect(turn?.llmRoute.model).toBe('gpt-5.1-codex');
      expect(turn?.allowedLlmRoutes.map((route) => [route.id, route.model])).toEqual([
        ['logical-first', 'gpt-5.1-codex'],
        ['logical-preferred', 'gpt-5.1-codex'],
      ]);
      expect(turn?.llmRoute.endpoint).toEqual({
        kind: 'openai-compatible',
        workerBaseUrl: 'https://chatgpt.com/backend-api',
      });
    } finally {
      await f.close();
    }
  });

  it('installs an idle native holder and uses only the active Turn control token for private login exchanges', async () => {
    const f = nativeLoginHolderFixture();
    f.writePackage();
    const privateAccess = {
      accessToken: 'synthetic-private-holder-access',
      accountId: 'synthetic-private-holder-account',
      planType: 'plus',
      receiptId: 'synthetic-holder-delivery',
      materialGeneration: 1,
    };
    const exchanges: Array<{
      kind: unknown;
      method: string;
      authenticated: boolean;
      currentContext: boolean;
    }> = [];
    let currentTurnId = f.turnId;
    const original = f.integration.client.workerControlFetch;
    vi.spyOn(f.integration.client, 'workerControlFetch').mockImplementation(async (url, init) => {
      if (url !== '/worker-control/harness/login') return original(url, init);
      const body: unknown = JSON.parse(init.body);
      const token = f.startBody(f.launchId, currentTurnId).workerControlToken;
      // Check the existing context values without inventing a new wire nesting or grant DTO.
      const contextValues = [
        f.launchId,
        `binding-${f.launchId}`,
        currentTurnId,
        `lease-${currentTurnId}`,
        `package-${currentTurnId}`,
        f.threadId,
        f.workspaceId,
      ];
      exchanges.push({
        kind: isRecord(body) ? body.kind : null,
        method: init.method,
        authenticated:
          init.headers.Authorization === `Bearer ${token}` ||
          init.headers.authorization === `Bearer ${token}`,
        currentContext: contextValues.every((value) => init.body.includes(JSON.stringify(value))),
      });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify(isRecord(body) && body.kind === 'acquire' ? privateAccess : {}),
      };
    });
    try {
      expect((await f.open()).disposition).toBe('succeeded');
      const resident = f.fake.residents[0];
      if (!resident) throw new Error('Isolated resident was not opened.');
      const holder = resident.input.hostManagedLogin;
      expect(holder !== undefined).toBe(true);
      if (!holder) throw new Error('Native holder was not installed.');
      expect(exchanges.length).toBe(0);
      expect(
        await holder.acquire('activate').then(
          () => false,
          () => true
        )
      ).toBe(true);
      expect(
        await holder
          .complete({
            receiptId: privateAccess.receiptId,
            materialGeneration: privateAccess.materialGeneration,
          })
          .then(
            () => false,
            () => true
          )
      ).toBe(true);
      expect(
        await holder
          .observe({
            receiptId: privateAccess.receiptId,
            materialGeneration: privateAccess.materialGeneration,
            observation: { state: 'unknown', windows: [], source: 'native-read' },
          })
          .then(
            () => false,
            () => true
          )
      ).toBe(true);
      expect(exchanges.length).toBe(0);
      for (const reason of ['activate', 'refresh'] as const) {
        if (reason === 'refresh') {
          currentTurnId = allocateEntityId('tu');
          f.writePackage(currentTurnId);
        }
        f.fake.script.push({ kind: 'hold' });
        expect(
          (await f.send('turn.start', f.startBody(f.launchId, currentTurnId))).disposition
        ).toBe('succeeded');
        await vi.waitFor(() => expect(resident.turns.length).toBe(reason === 'activate' ? 1 : 2));
        const access = await holder.acquire(reason);
        expect(
          access.accessToken === privateAccess.accessToken &&
            access.accountId === privateAccess.accountId
        ).toBe(true);
        await holder.complete({
          receiptId: access.receiptId,
          materialGeneration: access.materialGeneration,
        });
        await holder.observe({
          receiptId: access.receiptId,
          materialGeneration: access.materialGeneration,
          observation: { state: 'unknown', windows: [], source: 'native-read' },
        });
        resident.finish('Isolated holder exchange finished.');
        await f.settle();
        expect(
          await holder.acquire('refresh').then(
            () => false,
            () => true
          )
        ).toBe(true);
      }
      expect(exchanges.map((entry) => entry.kind)).toEqual([
        'acquire',
        'complete',
        'observe',
        'acquire',
        'complete',
        'observe',
      ]);
      expect(
        exchanges.every(
          (entry) => entry.method === 'POST' && entry.authenticated && entry.currentContext
        )
      ).toBe(true);
    } finally {
      await f.close();
    }
  });

  it('keeps the Gateway Codex binding free of a native Login holder and preserves its route', async () => {
    const f = nativeLoginHolderFixture('gateway');
    f.writePackage();
    try {
      expect((await f.open()).disposition).toBe('succeeded');
      expect(f.fake.residents[0]?.input.hostManagedLogin === undefined).toBe(true);
      expect((await f.send('turn.start', f.startBody(f.launchId, f.turnId))).disposition).toBe(
        'succeeded'
      );
      await f.settle();
      expect(f.fake.residents[0]?.turns[0]?.llmRoute.model).toBe('logical-preferred');
      expect(f.fake.residents[0]?.turns[0]?.llmRoute.credentialVisibility).toBe('placeholder');
    } finally {
      await f.close();
    }
  });

  it('refuses changed version, root gate, adapter or Gateway fallback intent before native holder effects', async () => {
    for (const corrupt of [
      (pkg: ReturnType<ReturnType<typeof nativeLoginHolderFixture>['writePackage']>) => ({
        ...pkg,
        schemaVersion: 5,
      }),
      (pkg: ReturnType<ReturnType<typeof nativeLoginHolderFixture>['writePackage']>) => ({
        ...pkg,
        requiredFeatures: ['worker.harness-login.v1'],
      }),
      (pkg: ReturnType<ReturnType<typeof nativeLoginHolderFixture>['writePackage']>) => ({
        ...pkg,
        agent: { ...pkg.agent, runtimeKind: 'pi' },
        control: { ...pkg.control, adapter: { ...pkg.control.adapter, targetRuntime: 'pi' } },
      }),
      (pkg: ReturnType<ReturnType<typeof nativeLoginHolderFixture>['writePackage']>) => ({
        ...pkg,
        llm: { ...pkg.llm, mode: 'gateway' },
      }),
    ]) {
      const f = nativeLoginHolderFixture();
      const value = corrupt(f.writePackage());
      writeFileSync(f.packagePath(f.launchId), JSON.stringify(value));
      try {
        expect((await f.open()).disposition).toBe('refused');
        expect(f.fake.residents.length).toBe(0);
      } finally {
        await f.close();
      }
    }
  });
});
