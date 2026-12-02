import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, constants, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setImmediate as nextLoop } from 'node:timers/promises';
import { getRequestListener } from '@hono/node-server';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { runWorkerHarness, WorkerHarness } from '../../../../packages/worker-shim/src/harness.js';
import type { SandboxIntegrationClient } from '../../../../packages/worker-shim/src/integration-client.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHostSettled,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  acknowledgeTestExternalWorkspaceConsumer,
  queueTestPreparedHarnessOperation,
  recordTestExecutionAttempt,
} from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  TEST_NANOHOST_PHYSICAL_EPOCH,
  TEST_NANOHOST_PROVIDER_READINESS,
} from '../test-support/nanohost-provider-readiness.js';
import { transitionTestNativeRuntimeTargetFields } from '../test-support/native-environment.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { openTestNativeWorkspace } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  type NanoHostHarnessCommand,
  prepareNanoHostHarnessOperation,
} from './nanohost-harness.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionSemanticRoutes,
} from './nanohost-session-dispatch.js';

import {
  markWorkerBackendWorkspaceHandoffComplete,
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from './worker-backend-sessions.js';
import { createWorkerStorageBinding } from './worker-storage-binding-records.js';

/** Inserts the admitted Sandbox row a Harness create now requires. */
function insertAdmittedSandbox(
  sqlite: Database.Database,
  input: {
    sandboxRuntimeId: string;
    runtimeTargetId: string;
    originPhysicalEpoch: string;
    sandboxBindingRef: string;
    sandboxIntegrationBindingRef: string;
    sandboxCompatibilityKey: string;
    imageDigest: string;
    timestamp: string;
    storageRef: string;
  }
): void {
  sqlite
    .prepare(
      `INSERT INTO sandbox_runtime_records (
        sandbox_runtime_id, runtime_target_id, origin_host_epoch_id, storage_ref, writer_generation,
        schema_version, provider_gateway_ref, provider_workspace, provider_address, provider_mapping_version,
        create_attempt_id, create_operation_id, create_payload_digest, create_principal_ref, create_deadline,
        provider_request_uuid, provider_native_id, release_proof_ref,
        sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest,
        environment_class, max_open_sessions, max_harnesses, max_active_turns,
        lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 1,
        1, 'fixture-gateway', ?, 'nh-fixtureaddress01', 1,
        ?, ?, ?, 'fixture-principal', ?,
        NULL, NULL, NULL,
        ?, ?, ?, ?,
        'fixture', 8, 2, 1,
        'open', 'ready', 'accepting', 'clean', ?, ?
      )`
    )
    .run(
      input.sandboxRuntimeId,
      input.runtimeTargetId,
      input.originPhysicalEpoch,
      input.storageRef,
      input.sandboxBindingRef,
      `create:${input.sandboxBindingRef}`,
      `operation:${input.sandboxBindingRef}`,
      `sha256:${'0'.repeat(64)}`,
      input.timestamp,
      input.sandboxBindingRef,
      input.sandboxIntegrationBindingRef,
      input.sandboxCompatibilityKey,
      input.imageDigest,
      input.timestamp,
      input.timestamp
    );
}

// Inject histogram readings so sibling test load cannot choose the diagnostic oracle.
// Keep real sample arrival to exercise deferred reset and one-shot carry.
const delaySource = vi.hoisted(() => ({ nextSampleMs: 10, resetCount: 0 }));
vi.mock('node:perf_hooks', async (original) => {
  const actual = await original<typeof import('node:perf_hooks')>();
  const native = actual.monitorEventLoopDelay({ resolution: 10 });
  let sampledCount = 0;
  let maximumMs = 0;
  const observeSample = () => {
    if (native.count > sampledCount) {
      sampledCount = native.count;
      maximumMs = Math.max(maximumMs, delaySource.nextSampleMs);
      // A block is one observation. Repeating it after reset would mask a lost carry.
      delaySource.nextSampleMs = 10;
    }
  };
  const histogram = {
    enable: () => native.enable(),
    get count() {
      observeSample();
      return native.count;
    },
    get max() {
      observeSample();
      return maximumMs * 1_000_000;
    },
    reset() {
      native.reset();
      sampledCount = 0;
      maximumMs = 0;
      delaySource.resetCount += 1;
    },
  };
  return { ...actual, monitorEventLoopDelay: () => histogram };
});
const delayHistogram = monitorEventLoopDelay({ resolution: 10 });
delayHistogram.enable();

/** Joins a native sample, optionally after the response window resets, with a bounded failure. */
async function nextDelaySample(previousCount: number, afterReset?: number): Promise<void> {
  const deadline = performance.now() + 2000;
  while (
    (afterReset !== undefined && delaySource.resetCount <= afterReset) ||
    delayHistogram.count <= previousCount
  ) {
    if (performance.now() >= deadline) throw new Error('Event-loop delay sampler did not run.');
    await nextLoop();
  }
}

const transport = vi.hoisted(() => ({ client: null as SandboxIntegrationClient | null }));
vi.mock('../../../../packages/worker-shim/src/integration-client.js', async (original) => ({
  ...(await original<object>()),
  openSandboxIntegration: async () => transport.client!,
}));

/** Explicit gate observation; elapsed wall time cannot stand in for request entry. */
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('Harness delivery localization through real Core and shim owners', () => {
  it.each([
    'cancel-before-dispatch',
    'request-aborted',
    'stream-destroyed',
    'stream-reset',
    'cancel-command',
    'cancel-ended-command',
    'cancel-finished-command',
    'timed-cancel-ended-command',
    'result-before-reset',
    'withhold-result',
    'sampled-event-loop-block',
    'sampled-event-loop-control',
    'sampled-event-loop-before-sample',
  ] as const)(
    'distinguishes %s without redelivery or invented result certainty',
    async (scenario) => {
      const shape =
        scenario === 'timed-cancel-ended-command' || scenario === 'result-before-reset'
          ? 'cancel-ended-command'
          : scenario === 'cancel-finished-command'
            ? 'cancel-command'
            : scenario;
      const sampledDelay = scenario.startsWith('sampled-event-loop-');
      let coreClock = 100;
      const clock =
        scenario === 'timed-cancel-ended-command'
          ? vi.spyOn(performance, 'now').mockImplementation(() => coreClock)
          : undefined;
      const responseDelayResets: number[] = [];
      const log = vi.spyOn(console, 'error').mockImplementation((line) => {
        if (sampledDelay && JSON.parse(String(line)).event === 'worker.harness.response') {
          // Capture this response's window before its deferred reset can run.
          responseDelayResets.push(delaySource.resetCount);
        }
      });
      const write = process.stdout.write.bind(process.stdout);
      const stdout = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(((chunk: string) =>
          chunk === 'OPENKIT_WORKER_SHIM_ENTRY_V1\n'
            ? true
            : write(chunk)) as typeof process.stdout.write);
      const handle = vi.spyOn(WorkerHarness.prototype, 'handle');
      const root = mkdtempSync(join(tmpdir(), 'openkit-lifecycle-diag-'));
      const coreDb = openCoreDb(root);
      onTestFinished(async () => {
        clock?.mockRestore();
        handle.mockRestore();
        stdout.mockRestore();
        log.mockRestore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(root, { recursive: true, force: true });
      });
      applyMigrations(coreDb);
      const storage = await openAdmittedTestNanoHost(coreDb);
      const { owner } = storage.value;
      const harnessLifecycle = owner.harnessTurnLifecycle;
      const readHarness = (columns: string) =>
        readAdmittedTestNanoHostSettled(coreDb, (sqlite) =>
          sqlite.prepare(`SELECT ${columns} FROM harness_instance_records`).get()
        );
      const preparedOperations = new Map<
        string,
        ReturnType<typeof prepareNanoHostHarnessOperation>
      >();
      // Core transport owns the queued identity; the outside admission owner retains its wire body.
      const queueOperation = async (
        input: Parameters<typeof prepareNanoHostHarnessOperation>[1]
      ) => {
        const prepared = prepareNanoHostHarnessOperation(coreDb, input);
        await queueTestPreparedHarnessOperation(coreDb, { ...input, prepared }, harnessLifecycle);
        preparedOperations.set(prepared.command.operationId, prepared);
        return prepared.command;
      };
      const authority = createNanoHostTransportSessionAuthority();
      const target = { deploymentId: 'diag', identityId: 'diag', targetId: 'diag' };
      await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
        ...target,
        observedAt: new Date().toISOString(),
      });
      const dispatch = createNanoHostSessionDispatch({
        coreDb,
        nativeStorage: storage,
        sessionAuthority: authority,
      });
      const app = new Hono<{ Variables: AuthVariables }>();
      const knownCancellation = ['request-aborted', 'stream-destroyed', 'stream-reset'].includes(
        scenario
      );
      let injectedCancellation = false;
      let pollIncoming: import('node:http2').Http2ServerRequest | undefined;
      let restoreCancellation: (() => void) | undefined;
      const pollEntered = gate();
      const releasePoll = gate();
      const pollCompleted = gate();
      const route = dispatch.route.bind(dispatch);
      let firstPoll = true;
      let injectedDelayedSample = false;
      vi.spyOn(dispatch, 'route').mockImplementation(async (connection, request) => {
        await route(connection, request);
        if (request.path.endsWith('/poll') && knownCancellation && !injectedCancellation) {
          // Inject after body collection so each signal reaches the dispatch guard independently.
          injectedCancellation = true;
          const target = scenario === 'request-aborted' ? pollIncoming! : pollIncoming!.stream;
          const field =
            scenario === 'request-aborted'
              ? 'aborted'
              : scenario === 'stream-destroyed'
                ? 'destroyed'
                : 'rstCode';
          const descriptor = Object.getOwnPropertyDescriptor(target, field);
          Object.defineProperty(target, field, {
            configurable: true,
            value: scenario === 'stream-reset' ? constants.NGHTTP2_CANCEL : true,
          });
          restoreCancellation = () => {
            if (descriptor) Object.defineProperty(target, field, descriptor);
            else Reflect.deleteProperty(target, field);
          };
        }
        if (request.path.endsWith('/poll') && firstPoll) {
          firstPoll = false;
          if (shape === 'cancel-before-dispatch') {
            pollEntered.resolve();
            await releasePoll.promise;
          }
          if (sampledDelay) {
            await nextDelaySample(delayHistogram.count);
            const beforeBlock = delayHistogram.count;
            if (scenario === 'sampled-event-loop-block') {
              const until = performance.now() + 1100;
              while (performance.now() < until) {
                /* Inject a synchronous Core block. */
              }
            }
            // A response callback can precede the delayed sample. Join its count explicitly.
            delaySource.nextSampleMs = scenario === 'sampled-event-loop-block' ? 1100 : 10;
            await nextDelaySample(beforeBlock);
            delaySource.nextSampleMs = 10;
          }
          coreClock = 850;
        }
      });
      app.use('/worker-control/harness/poll', async (context, next) => {
        if (scenario === 'sampled-event-loop-before-sample' && !injectedDelayedSample) {
          injectedDelayedSample = true;
          const bindings = context.env as {
            outgoing: import('node:http2').Http2ServerResponse;
          };
          const response = bindings.outgoing;
          // Delay the real completion observer in the same finish event, before the next sample.
          response.prependOnceListener('finish', () => {
            const count = delayHistogram.count;
            const until = performance.now() + 1125;
            while (performance.now() < until) {
              /* The response observer must run before Node can sample this block. */
            }
            expect(delayHistogram.count).toBe(count);
            delaySource.nextSampleMs = 1125;
          });
        }
        pollIncoming = (context.env as { incoming: import('node:http2').Http2ServerRequest })
          .incoming;
        try {
          await next();
        } finally {
          restoreCancellation?.();
          restoreCancellation = undefined;
        }
        pollCompleted.resolve();
      });
      const committed = gate();
      const resultEntered = gate();
      const retried = gate();
      const responseFailed = gate();
      let operationId = '';
      let dispatchedCommand: NanoHostHarnessCommand | undefined;
      let resultAcceptedBeforeReset = false;
      let rawTokens: string[] = [];
      let dispatchCount = 0;
      registerNanoHostSessionSemanticRoutes({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        app,
        coreDb,
        nativeStorage: storage,
        nativeHarnessLifecycle: harnessLifecycle,
        dispatch,
        nanoHostConfig: target,
        harnessCommandDispatched: (command) => {
          const prepared = preparedOperations.get(command.operationId);
          if (!prepared || prepared.command.sequence !== command.sequence)
            throw new Error('Diagnostic fixture lost its exact prepared command.');
          const wireCommand = { ...command, body: prepared.wireBody };
          dispatchCount += 1;
          dispatchedCommand = wireCommand;
          operationId = wireCommand.operationId;
          rawTokens = ['workerControlToken', 'inferenceToken', 'capabilityToken'].map(
            (name) => wireCommand.body[name] as string
          );
          committed.resolve();
          return wireCommand;
        },
        // Model the outside Workspace consumer; this suite proves Core/shim diagnostics, not native execution.
        harnessResultSettled: async () =>
          await acknowledgeTestExternalWorkspaceConsumer(
            coreDb,
            {
              harnessInstanceId: 'diag-harness',
              harnessBindingRef: 'diag-harness-binding',
              workspaceId: testEntityId('ws', 'diag-workspace'),
              turnId: testEntityId('tu', 'diag-turn'),
              timestamp: new Date().toISOString(),
            },
            harnessLifecycle
          ),
      });
      const listener = getRequestListener(app.fetch);
      let admitted = false;
      let preDispatchCancelled = false;
      let holdCommand = shape !== 'withhold-result' && !sampledDelay;
      let baselineListeners: { finish: number; close: number; aborted: number } | undefined;
      let failedResponse: import('node:http2').Http2ServerResponse | undefined;
      let failedRequest: import('node:http2').Http2ServerRequest | undefined;
      const server = createServer((request, response) => {
        if (!admitted) {
          authority.admit({
            connectionGeneration: 1,
            identityId: target.identityId,
            physicalConnection: readNanoHostPhysicalConnectionContext(request)!,
          });
          admitted = true;
        }
        if (request.url === '/worker-control/harness/poll' && holdCommand) {
          holdCommand = false;
          if (shape === 'cancel-command' && scenario !== 'cancel-finished-command') {
            // Hold actual native response completion after the dispatch transaction commits.
            response.end = (() => response) as typeof response.end;
          }
          failedResponse = response;
          failedRequest = request;
          response.once('close', responseFailed.resolve);
        }
        void listener(request, response);
        if (response === failedResponse) {
          // Preserve Hono's cleanup listeners; only the diagnostic observers must detach.
          baselineListeners = {
            finish: response.listenerCount('finish'),
            close: response.listenerCount('close') - 1,
            aborted: request.listenerCount('aborted'),
          };
        }
      });
      let client: ReturnType<typeof connect> | undefined;
      const stop = new AbortController();
      try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('Missing diagnostic test listener.');
        // A zero receive window leaves real end() pending after headers, exercising finish-on-reset.
        client = connect(`http://127.0.0.1:${address.port}`, {
          settings: {
            initialWindowSize: shape === 'cancel-ended-command' ? 0 : 65_535,
          },
        });
        /** Uses real H2 and cancels the physical exchange when the shim cancels its request. */
        const post = async (path: string, body: string, signal?: AbortSignal) => {
          const stream = client!.request({
            ':method': 'POST',
            ':path': path,
            'content-type': 'application/json',
            'x-openkit-integration-binding': 'diag-integration',
            ...(path.endsWith('/poll') ? { 'x-openkit-sandbox-binding': 'diag-turn-binding' } : {}),
          });
          const abort = () => stream.close(constants.NGHTTP2_CANCEL);
          signal?.addEventListener('abort', abort, { once: true });
          try {
            const headers = new Promise<[import('node:http2').IncomingHttpHeaders]>(
              (resolve, reject) => {
                stream.once('response', (headers) => resolve([headers]));
                stream.once('error', reject);
                stream.once('close', () => reject(new TypeError('Injected response reset.')));
              }
            );
            // Cancellation may reject headers while the server-side gate is still joining.
            void headers.catch(() => {});
            stream.end(body);
            if (shape === 'cancel-command' && path.endsWith('/poll') && dispatchCount === 0) {
              await Promise.race([
                committed.promise,
                headers.then(() => {
                  throw new Error('Expected dispatch before command response.');
                }),
              ]);
              stream.close(constants.NGHTTP2_CANCEL);
            }
            if (
              shape === 'cancel-before-dispatch' &&
              path.endsWith('/poll') &&
              !preDispatchCancelled
            ) {
              preDispatchCancelled = true;
              await pollEntered.promise;
              stream.close(constants.NGHTTP2_CANCEL);
              await responseFailed.promise;
              releasePoll.resolve();
            }
            const [received] = await headers;
            if (
              shape === 'cancel-ended-command' &&
              path.endsWith('/poll') &&
              received[':status'] === 200 &&
              (scenario !== 'result-before-reset' || !resultAcceptedBeforeReset)
            ) {
              if (scenario === 'result-before-reset') {
                resultAcceptedBeforeReset = true;
                expect(dispatchedCommand).toBeDefined();
                expect(
                  (
                    await post(
                      '/worker-control/harness/result',
                      JSON.stringify({
                        schemaVersion: 2,
                        harnessInstanceId: dispatchedCommand!.harnessInstanceId,
                        operationId: dispatchedCommand!.operationId,
                        sequence: dispatchedCommand!.sequence,
                        disposition: 'succeeded',
                        body: {
                          state: 'started',
                          nativeHandleState: 'pending',
                          nativeHandleDigest: null,
                        },
                      })
                    )
                  ).status
                ).toBe(204);
                await queueOperation({
                  harnessInstanceId: 'diag-harness',
                  operation: 'session.inspect',
                  timestamp: new Date().toISOString(),
                  body: {
                    agentSessionId: testEntityId('as', 'diag-session'),
                    agentSessionRuntimeBindingId: 'diag-session-binding',
                  },
                });
              }
              coreClock = 1100;
              stream.close(constants.NGHTTP2_CANCEL);
            }
            const chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(Buffer.from(chunk));
            if (stream.rstCode) throw new TypeError('Injected response reset.');
            const text = Buffer.concat(chunks).toString();
            return {
              ok: received[':status'] < 400,
              status: received[':status'] as number,
              text: async () => text,
            };
          } finally {
            signal?.removeEventListener('abort', abort);
          }
        };
        expect(
          (
            await post(
              '/api/nanohost/transport/session/readiness',
              JSON.stringify({
                physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
                ...TEST_NANOHOST_PROVIDER_READINESS,
              })
            )
          ).status
        ).toBe(204);
        const now = new Date().toISOString();
        const sandboxCompatibilityKey = `sha256:${'a'.repeat(64)}`;
        const imageDigest = `sha256:${'f'.repeat(64)}`;
        mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
          const storage = createWorkerStorageBinding(
            { sqlite },
            {
              deploymentId: target.deploymentId,
              layout: {
                family: 'worker',
                version: '1',
                uid: 1000,
                gid: 1000,
                workingDirectory: '/workspace',
                platform: { architecture: 'amd64', os: 'linux' },
                targets: [{ target: '/workspace' }],
              },
              now,
              runtimeTargetId: target.identityId,
              workspaceId: testEntityId('ws', 'diag-workspace'),
            }
          );
          insertAdmittedSandbox(sqlite, {
            storageRef: storage.storageRef,
            sandboxRuntimeId: 'diag-sandbox',
            runtimeTargetId: target.identityId,
            originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
            sandboxBindingRef: 'diag-turn-binding',
            sandboxIntegrationBindingRef: 'diag-integration',
            sandboxCompatibilityKey,
            imageDigest,
            timestamp: now,
          });
        });
        await owner.harnessLifecycle({
          kind: 'runtime.create',
          adapterId: 'codex',
          adapterVersion: '0.166.0',
          harnessBindingRef: 'diag-harness-binding',
          harnessCompatibilityKey: 'b'.repeat(64),
          harnessInstanceId: 'diag-harness',
          imageDigest,
          originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
          sandboxBindingRef: 'diag-turn-binding',
          sandboxCompatibilityKey,
          sandboxIntegrationBindingRef: 'diag-integration',
          sandboxRuntimeId: 'diag-sandbox',
          runtimeTargetId: target.identityId,
          timestamp: now,
        });
        await owner.harnessLifecycle({
          kind: 'session-binding.open',
          agentSessionCompatibilityKey: 'c'.repeat(64),
          agentSessionId: testEntityId('as', 'diag-session'),
          agentSessionRuntimeBindingId: 'diag-session-binding',
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'diag-harness',
          threadId: testEntityId('th', 'diag-thread'),
          timestamp: now,
          workspaceId: testEntityId('ws', 'diag-workspace'),
        });
        ensureLocalUser(coreDb);
        recordWorkspaceOwnerMembership({
          coreDb,
          workspaceId: testEntityId('ws', 'diag-workspace'),
          ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        });
        const entry = createSchedulerAdmissionEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: 'diag-queue',
          requestId: 'diag-request',
          workspaceId: testEntityId('ws', 'diag-workspace'),
          threadId: testEntityId('th', 'diag-thread'),
          turnId: testEntityId('tu', 'diag-turn'),
          inputRef: schedulerFixtureInput(
            testEntityId('ws', 'diag-workspace'),
            testEntityId('tu', 'diag-turn'),
            'Exercise exact private Harness transport delivery'
          ),
          requestedAgentId: 'agent_diag',
          triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
          now: () => now,
        });
        const attemptId = testEntityId('attempt', 'diag-lease');
        recordTestExecutionAttempt(coreDb, {
          entry,
          attemptId,
          agentSessionId: testEntityId('as', 'diag-session'),
          inputRef: 'diag-package',
          bindingRef: 'diag-turn-binding',
          sessionCompatibilityKey: 'c'.repeat(64),
          now: () => now,
        });

        // The admitted turn.start dispatch binds route hashes only under the original Core
        // submission and the acknowledged Native placement/Workspace handoff.
        const agentSessionId = testEntityId('as', 'diag-session');
        const agentSetup = createTestAgentSetup();
        const snapshot = await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'server', value: 'off' },
          agentSetup,
          agentSessionId,
          backend: { kind: 'openshell' },
          createdAt: now,
          requestId: entry.requestId,
          triggerActor: entry.triggerActor,
          turn: {
            id: entry.turnId,
            threadId: entry.threadId,
            owner: { kind: 'workspace', workspaceId: entry.workspaceId },
            triggerActor: entry.triggerActor,
            items: [],
            status: 'running',
            error: null,
            configVersion: null,
            startedAt: now,
            completedAt: null,
            durationMs: null,
          },
          workspaceRoots: [],
        });
        const workspace = openWorkspaceDb(coreDb.dataRoot, entry.workspaceId);
        try {
          applyScopedMigrations(workspace);
          await openTestNativeWorkspace(workspace);
          recordAgentEnvironmentPackageSnapshot(workspace, {
            createdAt: now,
            environmentPackage: { ...snapshot, snapshotId: 'diag-package' },
          });
        } finally {
          workspace.sqlite.close();
        }
        await recordWorkerBackendSessionMaterializing(coreDb, {
          backendLineage: { kind: 'reference', imageRef: `sha256:${'f'.repeat(64)}` },
          backendVersion: '0.166.0',
          identity: {
            agentSessionId,
            backendKind: 'openshell',
            backendSessionId: 'diag-sandbox',
            deploymentId: target.deploymentId,
            packageSnapshotId: 'diag-package',
            runtimeTargetId: target.targetId,
            stagingDirectoryRef: 'server/runtime/worker-backend-sessions/diag-package',
            transientProviderInstanceId: null,
          },
          lineage: entry,
          sandboxBindingRef: 'diag-turn-binding',
          now: () => now,
        });
        await transitionWorkerBackendSessionState(coreDb, {
          attemptId,
          fromState: 'materializing',
          toState: 'materialized',
          now: () => now,
        });
        await markWorkerBackendWorkspaceHandoffComplete(coreDb, { attemptId, now: () => now });
        const submitted = await owner.firstSubmission({ attemptId, observedAt: now });
        if (!submitted.attempt.deadline)
          throw new Error('Diagnostic fixture requires the original submit deadline.');
        const routeBinding = () =>
          readAdmittedTestNanoHostSettled(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT worker_route_binding_json AS routeBinding FROM worker_backend_sessions WHERE attempt_id = ?'
              )
              .get(attemptId)
          );
        const queuedCommand = await queueOperation({
          harnessInstanceId: 'diag-harness',
          operation: 'turn.start',
          timestamp: now,
          body: {
            aepRef: '/openkit/package.json',
            agentSessionId: testEntityId('as', 'diag-session'),
            agentSessionRuntimeBindingId: 'diag-session-binding',
            contextPackageId: 'ctxpkg_diag-turn',
            contextRef: '/openkit/context',
            deadline: submitted.attempt.deadline,
            leaseId: attemptId,
            packageSnapshotId: 'diag-package',
            threadId: testEntityId('th', 'diag-thread'),
            turnId: testEntityId('tu', 'diag-turn'),
            turnSequence: 0,
            workspaceId: testEntityId('ws', 'diag-workspace'),
          },
        });
        if (sampledDelay) {
          expect(
            (
              await post(
                '/worker-control/harness/poll',
                JSON.stringify({ schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY })
              )
            ).status
          ).toBe(200);
          await vi.waitFor(() =>
            expect(
              log.mock.calls
                .map(([line]) => JSON.parse(String(line)))
                .some((line) => line.event === 'worker.harness.response')
            ).toBe(true)
          );
          const first = log.mock.calls
            .map(([line]) => JSON.parse(String(line)))
            .find((line) => line.event === 'worker.harness.response');
          expect(Number.isInteger(first.eventLoopDelayMaxMs)).toBe(true);
          expect(Number.isInteger(first.eventLoopDelayWindowMs)).toBe(true);
          if (scenario === 'sampled-event-loop-block') {
            expect(first.eventLoopDelayMaxMs).toBe(1100);
            expect(first.eventLoopDelayMaxMs).toBeGreaterThan(1000);
            expect(first.eventLoopDelayWindowMs).toBeGreaterThanOrEqual(1100);
          } else {
            expect(first.eventLoopDelayMaxMs).toBe(10);
          }
          // Settle and dispatch another operation: the old maximum must not survive the record.
          expect(
            (
              await post(
                '/worker-control/harness/result',
                JSON.stringify({
                  schemaVersion: 2,
                  harnessInstanceId: dispatchedCommand!.harnessInstanceId,
                  operationId: dispatchedCommand!.operationId,
                  sequence: dispatchedCommand!.sequence,
                  disposition: 'succeeded',
                  body: {
                    state: 'started',
                    nativeHandleState: 'pending',
                    nativeHandleDigest: null,
                  },
                })
              )
            ).status
          ).toBe(204);
          await queueOperation({
            harnessInstanceId: 'diag-harness',
            operation: 'session.inspect',
            timestamp: new Date().toISOString(),
            body: {
              agentSessionId: testEntityId('as', 'diag-session'),
              agentSessionRuntimeBindingId: 'diag-session-binding',
            },
          });
          // A sample in the old window can be cleared before the next response. Join both boundaries.
          expect(responseDelayResets).toHaveLength(1);
          await nextDelaySample(0, responseDelayResets[0]);
          expect(
            (
              await post(
                '/worker-control/harness/poll',
                JSON.stringify({ schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY })
              )
            ).status
          ).toBe(200);
          await vi.waitFor(() =>
            expect(
              log.mock.calls
                .map(([line]) => JSON.parse(String(line)))
                .filter((line) => line.event === 'worker.harness.response')
            ).toHaveLength(2)
          );
          const second = log.mock.calls
            .map(([line]) => JSON.parse(String(line)))
            .filter((line) => line.event === 'worker.harness.response')[1];
          if (scenario === 'sampled-event-loop-before-sample') {
            expect(second.eventLoopDelayMaxMs).toBe(1125);
            expect(second.eventLoopDelayMaxMs).toBeGreaterThan(1000);
            delaySource.nextSampleMs = 10;
            expect(second.eventLoopDelayWindowMs).toBeGreaterThanOrEqual(1125);
            // An ordinary subsequent response must consume the carried maximum exactly once.
            const command = dispatchedCommand!;
            expect(
              (
                await post(
                  '/worker-control/harness/result',
                  JSON.stringify({
                    schemaVersion: 2,
                    harnessInstanceId: command.harnessInstanceId,
                    operationId: command.operationId,
                    sequence: command.sequence,
                    disposition: 'succeeded',
                    body: {
                      childState: 'running',
                      cleanupState: 'pending',
                      nativeHandleDigest: null,
                      nativeHandleState: 'pending',
                      state: 'active',
                    },
                  })
                )
              ).status
            ).toBe(204);
            await queueOperation({
              harnessInstanceId: 'diag-harness',
              operation: 'session.inspect',
              timestamp: new Date().toISOString(),
              body: {
                agentSessionId: testEntityId('as', 'diag-session'),
                agentSessionRuntimeBindingId: 'diag-session-binding',
              },
            });
            expect(responseDelayResets).toHaveLength(2);
            await nextDelaySample(0, responseDelayResets[1]);
            expect(
              (
                await post(
                  '/worker-control/harness/poll',
                  JSON.stringify({
                    schemaVersion: 2,
                    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
                  })
                )
              ).status
            ).toBe(200);
            await vi.waitFor(() =>
              expect(
                log.mock.calls
                  .map(([line]) => JSON.parse(String(line)))
                  .filter((line) => line.event === 'worker.harness.response')
              ).toHaveLength(3)
            );
            const third = log.mock.calls
              .map(([line]) => JSON.parse(String(line)))
              .filter((line) => line.event === 'worker.harness.response')[2];
            expect(third.eventLoopDelayMaxMs).toBe(10);
          } else {
            expect(second.eventLoopDelayMaxMs).toBe(10);
          }
          return;
        }
        if (knownCancellation) {
          expect(
            (
              await post(
                '/worker-control/harness/poll',
                JSON.stringify({ schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY })
              )
            ).status
          ).toBe(204);
          expect(dispatchCount).toBe(0);
          expect(await readHarness('operation_state, operation_id')).toEqual({
            operation_state: 'queued',
            operation_id: queuedCommand.operationId,
          });
          expect(await routeBinding()).toEqual({ routeBinding: null });
          expect(
            (
              await post(
                '/worker-control/harness/poll',
                JSON.stringify({ schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY })
              )
            ).status
          ).toBe(200);
          expect(dispatchCount).toBe(1);
          return;
        }
        if (shape === 'cancel-before-dispatch') {
          await expect(
            post(
              '/worker-control/harness/poll',
              JSON.stringify({ schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY })
            )
          ).rejects.toThrow();
          await pollCompleted.promise;
          expect(failedRequest?.aborted).toBe(true);
          expect(failedRequest?.stream.destroyed).toBe(true);
          expect(failedRequest?.stream.rstCode).toBe(constants.NGHTTP2_CANCEL);
          expect(dispatchCount).toBe(0);
          expect(await readHarness('operation_state, operation_id')).toEqual({
            operation_state: 'queued',
            operation_id: queuedCommand.operationId,
          });
          expect(await routeBinding()).toEqual({ routeBinding: null });
          const next = await post(
            '/worker-control/harness/poll',
            JSON.stringify({ schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY })
          );
          expect(next.status).toBe(200);
          expect(JSON.parse(await next.text())).toMatchObject({
            operation: 'turn.start',
            sequence: 0,
          });
          expect(dispatchCount).toBe(1);
          return;
        }
        if (scenario === 'result-before-reset') {
          await expect(
            post(
              '/worker-control/harness/poll',
              JSON.stringify({ schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY })
            )
          ).rejects.toThrow();
          await responseFailed.promise;
          expect(failedRequest?.stream.rstCode).toBe(constants.NGHTTP2_CANCEL);
          expect(failedResponse?.writableFinished).toBe(false);
          expect(
            await readHarness('operation_state, operation, next_sequence, drain_state')
          ).toEqual({
            operation_state: 'queued',
            operation: 'session.inspect',
            next_sequence: 1,
            drain_state: 'accepting',
          });
          // Release the deliberately zero DATA window before reading the successor's body.
          await new Promise<void>((resolve, reject) => {
            client!.settings({ initialWindowSize: 65_535 }, (error) =>
              error ? reject(error) : resolve()
            );
          });
          const next = await post(
            '/worker-control/harness/poll',
            JSON.stringify({ schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY })
          );
          expect(next.status).toBe(200);
          expect(JSON.parse(await next.text())).toMatchObject({
            operation: 'session.inspect',
            sequence: 1,
          });
          return;
        }
        transport.client = {
          ready: Promise.resolve(),
          close: async () => {},
          harnessControlFetch: async (path, init) => {
            if (shape === 'withhold-result' && path.endsWith('/result')) {
              resultEntered.resolve();
              return new Promise((_resolve, reject) =>
                init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                  once: true,
                })
              );
            }
            const response = await post(path, init.body, init.signal);
            if (path.endsWith('/poll') && response.status === 204) {
              retried.resolve();
              stop.abort(new Error('Diagnostic gate complete.'));
            }
            return response;
          },
        } as SandboxIntegrationClient;
        const run = runWorkerHarness({
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          signal: stop.signal,
        }).catch((error: unknown) => error);
        if (shape !== 'withhold-result') {
          await responseFailed.promise;
          await retried.promise;
        } else {
          await resultEntered.promise;
          stop.abort(new Error('Diagnostic gate complete.'));
        }
        if (shape === 'withhold-result') expect(await run).toBeInstanceOf(Error);
        else await run;
        expect(dispatchCount).toBe(1);
        expect(handle).toHaveBeenCalledTimes(shape === 'withhold-result' ? 1 : 0);
        if (shape === 'cancel-ended-command' || scenario === 'cancel-finished-command') {
          // Establish the real peer reset and native write state before the deciding Core-state assertion.
          expect(failedResponse?.writableEnded).toBe(true);
          expect(failedResponse?.writableFinished).toBe(scenario === 'cancel-finished-command');
          expect(failedRequest?.stream.rstCode).toBe(constants.NGHTTP2_CANCEL);
        }
        const row = await readHarness('operation_state');
        if (scenario !== 'timed-cancel-ended-command') {
          expect(row).toEqual({
            operation_state: shape === 'withhold-result' ? 'dispatched' : 'unknown',
          });
        }
        const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)));
        expect(lines).toContainEqual(
          expect.objectContaining({
            event: 'worker.harness.dispatched',
            operationId,
            operation: 'turn.start',
          })
        );
        expect(lines).toContainEqual(
          expect.objectContaining({
            event: 'worker.harness.response',
            operationId,
            outcome:
              shape === 'withhold-result' ? 'completed' : expect.stringMatching(/reset|aborted/),
          })
        );
        if (shape === 'cancel-ended-command') {
          if (scenario === 'timed-cancel-ended-command') {
            expect(lines.filter((line) => line.event === 'worker.harness.response')).toEqual([
              expect.objectContaining({ pollToDispatchMs: 750, pollToResponseMs: 1000 }),
            ]);
            expect(row).toEqual({ operation_state: 'unknown' });
          }
          expect(lines.filter((line) => line.event === 'worker.harness.response')).toEqual([
            expect.objectContaining({
              outcome: expect.stringMatching(/reset|aborted/),
              resetCode: constants.NGHTTP2_CANCEL,
            }),
          ]);
          expect(failedResponse?.listenerCount('finish')).toBe(baselineListeners?.finish);
          expect(failedResponse?.listenerCount('close')).toBe(baselineListeners?.close);
          expect(failedRequest?.listenerCount('aborted')).toBe(baselineListeners?.aborted);
        }
        // A completed local write without a result still consumes the unchanged outage budget.
        if (shape === 'withhold-result') {
          await owner.harnessLifecycle({
            kind: 'operation.unknown',
            harnessBindingRef: 'diag-harness-binding',
            operationId,
            timestamp: new Date(Date.now() + 300_000).toISOString(),
          });
        }
        expect(await readHarness('operation_state, drain_state')).toEqual({
          operation_state: 'unknown',
          drain_state: 'draining',
        });
        expect(
          (
            await post(
              '/worker-control/harness/poll',
              JSON.stringify({ schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY })
            )
          ).status
        ).toBe(204);
        const values = log.mock.calls.map(([line]) => String(line)).join('\n');
        for (const token of rawTokens) expect(values).not.toContain(token);
        expect(rawTokens).toHaveLength(3);
      } finally {
        releasePoll.resolve();
        clock?.mockRestore();
        stop.abort();
        transport.client = null;
        client?.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );
});
