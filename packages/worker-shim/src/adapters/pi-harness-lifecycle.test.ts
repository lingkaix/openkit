// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { request as requestHttp } from 'node:http';
import {
  createServer as createH2Server,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from 'node:http2';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import { workerTurnCapturePaths } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerHarness } from '../harness.js';
import type { SandboxIntegrationClient } from '../integration-client.js';
import { openEphemeralSandboxIntegration } from '../test-support/ephemeral-integration.js';
import { startSyntheticCapability } from '../test-support/pi-capability.js';
import { waitForPiHostReadiness } from '../test-support/pi-host-readiness.js';
import {
  type InferenceReply,
  requestTexts,
  startSyntheticInference,
} from '../test-support/pi-inference.js';
import { WorkerTranscriptWriter } from '../transcript.js';
import {
  createPiResidentAdapter,
  type PiResidentAdapterOptions,
  type PiResidentBinding,
} from './pi.js';

const children = vi.hoisted(
  () =>
    [] as Array<
      import('node:child_process').ChildProcess & {
        realKill: import('node:child_process').ChildProcess['kill'];
      }
    >
);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args) as (typeof children)[number];
      child.realKill = child.kill.bind(child);
      children.push(child);
      return child;
    },
  };
});
// Native exit does not join the parent Harness Turn's terminal transcript writer.
const residentTurns = vi.hoisted(() => [] as Array<Promise<unknown>>);
vi.mock('../turn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../turn.js')>();
  return {
    ...actual,
    runResidentTurn: (...args: Parameters<typeof actual.runResidentTurn>) => {
      const turn = actual.runResidentTurn(...args);
      residentTurns.push(turn);
      return turn;
    },
  };
});
const observations = vi.hoisted(() => ({ getResponses: [] as number[] }));
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) => {
      const server = actual.createServer(...args);
      server.prependListener('request', (request, response) => {
        if (request.method === 'GET')
          response.once('finish', () => observations.getResponses.push(response.statusCode));
      });
      return server;
    },
  };
});
const HOST_BIN = fileURLToPath(
  new URL('../../../pi-runtime-host/src/bin/openkit-pi-runtime-host.ts', import.meta.url)
);
const TIMEOUT = 120_000;
const SCRATCH = '/tmp/openkit-bootstrap';
const DIGEST = 'a'.repeat(64);
function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function credential(seed: string): string {
  return createHash('sha256').update(seed).digest('base64url');
}

function harnessFor(
  root: string,
  integration: SandboxIntegrationClient,
  nativeTarget: URL,
  options: PiResidentAdapterOptions = {}
) {
  const workspaceId = allocateEntityId('ws');
  const sandboxRoot = join(root, 'openkit');
  const nativeRoot = join(root, 'sandbox', 'native');
  const bindings: PiResidentBinding[] = [];
  mkdirSync(sandboxRoot, { recursive: true });
  mkdirSync(nativeRoot, { recursive: true });
  const harness = new WorkerHarness({
    adapters: {
      pi: {
        async openSession(input) {
          let readiness: Promise<void> | undefined;
          const binding = (await createPiResidentAdapter({
            hostCommand: [process.execPath, '--no-warnings', HOST_BIN],
            ...options,
            observeChannel: (channel) => {
              options.observeChannel?.(channel);
              readiness = waitForPiHostReadiness(channel);
            },
          }).openSession({
            ...input,
            loopback: {
              ...input.loopback,
              capabilityBaseUrl: new URL('/capabilities', nativeTarget).href,
              inferenceBaseUrl: new URL('/inference/v1', nativeTarget).href,
            },
          })) as PiResidentBinding;
          bindings.push(binding);
          await readiness;
          return binding;
        },
      },
    },
    environment: { HOME: join(root, 'home'), PATH: process.env.PATH ?? '' },
    integration,
    threadRootDirectory: nativeRoot,
    rootDirectory: join(root, 'private'),
    sandboxRoot,
  });
  let sequence = 0;
  const send = (operation: string, body: Readonly<Record<string, unknown>>) =>
    harness.handle({
      body,
      harnessInstanceId: 'harness-one',
      operation: operation as never,
      operationId: sha256(`${root}:${sequence}:${operation}`),
      schemaVersion: 2,
      sequence: sequence++,
    });
  const selector = (launchId: string) => ({
    launchId,
    harnessHandleId: `binding-${launchId}`,
  });
  const open = (
    launchId: string,
    resume: { digest: string; locator: string } | null = null,
    threadId = 'th_00000000-0000-730e-88b8-d76794f39a2f'
  ) => {
    const config = join(sandboxRoot, 'sessions', launchId, 'config');
    mkdirSync(config, { recursive: true });
    writeFileSync(
      join(config, 'package.json'),
      JSON.stringify({
        scope: { launchId, threadId, workspaceId: workspaceId },
        workspace: { root: sandboxRoot, inputs: [] },
        extensions: { openkit: { sessionWorkspace: { layout: { slots: [] } } } },
      })
    );
    return send('session.open', {
      ...selector(launchId),
      adapterId: 'pi',
      bindingCompatibilityKey: DIGEST,
      capabilityLoopbackCredential: credential(`capability-${launchId}`),
      effectiveSetupGeneration: 1,
      inferenceLoopbackCredential: credential(`inference-${launchId}`),
      openAllowanceMs: 60_000,
      resume,
      threadId,
      workspaceId,
    });
  };
  const run = async (
    turnId: string,
    sequence: number,
    launchId = 'launch_00000000-0000-7f03-8682-76a52604a84a',
    servers: string[] = [],
    capture: 'on' | 'off' = 'off',
    threadId = 'th_00000000-0000-730e-88b8-d76794f39a2f'
  ) => {
    const config = join(sandboxRoot, 'sessions', launchId, 'config');
    mkdirSync(config, { recursive: true });
    writeFileSync(
      join(config, 'package.json'),
      JSON.stringify({
        capabilities: servers.length
          ? {
              mode: 'enabled',
              protocol: 'openkit-worker-capability-v1',
              routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
            }
          : { mode: 'disabled' },
        control: {
          adapter: { kind: 'openkit-worker-shim', targetRuntime: 'pi' },
          bindings: {
            capabilities: {
              pathPrefix: '/capabilities/',
              tokenRef: 'runtime://openkit/capability-token',
            },
            inference: {
              pathPrefix: '/inference/',
              tokenRef: 'runtime://openkit/inference-token',
            },
            workerControl: {
              pathPrefix: '/worker-control/',
              tokenRef: 'runtime://openkit/worker-control-token',
            },
          },
          mode: 'sandbox-integration',
        },
        credentials: { declarations: [] },
        extensions: { openkit: { turnInput: `input for ${turnId}` } },
        llm: {
          mode: 'gateway',
          preferredLogicalModelId: 'model-a',
          routes: [
            {
              credentialVisibility: 'placeholder',
              endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
              id: 'worker-inference',
              model: 'model-a',
              providerInstanceId: 'provider-a',
              modelParameters: {
                contextWindow: 32000,
                maxOutputTokens: 4000,
                inputModalities: ['text'],
                reasoning: false,
              },
            },
          ],
        },
        observability: { captureCoverage: { scope: 'server', value: capture } },
        runtime: {
          command: { argv: ['openkit-worker-shim'], workingDirectory: sandboxRoot },
        },
        scope: {
          launchId: launchId,
          threadId,
          turnId,
          workspaceId,
        },
        snapshotId: `package-${turnId}`,
        supply: { mcpServers: servers.map((id) => ({ id })) },
      })
    );
    return send('turn.start', {
      ...selector(launchId),
      aepRef: join(config, 'package.json'),
      capabilityToken: credential(`capability-token-${turnId}`),
      contextPackageId: `ctxpkg_${turnId}`,
      contextRef: join(sandboxRoot, 'sessions', launchId, 'context'),
      deadline: '2099-01-01T00:00:00.000Z',
      inferenceToken: credential(`inference-token-${turnId}`),
      leaseId: `lease-${turnId}`,
      packageSnapshotId: `package-${turnId}`,
      threadId,
      turnId,
      turnSequence: sequence,
      workerControlToken: credential(`control-token-${turnId}`),
      workspaceId,
    });
  };

  return { bindings, nativeRoot, open, run, sandboxRoot, selector, send };
}

/** Runs the real Integration H2 bridge against synthetic provider/capability endpoints. */
async function fixture(
  reply: (n: number) => InferenceReply,
  options: PiResidentAdapterOptions = {}
) {
  observations.getResponses = [];
  await mkdir(SCRATCH, { recursive: true });
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-harness-lifecycle-')));
  vi.stubEnv('HOME', join(root, 'image-home'));
  const events: string[] = [];
  const finalStatuses: Array<{ lineage: { turnId: string }; body: { status: string } }> = [];
  const upstream: Array<{ path: string; authorization: string; body: string }> = [];
  const heldEventAppends: Array<() => void> = [];
  let holdRunningEventAppendForTurn: string | null = null;
  const inference = await startSyntheticInference((_req, n) => reply(n));
  const capability = await startSyntheticCapability(credential('synthetic-plane'), [
    'openkit-work',
    'openkit-extra',
    '_discovery',
  ]);
  capability.bound = true;
  const bridge = createH2Server();
  const h2Sessions = new Set<ServerHttp2Session>();
  bridge.on('session', (session) => {
    h2Sessions.add(session);
    session.on('error', () => undefined);
  });
  bridge.on('stream', (stream: ServerHttp2Stream, headers) => {
    stream.on('error', () => undefined);
    const path = String(headers[':path']);
    const chunks: Buffer[] = [];
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      upstream.push({ path, body, authorization: String(headers.authorization) });
      events.push(`request:${path}`);
      if (path.startsWith('/worker-control/')) {
        if (path.endsWith('/final-status')) {
          events.push('final');
          finalStatuses.push(JSON.parse(body));
        }
        if (holdRunningEventAppendForTurn) {
          const parsed = JSON.parse(body) as {
            lineage?: { turnId?: string };
            record?: { event?: { type?: string; data?: { status?: string } } };
          };
          if (
            parsed.lineage?.turnId === holdRunningEventAppendForTurn &&
            path.endsWith('/events/append') &&
            parsed.record?.event?.type === 'worker.heartbeat' &&
            parsed.record?.event?.data?.status === 'running' &&
            heldEventAppends.length === 0
          ) {
            heldEventAppends.push(() => {
              if (!stream.destroyed) {
                stream.respond({ ':status': 200, 'content-type': 'application/json' });
                stream.end(JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }));
              }
            });
            return;
          }
        }
        stream.respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end(JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }));
        return;
      }
      const target = path.startsWith('/inference/')
        ? new URL(path, inference.url)
        : new URL(path, capability.base);
      const request = requestHttp(
        target,
        {
          method: String(headers[':method']),
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${credential('synthetic-plane')}`,
          },
        },
        (response) => {
          if (stream.destroyed) {
            response.destroy();
            return;
          }
          stream.respond({
            ':status': response.statusCode ?? 502,
            'content-type': response.headers['content-type'] ?? 'application/json',
          });
          response.pipe(stream);
        }
      );
      request.on('error', () => stream.destroy());
      stream.on('close', () => request.destroy());
      request.end(body);
    });
  });
  const {
    integration,
    integrationTarget: target,
    nativeTarget,
  } = await openEphemeralSandboxIntegration();
  const socket = connect(Number(target.port), target.hostname);
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  bridge.emit('connection', socket);
  await integration.ready;
  const bind = integration.bindTurnRouteTokens.bind(integration);
  integration.bindTurnRouteTokens = (id, tokens) => {
    events.push(`bind:${id}`);
    bind(id, tokens);
  };
  const drain = integration.drainTurn.bind(integration);
  integration.drainTurn = async (id) => {
    events.push('drain-start');
    const cuts = await drain(id, 50);
    events.push('drain-end');
    return cuts;
  };
  const harness = harnessFor(root, integration, nativeTarget, options);
  const close = async () => {
    // A case that blocked the stop gives it back, so the adapter ends its Host itself and close waits for that.
    for (const child of children) child.kill = child.realKill;
    for (const binding of harness.bindings) await binding.close().catch(() => undefined);
    for (const child of children.splice(0)) {
      child.realKill('SIGKILL');
      if (child.exitCode === null && child.signalCode === null)
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
    await Promise.allSettled(residentTurns.splice(0));
    await integration.close();
    socket.destroy();
    for (const session of h2Sessions) session.destroy();
    await capability.close();
    await inference.close();
    await rm(root, { force: true, recursive: true });
  };
  return {
    ...harness,
    root,
    nativeTarget,
    events,
    finalStatuses,
    upstream,
    inference,
    capability,
    integration,
    close,
    holdRunningEventAppend(turnId: string) {
      holdRunningEventAppendForTurn = turnId;
    },
    heldRunningEventAppendCount: () => heldEventAppends.length,
    releaseHeldEventAppends() {
      holdRunningEventAppendForTurn = null;
      for (const release of heldEventAppends.splice(0)) release();
    },
  };
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0)) await close();
});
async function waitIdle(
  f: Awaited<ReturnType<typeof fixture>>,
  id = 'launch_00000000-0000-7f03-8682-76a52604a84a'
) {
  await vi.waitFor(
    async () => {
      const state = await f.send('session.inspect', f.selector(id));
      expect(['open', 'failed']).toContain(state.body.state);
      expect(state.body.cleanupState).toBe('clean');
    },
    { timeout: 20000, interval: 20 }
  );
}

describe('Pi real Integration lifecycle', () => {
  it(
    'qualifies continuity, exact reference, one process, routing and the drain barrier',
    async () => {
      const f = await fixture((n) => ({ text: `answer-${n}` }));
      cleanup.push(f.close);
      const opened = await f.open('launch_00000000-0000-7f03-8682-76a52604a84a');
      expect(opened).toMatchObject({ disposition: 'succeeded' });
      expect(f.capability.log).toHaveLength(0);
      const firstTurn = await f.run(
        'tu_00000000-0000-7e49-8268-e35715b55d0c',
        0,
        'launch_00000000-0000-7f03-8682-76a52604a84a',
        ['openkit-work']
      );
      expect(firstTurn).toMatchObject({ disposition: 'succeeded' });
      await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(1), { timeout: 20000 });
      await waitIdle(f);
      const first = await f.send(
        'session.inspect',
        f.selector('launch_00000000-0000-7f03-8682-76a52604a84a')
      );
      const reference = readFileSync(
        join(
          f.nativeRoot,
          'th_00000000-0000-730e-88b8-d76794f39a2f',
          'pi',
          'launch-references',
          'launch_00000000-0000-7f03-8682-76a52604a84a'
        )
      );
      expect(sha256(reference)).toBe(first.body.nativeHandleDigest);
      expect(
        f.finalStatuses.find(
          (status) => status.lineage.turnId === 'tu_00000000-0000-7e49-8268-e35715b55d0c'
        )
      ).toMatchObject({
        body: { status: 'completed' },
      });
      expect(
        (
          await f.run(
            'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
            1,
            'launch_00000000-0000-7f03-8682-76a52604a84a',
            ['openkit-work']
          )
        ).disposition
      ).toBe('succeeded');
      await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(2), { timeout: 20000 });
      await waitIdle(f);
      expect(
        f.finalStatuses.find(
          (status) => status.lineage.turnId === 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
        )
      ).toMatchObject({
        body: { status: 'completed' },
      });
      expect(requestTexts(f.inference.requests[1]!).join(' ')).toContain(
        'input for tu_00000000-0000-7e49-8268-e35715b55d0c'
      );
      expect(requestTexts(f.inference.requests[1]!).join(' ')).toContain('answer-1');
      expect(f.bindings).toHaveLength(1);
      expect(children).toHaveLength(1);
      expect(
        readFileSync(
          join(
            f.nativeRoot,
            'th_00000000-0000-730e-88b8-d76794f39a2f',
            'pi',
            'launch-references',
            'launch_00000000-0000-7f03-8682-76a52604a84a'
          )
        ).equals(reference)
      ).toBe(true);
      expect(
        (await f.send('session.inspect', f.selector('launch_00000000-0000-7f03-8682-76a52604a84a')))
          .body.nativeHandleDigest
      ).toBe(first.body.nativeHandleDigest);
      expect(f.capability.log.filter((r) => r.method === 'initialize')).toHaveLength(2);
      expect(f.capability.log.filter((r) => r.method === 'tools/list')).toHaveLength(2);
      const requestAt = f.events.findIndex((e) => e.startsWith('request:/inference/'));
      expect(f.events.indexOf('bind:launch_00000000-0000-7f03-8682-76a52604a84a')).toBeLessThan(
        requestAt
      );
      expect(f.events.indexOf('drain-end')).toBeLessThan(f.events.indexOf('final'));
      expect(
        f.upstream.filter((r) => r.path.startsWith('/inference/')).map((r) => r.authorization)
      ).toEqual([
        `Bearer ${credential(`inference-token-${'tu_00000000-0000-7e49-8268-e35715b55d0c'}`)}`,
        `Bearer ${credential(`inference-token-${'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'}`)}`,
      ]);
      const idle = await fetch(new URL('/inference/v1/chat/completions', f.nativeTarget), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential('inference-launch_00000000-0000-7f03-8682-76a52604a84a')}`,
        },
        body: '{}',
      });
      expect(idle.status).toBe(403);
      const sibling = await fetch(new URL('/inference/v1/chat/completions', f.nativeTarget), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential('inference-launch_00000000-0000-7ccb-a600-607d092dffc8')}`,
        },
        body: '{}',
      });
      expect(sibling.status).toBe(401);
      expect(
        (await f.send('session.close', f.selector('launch_00000000-0000-7f03-8682-76a52604a84a')))
          .disposition
      ).toBe('succeeded');
      expect(observations.getResponses).toEqual([405, 405]);
      expect(f.capability.log.some((r) => r.httpMethod === 'GET')).toBe(false);
    },
    TIMEOUT
  );

  it(
    'posts a completed final over a slow capture sink and starts the queued admission',
    async () => {
      const f = await fixture((n) => ({ text: `answer-${n}` }));
      cleanup.push(f.close);
      const first = allocateEntityId('tu');
      const second = allocateEntityId('tu');
      const sessionId = allocateEntityId('launch');
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const releasedSlot = Promise.withResolvers<void>();
      const write = WorkerTranscriptWriter.prototype.writeObservation;
      const sink = vi
        .spyOn(WorkerTranscriptWriter.prototype, 'writeObservation')
        .mockImplementation(async function (this: WorkerTranscriptWriter, observation, body) {
          await write.call(this, observation, body);
          if (observation.fact.kind === 'origin' && observation.fact.phase === 'completed') {
            entered.resolve();
            await held.promise;
          }
        });
      const queued = releasedSlot.promise.then(() => f.run(second, 1, sessionId));
      void queued.catch(() => undefined);
      try {
        expect((await f.open(sessionId)).disposition).toBe('succeeded');
        expect((await f.run(first, 0, sessionId, [], 'on')).disposition).toBe('succeeded');
        await entered.promise;
        expect(f.finalStatuses).toHaveLength(0);
        expect(f.inference.requests).toHaveLength(1);
        await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(1), { timeout: 12_000 });
        expect(f.finalStatuses[0]).toMatchObject({
          lineage: { turnId: first },
          body: {
            status: 'completed',
            diagnostics: {
              runtimeCapture: 'incomplete',
              timeline: expect.stringContaining('"capture_drain"'),
            },
          },
        });
        await waitIdle(f, sessionId);
        releasedSlot.resolve();
        // The second Turn can use the live binding while the previous capture call is still held.
        expect((await queued).disposition).toBe('succeeded');
        held.resolve();
        await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(2), { timeout: 5_000 });
        expect(f.finalStatuses[1]).toMatchObject({
          lineage: { turnId: second },
          body: { status: 'completed' },
        });
      } finally {
        held.resolve();
        sink.mockRestore();
      }
    },
    TIMEOUT
  );

  it(
    'posts only a proved-stop failure for missing native settlement, then runs the queued admission',
    async () => {
      // Accelerate only the production watchdog in the real child. The first inference holds
      // both the SDK prompt promise and its native terminal event.
      const scaleWatchdog = `const real = globalThis.setTimeout;
        globalThis.setTimeout = (callback, delay, ...args) =>
          real(callback, delay === 900000 ? 2000 : delay, ...args);`;
      const f = await fixture((n) => (n === 1 ? { hang: true } : { text: 'successor' }), {
        hostCommand: [
          process.execPath,
          '--no-warnings',
          '--import',
          `data:text/javascript,${encodeURIComponent(scaleWatchdog)}`,
          HOST_BIN,
        ],
      });
      cleanup.push(f.close);
      const first = allocateEntityId('tu');
      const second = allocateEntityId('tu');
      const sessionId = allocateEntityId('launch');
      const successor = allocateEntityId('launch');
      const successorThread = allocateEntityId('th');
      const releasedSlot = Promise.withResolvers<void>();
      const queued = releasedSlot.promise.then(async () => {
        expect((await f.open(successor, null, successorThread)).disposition).toBe('succeeded');
        return f.run(second, 0, successor, [], 'off', successorThread);
      });
      void queued.catch(() => undefined);
      expect((await f.open(sessionId)).disposition).toBe('succeeded');
      expect((await f.run(first, 0, sessionId)).disposition).toBe('succeeded');
      const child = children.at(-1)!;
      child.once('exit', () => f.events.push('timed-out-host-exit'));
      await vi.waitFor(() => expect(f.inference.requests).toHaveLength(1), { timeout: 5_000 });
      expect(f.finalStatuses).toHaveLength(0);
      await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(1), { timeout: 6_000 });
      expect(f.events.indexOf('timed-out-host-exit')).toBeGreaterThanOrEqual(0);
      expect(f.events.indexOf('timed-out-host-exit')).toBeLessThan(f.events.indexOf('final'));
      expect(f.finalStatuses[0]).toMatchObject({
        lineage: { turnId: first },
        body: {
          status: 'failed',
          diagnostics: {
            failureCause: 'pi-terminal-correlation-failed',
            timeline: expect.stringContaining('"host_settlement"'),
          },
        },
      });
      await waitIdle(f, sessionId);
      releasedSlot.resolve();
      expect((await queued).disposition).toBe('succeeded');
      await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(2), { timeout: 5_000 });
      expect(f.finalStatuses[1]).toMatchObject({
        lineage: { turnId: second },
        body: { status: 'completed' },
      });
    },
    TIMEOUT
  );

  it(
    'joins the real Harness terminal writer before closing Integration and removing its tree',
    async () => {
      let channel: Duplex | undefined;
      const f = await fixture(() => ({ hang: true }), {
        observeChannel: (value) => {
          channel = value;
        },
        requestTimeoutMs: 1000,
      });
      let releaseWrite!: () => void;
      const heldWrite = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      let markWriteEntered!: () => void;
      const writeEntered = new Promise<void>((resolve) => {
        markWriteEntered = resolve;
      });
      let terminalWritten = false;
      const realTerminal = WorkerTranscriptWriter.prototype.writeTerminalOutcome;
      const terminal = vi
        .spyOn(WorkerTranscriptWriter.prototype, 'writeTerminalOutcome')
        .mockImplementation(async function (this: WorkerTranscriptWriter, input) {
          markWriteEntered();
          await heldWrite;
          const record = await realTerminal.call(this, input);
          terminalWritten = true;
          return record;
        });
      const realIntegrationClose = f.integration.close.bind(f.integration);
      const integrationClose = vi.spyOn(f.integration, 'close').mockImplementation(async () => {
        expect
          .soft(terminalWritten, 'Integration must outlive the real terminal append')
          .toBe(true);
        // Keep a broken fixture's diagnostic cleanup safe, without hiding the deciding assertion.
        await Promise.allSettled(residentTurns);
        await realIntegrationClose();
      });
      let closing: Promise<void> | undefined;
      const close = () => (closing ??= f.close());
      cleanup.push(async () => {
        releaseWrite();
        try {
          await close();
        } finally {
          terminal.mockRestore();
          integrationClose.mockRestore();
        }
      });
      expect((await f.open('launch_00000000-0000-7f03-8682-76a52604a84a')).disposition).toBe(
        'succeeded'
      );
      expect((await f.run('tu_00000000-0000-7e49-8268-e35715b55d0c', 0)).disposition).toBe(
        'succeeded'
      );
      await vi.waitFor(() => expect(f.inference.requests).toHaveLength(1), { timeout: 20000 });
      channel!.emit(
        'data',
        Buffer.from(
          `${JSON.stringify({
            event: 'turn_settled',
            turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
            outcome: { status: 'future-status' },
            nativeHandle: { state: 'pending' },
            compactionEntryIds: [],
          })}\n`
        )
      );
      await writeEntered;
      await waitIdle(f);
      expect(f.bindings[0]!.childState()).toBe('absent');
      expect(terminalWritten).toBe(false);
      // Releasing a real async append is not its completion; no sleep establishes this ordering.
      releaseWrite();
      await close();
      expect(terminalWritten).toBe(true);
      expect(integrationClose).toHaveBeenCalledTimes(1);
      expect(existsSync(f.root)).toBe(false);
    },
    TIMEOUT
  );

  it.each(
    ['malformed', 'semantic'].flatMap((kind) => [false, true].map((blocked) => ({ kind, blocked })))
  )(
    'unknown $kind settlement blocked=$blocked retains truthful Harness ownership',
    async ({ kind, blocked }) => {
      let channel: Duplex | undefined;
      const f = await fixture(() => ({ hang: true }), {
        observeChannel: (value) => {
          channel = value;
        },
        requestTimeoutMs: 1000,
      });
      cleanup.push(f.close);
      expect((await f.open('launch_00000000-0000-7f03-8682-76a52604a84a')).disposition).toBe(
        'succeeded'
      );
      const started = await f.run('tu_00000000-0000-7e49-8268-e35715b55d0c', 0);
      expect(started, JSON.stringify(started)).toMatchObject({ disposition: 'succeeded' });
      await vi.waitFor(() => expect(f.inference.requests).toHaveLength(1), { timeout: 20000 });
      const child = children.at(-1)!;
      if (blocked) child.kill = () => false;
      child.once('exit', () => f.events.push('exit'));
      const bytes =
        kind === 'malformed'
          ? '{bad json}\n'
          : `${JSON.stringify({
              event: 'turn_settled',
              turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
              outcome: { status: 'future-status' },
              nativeHandle: { state: 'pending' },
              compactionEntryIds: [],
            })}\n`;
      channel!.emit('data', Buffer.from(bytes));
      if (blocked) {
        await vi.waitFor(
          async () =>
            expect(
              (
                await f.send(
                  'session.inspect',
                  f.selector('launch_00000000-0000-7f03-8682-76a52604a84a')
                )
              ).body
            ).toMatchObject({
              cleanupState: 'unknown',
              childState: 'unknown',
            }),
          { timeout: 3000 }
        );
        expect((await f.send('harness.drain', {})).body).toMatchObject({
          state: 'draining',
          activeTurns: 1,
        });
        expect(
          (
            await f.open(
              'launch_00000000-0000-7ccb-a600-607d092dffc8',
              null,
              'th_00000000-0000-779e-b7fd-63d275d430ba'
            )
          ).disposition
        ).toBe('refused');
        expect(
          (
            await f.open(
              'launch_00000000-0000-770b-8a9d-a7fc1ad1b168',
              null,
              'th_00000000-0000-730e-88b8-d76794f39a2f'
            )
          ).disposition
        ).toBe('refused');
        const rival = harnessFor(f.root, f.integration, f.nativeTarget);
        expect(await rival.open('launch_00000000-0000-7c5d-83c3-54f832c04ba5')).toMatchObject({
          disposition: 'refused',
          body: { reasonCode: 'conflict' },
        });
        expect(rival.bindings).toHaveLength(0);
        await vi.waitFor(
          () =>
            expect(
              f.finalStatuses.filter(
                (status) => status.lineage.turnId === 'tu_00000000-0000-7e49-8268-e35715b55d0c'
              )
            ).toHaveLength(1),
          { timeout: 20000 }
        );
        expect(
          f.finalStatuses.find(
            (status) => status.lineage.turnId === 'tu_00000000-0000-7e49-8268-e35715b55d0c'
          )!.body.status
        ).toBe('failed');
        const afterFinal = f.upstream.length;
        expect((await f.run('tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4', 1)).disposition).toBe(
          'refused'
        );
        expect(f.upstream).toHaveLength(afterFinal);
        expect(f.events).not.toContain('drain-start');
      } else {
        await waitIdle(f);
        expect(f.bindings[0]!.childState()).toBe('absent');
        await vi.waitFor(
          () =>
            expect(
              f.finalStatuses.filter(
                (status) => status.lineage.turnId === 'tu_00000000-0000-7e49-8268-e35715b55d0c'
              )
            ).toHaveLength(1),
          { timeout: 20000 }
        );
        expect(
          f.finalStatuses.find(
            (status) => status.lineage.turnId === 'tu_00000000-0000-7e49-8268-e35715b55d0c'
          )!.body.status
        ).toBe('failed');
        if (f.events.includes('drain-start'))
          expect(f.events.indexOf('exit')).toBeLessThan(f.events.indexOf('drain-start'));
        expect((await f.run('tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4', 1)).disposition).toBe(
          'refused'
        );
      }
    },
    TIMEOUT
  );

  it.each(
    ['model', 'tool'].flatMap((stage) =>
      ['invalid', 'silent', 'no-terminal'].flatMap((response) =>
        [false, true].map((blocked) => ({ stage, response, blocked }))
      )
    )
  )(
    'bounded $response interrupt during $stage blocked=$blocked completes its failure decision',
    async ({ stage, response, blocked }) => {
      let channel: Duplex | undefined;
      const f = await fixture(
        (n) =>
          n === 1
            ? { text: 'established' }
            : stage === 'model'
              ? { hang: true }
              : { toolCall: { name: 'mcp__openkit_work__echo', arguments: { text: 'held' } } },
        {
          observeChannel: (value) => {
            channel = value;
          },
          // Keep the first Turn inside the IPC request deadline on loaded runners.
          requestTimeoutMs: 5000,
        }
      );
      cleanup.push(f.close);
      const opened = await f.open('launch_00000000-0000-7f03-8682-76a52604a84a');
      expect(opened, JSON.stringify(opened)).toMatchObject({ disposition: 'succeeded' });
      const established = await f.run(
        'tu_00000000-0000-7e49-8268-e35715b55d0c',
        0,
        'launch_00000000-0000-7f03-8682-76a52604a84a',
        ['openkit-work']
      );
      expect(established, JSON.stringify(established)).toMatchObject({ disposition: 'succeeded' });
      await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(1), { timeout: 20000 });
      await waitIdle(f);
      f.capability.holdToolCall = true;
      await f.run(
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
        1,
        'launch_00000000-0000-7f03-8682-76a52604a84a',
        ['openkit-work']
      );
      await vi.waitFor(
        () =>
          stage === 'model'
            ? expect(f.inference.requests).toHaveLength(2)
            : expect(f.capability.log.some((r) => r.method === 'tools/call')).toBe(true),
        { timeout: 20000 }
      );
      const child = children.at(-1)!;
      if (blocked) child.kill = () => false;
      const write = channel!.write.bind(channel!);
      channel!.write = ((chunk: unknown, ...args: unknown[]) => {
        const request = JSON.parse(String(chunk));
        if (request.op === 'interrupt') {
          if (response !== 'silent')
            setImmediate(() =>
              channel!.emit(
                'data',
                Buffer.from(
                  `${JSON.stringify({
                    id: request.id,
                    ok: true,
                    result: { outcome: response === 'invalid' ? ['interrupted'] : 'interrupted' },
                  })}\n`
                )
              )
            );
          const cb = args.at(-1);
          if (typeof cb === 'function') cb();
          return true;
        }
        return (write as (...args: unknown[]) => boolean)(chunk, ...args);
      }) as Duplex['write'];
      const result = await f.send('turn.interrupt', {
        ...f.selector('launch_00000000-0000-7f03-8682-76a52604a84a'),
        turnId: 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
        leaseId: `lease-${'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'}`,
        purpose: 'interrupt',
      });
      if (blocked) {
        expect(result).toMatchObject({
          disposition: 'refused',
          body: { reasonCode: 'cleanup_required' },
        });
        expect(
          (
            await f.send(
              'session.inspect',
              f.selector('launch_00000000-0000-7f03-8682-76a52604a84a')
            )
          ).body.cleanupState
        ).toBe('unknown');
      } else {
        await waitIdle(f);
        expect(f.bindings[0]!.childState()).toBe('absent');
        expect(
          f.finalStatuses
            .filter((status) => status.lineage.turnId === 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4')
            .every((status) => status.body.status !== 'completed')
        ).toBe(true);
      }
    },
    TIMEOUT
  );

  it(
    'posts failed final status when a failed interrupt arrives behind a held live heartbeat',
    async () => {
      let channel: Duplex | undefined;
      const f = await fixture((n) => (n === 1 ? { text: 'established' } : { hang: true }), {
        observeChannel: (value) => {
          channel = value;
        },
        requestTimeoutMs: 5000,
      });
      cleanup.push(async () => {
        f.releaseHeldEventAppends();
        await f.close();
      });
      const opened = await f.open('launch_00000000-0000-7f03-8682-76a52604a84a');
      expect(opened, JSON.stringify(opened)).toMatchObject({ disposition: 'succeeded' });
      const established = await f.run(
        'tu_00000000-0000-7e49-8268-e35715b55d0c',
        0,
        'launch_00000000-0000-7f03-8682-76a52604a84a',
        ['openkit-work']
      );
      expect(established, JSON.stringify(established)).toMatchObject({ disposition: 'succeeded' });
      await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(1), { timeout: 20000 });
      await waitIdle(f);
      const secondTurnId = 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4';
      const secondTurnEventsPath = join(
        f.nativeRoot,
        relative(
          '/openkit/threads',
          workerTurnCapturePaths('th_00000000-0000-730e-88b8-d76794f39a2f', 'pi', secondTurnId).root
        ),
        'events.jsonl'
      );
      f.holdRunningEventAppend(secondTurnId);
      await f.run(secondTurnId, 1, 'launch_00000000-0000-7f03-8682-76a52604a84a', ['openkit-work']);
      await vi.waitFor(() => expect(f.inference.requests).toHaveLength(2), { timeout: 20000 });
      // Hold the first running heartbeat event-append until a second running heartbeat is durable and queued behind it.
      await vi.waitFor(() => expect(f.heldRunningEventAppendCount()).toBe(1), { timeout: 10000 });
      await vi.waitFor(
        () => {
          const runningHeartbeats = readFileSync(secondTurnEventsPath, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map(
              (line) =>
                JSON.parse(line) as { event?: { type?: string; data?: { status?: string } } }
            )
            .filter(
              (record) =>
                record.event?.type === 'worker.heartbeat' &&
                record.event?.data?.status === 'running'
            );
          expect(runningHeartbeats.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 10000, interval: 10 }
      );
      const interruptSent = Promise.withResolvers<void>();
      const write = channel!.write.bind(channel!);
      channel!.write = ((chunk: unknown, ...args: unknown[]) => {
        const request = JSON.parse(String(chunk));
        if (request.op === 'interrupt') {
          interruptSent.resolve();
          setImmediate(() =>
            channel!.emit(
              'data',
              Buffer.from(
                `${JSON.stringify({
                  id: request.id,
                  ok: true,
                  result: { outcome: ['interrupted'] },
                })}\n`
              )
            )
          );
          const cb = args.at(-1);
          if (typeof cb === 'function') cb();
          return true;
        }
        return (write as (...args: unknown[]) => boolean)(chunk, ...args);
      }) as Duplex['write'];
      const interrupting = f.send('turn.interrupt', {
        ...f.selector('launch_00000000-0000-7f03-8682-76a52604a84a'),
        turnId: secondTurnId,
        leaseId: `lease-${secondTurnId}`,
        purpose: 'interrupt',
      });
      await interruptSent.promise;
      f.releaseHeldEventAppends();
      await interrupting;
      await waitIdle(f);
      expect(f.bindings[0]!.childState()).toBe('absent');
      const secondFinals = f.finalStatuses.filter(
        (status) => status.lineage.turnId === secondTurnId
      );
      expect(secondFinals).toHaveLength(1);
      expect(secondFinals[0]!.body.status).toBe('failed');
    },
    TIMEOUT
  );

  it.each([false, true])(
    'replaces changed MCP supply through an exact successor, rejected start=%s',
    async (rejectedStart) => {
      let channel: Duplex | undefined;
      const f = await fixture((n) => ({ text: `answer-${n}` }), {
        observeChannel: (value) => {
          channel = value;
        },
      });
      cleanup.push(f.close);
      await f.open('launch_00000000-0000-7f03-8682-76a52604a84a');
      await f.run(
        'tu_00000000-0000-7e49-8268-e35715b55d0c',
        0,
        'launch_00000000-0000-7f03-8682-76a52604a84a',
        ['openkit-work']
      );
      await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(1), { timeout: 20000 });
      await waitIdle(f);
      const handle = await f.send(
        'session.inspect',
        f.selector('launch_00000000-0000-7f03-8682-76a52604a84a')
      );
      const reference = readFileSync(
        join(
          f.nativeRoot,
          'th_00000000-0000-730e-88b8-d76794f39a2f',
          'pi',
          'launch-references',
          'launch_00000000-0000-7f03-8682-76a52604a84a'
        )
      );
      if (rejectedStart) {
        const write = vi.spyOn(channel!, 'write');
        expect(
          await f.run(
            'tu_00000000-0000-7eb4-95e8-3f9483ed62e1',
            1,
            'launch_00000000-0000-7f03-8682-76a52604a84a',
            ['openkit-extra']
          )
        ).toMatchObject({
          disposition: 'refused',
          body: {
            reasonCode: 'dependency_failed',
            startupFailure: { stage: 'native_spawn', reason: 'failed' },
          },
        });
        expect(write).not.toHaveBeenCalled();
        write.mockRestore();
      }
      expect(f.inference.requests).toHaveLength(1);
      await waitIdle(f);
      expect(
        (await f.send('session.inspect', f.selector('launch_00000000-0000-7f03-8682-76a52604a84a')))
          .body
      ).toMatchObject({
        state: 'open',
        cleanupState: 'clean',
      });
      expect(
        (await f.send('session.close', f.selector('launch_00000000-0000-7f03-8682-76a52604a84a')))
          .disposition
      ).toBe('succeeded');
      expect(f.bindings[0]!.childState()).toBe('absent');
      const count = f.capability.log.length;
      expect(
        (
          await f.open('launch_00000000-0000-7ccb-a600-607d092dffc8', {
            locator: 'launch_00000000-0000-7f03-8682-76a52604a84a',
            digest: String(handle.body.nativeHandleDigest),
          })
        ).disposition
      ).toBe('succeeded');
      expect(
        (await f.send('session.inspect', f.selector('launch_00000000-0000-7ccb-a600-607d092dffc8')))
          .disposition
      ).toBe('succeeded');
      expect(f.capability.log).toHaveLength(count);
      expect(
        (
          await f.run(
            'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
            0,
            'launch_00000000-0000-7ccb-a600-607d092dffc8',
            ['openkit-extra']
          )
        ).disposition
      ).toBe('succeeded');
      await vi.waitFor(
        () =>
          expect(
            f.finalStatuses.find(
              (status) => status.lineage.turnId === 'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'
            )
          ).toMatchObject({ body: { status: 'completed' } }),
        { timeout: 20000 }
      );
      await waitIdle(f, 'launch_00000000-0000-7ccb-a600-607d092dffc8');
      expect(requestTexts(f.inference.requests[1]!).join(' ')).toContain('answer-1');
      expect(f.inference.requests[1]!.body.tools?.map((t) => t.function.name)).toContain(
        'mcp___discovery__mcp_list_servers'
      );
      expect(f.inference.requests[1]!.body.tools?.map((t) => t.function.name)).not.toContain(
        'mcp__openkit_extra__echo'
      );
      expect(f.inference.requests[1]!.body.tools?.map((t) => t.function.name)).not.toContain(
        'mcp__openkit_work__echo'
      );
      expect(f.capability.log.filter((r) => r.method === 'initialize')).toHaveLength(3);
      expect(
        readFileSync(
          join(
            f.nativeRoot,
            'th_00000000-0000-730e-88b8-d76794f39a2f',
            'pi',
            'launch-references',
            'launch_00000000-0000-7ccb-a600-607d092dffc8'
          )
        ).equals(reference)
      ).toBe(true);
      expect(f.upstream.filter((r) => r.path.startsWith('/inference/')).at(-1)?.authorization).toBe(
        `Bearer ${credential(`inference-token-${'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4'}`)}`
      );
      expect(
        (await f.send('session.close', f.selector('launch_00000000-0000-7ccb-a600-607d092dffc8')))
          .disposition
      ).toBe('succeeded');
    },
    TIMEOUT
  );

  it.each(['model', 'tool'])(
    'closes active real %s work, preserving bytes and ending effects',
    async (kind) => {
      const f = await fixture((n) =>
        n === 1
          ? { text: 'established' }
          : kind === 'model'
            ? { hang: true }
            : { toolCall: { name: 'mcp__openkit_work__echo', arguments: { text: 'held' } } }
      );
      cleanup.push(f.close);
      await f.open('launch_00000000-0000-7f03-8682-76a52604a84a');
      await f.run(
        'tu_00000000-0000-7e49-8268-e35715b55d0c',
        0,
        'launch_00000000-0000-7f03-8682-76a52604a84a',
        ['openkit-work']
      );
      await vi.waitFor(() => expect(f.finalStatuses).toHaveLength(1), { timeout: 20000 });
      await waitIdle(f);
      const reference = JSON.parse(
        readFileSync(
          join(
            f.nativeRoot,
            'th_00000000-0000-730e-88b8-d76794f39a2f',
            'pi',
            'launch-references',
            'launch_00000000-0000-7f03-8682-76a52604a84a'
          ),
          'utf8'
        )
      ) as { path: string };
      const retained = readFileSync(reference.path);
      f.capability.holdToolCall = true;
      await f.run(
        'tu_00000000-0000-7fe3-9c5f-b9c81a62a0b4',
        1,
        'launch_00000000-0000-7f03-8682-76a52604a84a',
        ['openkit-work']
      );
      await vi.waitFor(
        () =>
          kind === 'model'
            ? expect(f.inference.requests).toHaveLength(2)
            : expect(f.capability.log.some((r) => r.method === 'tools/call')).toBe(true),
        { timeout: 20000 }
      );
      // The shared close operation refuses an active Turn. The resident close owns native drain;
      // close it through the held binding, then ask Harness to release the binding.
      expect(
        (await f.send('session.close', f.selector('launch_00000000-0000-7f03-8682-76a52604a84a')))
          .body.reasonCode
      ).toBe('busy');
      const close = f.bindings[0]!.close();
      expect(f.bindings[0]!.close()).toBe(close);
      await close;
      expect(f.bindings[0]!.childState()).toBe('absent');
      await waitIdle(f);
      expect(readFileSync(reference.path).subarray(0, retained.length).equals(retained)).toBe(true);
      const requests = f.inference.requests.length,
        calls = f.capability.log.filter((r) => r.method === 'tools/call').length;
      await Promise.resolve();
      expect(f.inference.requests).toHaveLength(requests);
      expect(f.capability.log.filter((r) => r.method === 'tools/call')).toHaveLength(calls);
    },
    TIMEOUT
  );
});
