// openkit-test-platform: posix
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  canonicalNativeEnvironment,
  WorkerCanonicalEventRecordEmissionSchema,
  workerSessionInputPaths,
  workerTurnCapturePaths,
} from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type SandboxIntegrationClient,
  type WorkerAdapterResult,
  WorkerHarness,
  type WorkerResidentAdapter,
  type WorkerResidentTurnInput,
} from '../../../../packages/worker-shim/src/index.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { listOpenExecutionSandboxesOffMain } from '../storage/execution-turn-storage-ops.js';
import { serverStoragePath } from '../storage/fs-layout.js';
import { applyServerOwnerJournal } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  createStorageFixture,
  type StorageFixture,
} from '../storage/test-support/storage-fixture.js';
import { readAcceptedWorkerFinalStatusOffMain } from '../storage/worker-control-storage-ops.js';
import { listWorkerStorageBindingsOffMain } from '../storage/worker-storage-binding-storage-ops.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { besideResult } from '../test-support/outside-host.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { createGate, respondGate } from './gate.js';
import {
  admitOutcomeTurn,
  admitStartedTurn,
  readWorkerInput,
  recordInputConsumed,
  submittedInput,
} from './turn-commands.js';
import { TURN_OBSERVATION_LIMITS } from './turn-observation-account.js';
import { listTurnObservations, recordTurnObservation } from './turn-observations.js';
import type { SteerReport, SteerResult } from './turn-steer-operations.js';
import { getTurn, getTurnMetadata, workspaceHistory } from './work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from './work-history-writes.js';
import {
  type ArrivedHarnessResult,
  createWorkerHarnessBroker,
  HarnessCommandUnsentError,
  type RecordHarnessResult,
} from './worker-harness-broker.js';
import { createWorkerObservationKeeper } from './worker-observations.js';
import type { WorkerStorageLayout } from './worker-storage-binding-records.js';
import { createWorkerTurnRunner } from './worker-turn-runner.js';

const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const EMPTY_HEAD = {
  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
};

const OBSERVED_CREDENTIAL = 'credential-that-this-worker-holds';

const REAL_SHIM_REPORT = {
  contract: 'openkit-worker-v2',
  adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: ['turn.steer'] }],
};

const cleanupDirs: string[] = [];
const activeFixtures: StorageFixture[] = [];
const stoppers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (stoppers.length > 0) {
    await stoppers.pop()?.();
  }
  for (const fixture of activeFixtures) {
    if (fixture.workspace.open) fixture.workspace.close();
    if (fixture.core.open) fixture.core.close();
  }
  await shutdownAllCoreStorageClients();
  while (activeFixtures.length > 0) {
    await activeFixtures.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs = 15_000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function createFakeSandboxIntegration(
  hono: Hono,
  options?: {
    readonly signal?: AbortSignal;
    readonly inFlightFetches?: Set<Promise<unknown>>;
    readonly onWorkerControlRequest?: (
      path: string,
      init: {
        readonly headers: Record<string, string>;
        readonly body: string;
        readonly signal?: AbortSignal | null | undefined;
      }
    ) => Promise<void> | void;
  }
) {
  let activeInferenceObserver:
    | ((path: string, request: unknown, kind: string) => Promise<void>)
    | undefined;
  const client = {
    baseUrl: 'http://local',
    ready: Promise.resolve(),
    workerControlFetch: async (path: string, init: RequestInit) => {
      if (options?.signal?.aborted) {
        throw options.signal.reason ?? new Error('Sandbox integration stopped.');
      }
      const task = (async () => {
        const url =
          path.startsWith('http://') || path.startsWith('https://') ? path : `http://local${path}`;
        const normalizedPath = new URL(url).pathname;
        const headersObj: Record<string, string> = {};
        if (init.headers) {
          new Headers(init.headers).forEach((value, key) => {
            headersObj[key] = value;
          });
        }
        await options?.onWorkerControlRequest?.(normalizedPath, {
          headers: headersObj,
          body: typeof init.body === 'string' ? init.body : '',
          signal: init.signal,
        });
        if (options?.signal?.aborted) {
          throw options.signal.reason ?? new Error('Sandbox integration stopped.');
        }
        const response = await hono.request(
          new Request(url, {
            method: init.method ?? 'POST',
            headers: init.headers,
            body: init.body,
            signal: init.signal,
          })
        );
        return {
          ok: response.ok,
          status: response.status,
          text: () => response.text(),
        };
      })();
      options?.inFlightFetches?.add(task);
      try {
        return await task;
      } finally {
        options?.inFlightFetches?.delete(task);
      }
    },
    registerSessionLoopback: () => {},
    destroySessionLoopback: () => {},
    openCredentialAgentSocket: async () => '/tmp/unused-credential-agent.sock',
    bindTurnRouteTokens: async (
      _launchId: string,
      _tokens: unknown,
      _helper: unknown,
      _actionClient: unknown,
      onInference?: (path: string, request: unknown, kind: string) => Promise<void>
    ) => {
      activeInferenceObserver = onInference;
    },
    clearTurnRouteTokens: async () => {
      activeInferenceObserver = undefined;
    },
    drainTurn: async () => 0,
    close: async () => {},
  } as unknown as SandboxIntegrationClient;
  return {
    client,
    notifyNativeInference: async (text: string) => {
      await activeInferenceObserver?.(
        '/v1/responses',
        { input: [{ role: 'user', content: text }] },
        'primary'
      );
    },
  };
}

function setupRealShimEnvironment(options?: {
  readonly holdTurn?: boolean;
  readonly ignoreInterrupt?: boolean;
  readonly budgets?: {
    readonly startupMs?: number;
    readonly executionMs?: number;
    readonly interruptGraceMs?: number;
    readonly stopWaitMs?: number;
  };
  readonly onInputReceived?: (turnInput: WorkerResidentTurnInput) => void;
  readonly onBeforeHarnessHandle?: (operation: string) => Promise<void> | void;
  readonly onBeforeHarnessResult?: (operation: string) => Promise<void> | void;
  readonly onWorkerControlRequest?: (
    path: string,
    init: {
      readonly headers: Record<string, string>;
      readonly body: string;
      readonly signal?: AbortSignal | null | undefined;
    }
  ) => Promise<void> | void;
}) {
  const userId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId]);
  activeFixtures.push(fixture);
  const targetId = 'host-real-shim';
  const deploymentId = 'dep-real-shim';
  const physicalEpoch = allocateEntityId('hepoch');
  const receiptStoreId = 'b'.repeat(64);
  const now = '2026-12-22T05:00:00.000Z';

  fixture.core
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, kind, status)
       VALUES (?, 'Owner', ?, 1, 'human', 'active')`
    )
    .run(userId, `${userId}@example.test`);

  const root = mkdtempSync(join(tmpdir(), 'openkit-real-shim-'));
  cleanupDirs.push(root);
  const sandboxRoot = join(root, 'openkit');
  const threadRoot = join(root, 'threads');
  const privateRoot = join(root, 'private');
  const workspaceHostDir = join(sandboxRoot, 'workspace');
  mkdirSync(workspaceHostDir, { recursive: true });
  mkdirSync(threadRoot, { recursive: true });
  mkdirSync(privateRoot, { recursive: true });

  const layout: WorkerStorageLayout = {
    family: 'openkit-base',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/tmp/openkit-bootstrap',
    platform: { os: 'linux', architecture: 'x86_64' },
    targets: [{ target: '/workspace' }],
  };

  const defaultsDigest = `sha256:${createHash('sha256')
    .update(canonicalNativeEnvironment({}), 'utf8')
    .digest('hex')}`;
  const nhPath = serverStoragePath(fixture.dataRoot, 'nanohost');
  mkdirSync(dirname(nhPath), { recursive: true });
  const nh = new Database(nhPath);
  try {
    applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
    nh.prepare(
      `INSERT INTO nanohost_runtime_targets (
         target_id, identity_id, deployment_id, connection_generation,
         predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
         observed_at, slot_count, lifecycle_state, reattach_pending
       ) VALUES (?, ?, ?, 1, 1, 1, 1, ?, ?, ?, 1, 'Online', 0)`
    ).run(targetId, targetId, deploymentId, physicalEpoch, receiptStoreId, now);

    const inputDigest = commandInputHash(
      materializeRuntimeImage({ kind: 'reference', pullPolicy: 'never', ref: IMAGE_DIGEST })
    );
    nh.prepare(
      `INSERT INTO worker_image_settlements (
         request_id, operation, authored_artifact_id, authored_artifact_version,
         authored_content_digest, input_digest, outcome, image_digest, failure_code,
         native_environment_json, created_at, schema_version
       ) VALUES (?, 'image.acquire', 'art_img', 1, ?, ?, 'success', ?, NULL, ?, ?, 1)`
    ).run(
      'req_img_real_shim',
      `sha256:${'1'.repeat(64)}`,
      inputDigest,
      IMAGE_DIGEST,
      JSON.stringify({ imageDigest: IMAGE_DIGEST, defaultsDigest, values: {} }),
      now
    );
    nh.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    nh.close();
  }

  const providerRegistry = new ProviderRegistry([
    {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'openai/gpt-5.1',
      displayName: 'Agent OpenRouter',
      id: 'agent-openrouter',
      kind: 'custom',
      models: ['openai/gpt-5.1'],
      vendor: 'openrouter',
    },
  ]);

  const runtimeConfig = {
    current: () => ({
      version: 1,
      openKitConfig: { security: {} },
      agentManifests: [
        {
          schemaVersion: 1,
          id: 'agent_codex_host',
          displayName: 'Codex Worker',
          models: {
            preferredLogicalModelId: 'smart',
            allowedLogicalModelIds: ['smart'],
          },
          runtime: {
            kind: 'codex',
            adapter: 'codex',
            binaries: [
              { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
              { id: 'node', path: '/usr/local/bin/node' },
              { id: 'codex', path: '/usr/local/bin/codex' },
            ],
            version: '1.0.0',
            image: { kind: 'reference', pullPolicy: 'never', ref: IMAGE_DIGEST },
          },
          extensions: {},
        },
      ],
      gatewayConfig: {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'smart',
        logicalModels: [
          {
            id: 'smart',
            displayName: 'Smart',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'primary',
                providerProfileId: 'agent-openrouter',
                providerModel: 'openai/gpt-5.1',
              },
            ],
          },
        ],
        requiredFeatures: [],
      },
      providerRegistry,
      workspaceConfigs: [
        { workspaceId: fixture.workspaceId, config: { workspace: { agents: [] } } },
      ],
      workspaceDataSourceCatalogs: [],
      userConfigs: [],
    }),
  } as unknown as RuntimeConfigManager;

  const gateway = {
    providerCredentialConfigured: () => true,
    providerSubscriptionAccountManager: undefined,
  } as unknown as GatewayModule;

  const shutdown = new AbortController();
  const broker = createWorkerHarnessBroker({
    dataRoot: fixture.dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
    onInputConsumed: async (report) => {
      const { workspaceId, turnId, launchId, leaseId, submissionId, inputDigest } = report;
      const history = {
        ...workspaceHistory(fixture.dataRoot, workspaceId, CORE_CALLER),
        signal: shutdown.signal,
      };
      const turn = await getTurn(history, turnId);
      await recordInputConsumed(
        history,
        turn,
        { launchId, leaseId },
        { submissionId, inputDigest }
      );
    },
    observationKeeper: ({ workspaceId, turnId }) =>
      createWorkerObservationKeeper(
        workspaceHistory(fixture.dataRoot, workspaceId, CORE_CALLER),
        turnId,
        [OBSERVED_CREDENTIAL]
      ),
  });

  const inFlightControlFetches = new Set<Promise<unknown>>();
  const hono = new Hono();
  broker.mountRoutes(hono as never);
  const fakeIntegration = createFakeSandboxIntegration(hono, {
    signal: shutdown.signal,
    inFlightFetches: inFlightControlFetches,
    ...(options?.onWorkerControlRequest
      ? { onWorkerControlRequest: options.onWorkerControlRequest }
      : {}),
  });

  const observedInputs: string[] = [];
  let releaseHeldTurn: ((result?: WorkerAdapterResult) => void) | null = null;
  let heldTurnEntered!: () => void;
  const heldTurnStarted = new Promise<void>((resolve) => {
    heldTurnEntered = resolve;
  });

  const adapter: WorkerResidentAdapter = {
    createInputConsumptionObserver: (_adapterId, leaseId, turnInput, emit) => {
      const submissionId = sha256Hex(leaseId);
      let reported = false;
      return async () => {
        if (reported || !turnInput.endsWith(`OpenKit submission ${submissionId}`)) return;
        reported = true;
        await emit({
          type: 'input.consumed',
          data: {
            submissionId,
            inputDigest: sha256Hex(turnInput),
          },
        });
      };
    },
    async openSession() {
      let markExited!: () => void;
      const exited = new Promise<void>((resolve) => {
        markExited = resolve;
      });
      let closed = false;
      return {
        exited,
        childState: () => (closed ? 'absent' : 'running'),
        async close() {
          closed = true;
          markExited();
        },
        async nativeHandle() {
          return { state: 'pending' as const };
        },
        async startTurn(turnInput) {
          observedInputs.push(turnInput.turnInput);
          options?.onInputReceived?.(turnInput);
          let resolveTurn!: (result: WorkerAdapterResult) => void;
          const settled = new Promise<WorkerAdapterResult>((resolve) => {
            resolveTurn = resolve;
          });
          if (options?.holdTurn) {
            releaseHeldTurn = (result) =>
              resolveTurn(
                result ?? {
                  assistantText: 'Released.',
                  status: 'completed',
                  stopReason: 'completed',
                }
              );
            heldTurnEntered();
          } else {
            void fakeIntegration.notifyNativeInference(turnInput.turnInput).then(() => {
              resolveTurn({
                assistantText: 'Real worker-shim completed.',
                status: 'completed',
                stopReason: 'completed',
              });
            });
          }
          return {
            settled,
            async steer({ input, inputItemId, inputDigest }) {
              observedInputs.push(input);
              return { disposition: 'accepted' as const, inputItemId, inputDigest };
            },
            async interrupt() {
              if (options?.ignoreInterrupt) {
                return;
              }
              resolveTurn({
                assistantText: '',
                status: 'interrupted',
                stopReason: 'aborted',
                interruptRequested: true,
              });
            },
          };
        },
      };
    },
  };

  const harness = new WorkerHarness({
    adapters: { codex: adapter },
    environment: {},
    integration: fakeIntegration.client,
    rootDirectory: privateRoot,
    sandboxRoot,
    threadRootDirectory: threadRoot,
    signal: shutdown.signal,
  });

  const activePollLoops: Array<ReturnType<typeof setInterval>> = [];
  const inFlightPolls = new Set<Promise<void>>();
  const pollErrors: Error[] = [];
  const resultReplies: { readonly operation: string; readonly status: number }[] = [];
  const stoppedSandboxes: string[] = [];
  const harnessesSeen = new Map<string, number>();

  const startRealHarnessPolling = (binding: {
    readonly sandboxBindingRef: string;
    readonly sandboxIntegrationBindingRef: string;
  }) => {
    const headers = {
      'content-type': 'application/json',
      'x-openkit-sandbox-binding': binding.sandboxBindingRef,
      'x-openkit-integration-binding': binding.sandboxIntegrationBindingRef,
    };
    let busy = false;
    const timer = setInterval(() => {
      if (busy || shutdown.signal.aborted) return;
      busy = true;
      const pollTask = (async () => {
        try {
          const pollRes = await hono.request(
            new Request('http://local/worker-control/harness/poll', {
              method: 'POST',
              headers,
              body: JSON.stringify({
                schemaVersion: 2,
                report: REAL_SHIM_REPORT,
                harnesses: [...harnessesSeen.entries()].map(
                  ([harnessInstanceId, nextSequence]) => ({
                    harnessInstanceId,
                    nextSequence,
                  })
                ),
              }),
            })
          );
          if (pollRes.status === 204 || pollRes.status === 401) return;
          if (pollRes.status !== 200) {
            throw new Error(`Unexpected poll status ${pollRes.status}: ${await pollRes.text()}`);
          }
          const envelope = (await pollRes.json()) as Parameters<WorkerHarness['handle']>[0];
          const expectedNext = harnessesSeen.get(envelope.harnessInstanceId) ?? 0;
          if (envelope.sequence !== expectedNext) {
            throw new Error(
              `Real harness expected sequence ${expectedNext} but received ${envelope.sequence}`
            );
          }
          harnessesSeen.set(envelope.harnessInstanceId, expectedNext + 1);
          // Assert Core emitted the exact real container paths under /openkit/sessions/<launchId>,
          // then project them onto this test's non-root temp sandboxRoot (matching container mount).
          let deliveredEnvelope = envelope;
          if (envelope.operation === 'turn.start') {
            const body = envelope.body as Record<string, unknown>;
            const expectedPaths = workerSessionInputPaths(String(body.launchId));
            if (
              body.aepRef !== expectedPaths.packagePath ||
              body.contextRef !== expectedPaths.contextRoot
            ) {
              throw new Error(
                `Core emitted unexpected container paths: aepRef=${String(body.aepRef)} contextRef=${String(body.contextRef)}`
              );
            }
            deliveredEnvelope = {
              ...envelope,
              body: {
                ...body,
                aepRef: join(sandboxRoot, expectedPaths.packagePath.slice('/openkit/'.length)),
                contextRef: join(sandboxRoot, expectedPaths.contextRoot.slice('/openkit/'.length)),
              },
            };
          }
          await options?.onBeforeHarnessHandle?.(envelope.operation);
          const result = await harness.handle(deliveredEnvelope);
          if (result.disposition !== 'succeeded') {
            pollErrors.push(
              new Error(
                `Real WorkerHarness refused ${envelope.operation}: ${JSON.stringify(result)}`
              )
            );
          }
          await options?.onBeforeHarnessResult?.(envelope.operation);
          const report = async () => {
            const reply = await hono.request(
              new Request('http://local/worker-control/harness/result', {
                method: 'POST',
                headers: besideResult(headers),
                body: JSON.stringify(result),
              })
            );
            resultReplies.push({ operation: envelope.operation, status: reply.status });
            return reply;
          };
          let resReply = await report();
          // The real serial loop keeps a result until Core took it, or until its binding is closed.
          while (resReply.status === 503 && !shutdown.signal.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            resReply = await report();
            if (resReply.status === 401) return;
          }
          if (resReply.status !== 204) {
            throw new Error(`Harness result refused ${resReply.status}: ${await resReply.text()}`);
          }
        } catch (error) {
          pollErrors.push(error instanceof Error ? error : new Error(String(error)));
        } finally {
          busy = false;
        }
      })();
      inFlightPolls.add(pollTask);
      void pollTask.finally(() => {
        inFlightPolls.delete(pollTask);
      });
    }, 15);
    activePollLoops.push(timer);
  };

  const objectExchange = {
    waitForSessionReady: async () => {},
    startSandboxObject: async (req: {
      readonly spec: {
        readonly incarnationId: string;
        readonly sandboxId: string;
        readonly attemptId: string;
        readonly createRequestId: string;
        readonly sandboxBindingRef: string;
        readonly sandboxIntegrationBindingRef: string;
        readonly storage: {
          readonly attachmentGeneration: number;
          readonly layoutDigest: string;
          readonly scopeDigest: string;
          readonly storageRef: string;
          readonly targets: readonly { readonly target: string; readonly volumeRef: string }[];
        };
      };
    }) => {
      const { spec } = req;
      const meta = {
        originalExecutionRef: null,
        attemptId: spec.attemptId,
        createRequestId: spec.createRequestId,
        stopMode: null,
        idleDeleteReceiptRequired: false,
        bridgeCloseObligationRegistered: false,
        deleteObligationRegistered: false,
        retainedExactStopProof: null,
        runSentRevision: 1,
        absentSentRevision: null,
        forgetSentRevision: null,
        refusedEvidence: [],
      };
      fixture.core
        .prepare(
          `INSERT INTO host_desired_revisions (
             target_id, revision, last_sync_epoch, last_sync_generation, last_sync_seq,
             last_sync_digest, last_sent_revision, updated_at, schema_version
           ) VALUES (?, 1, ?, 1, 1, ?, 1, ?, 1)
           ON CONFLICT(target_id) DO UPDATE SET
             revision = MAX(revision, 1),
             last_sent_revision = MAX(COALESCE(last_sent_revision, 0), 1),
             updated_at = excluded.updated_at`
        )
        .run(targetId, physicalEpoch, '0'.repeat(64), now);
      fixture.core
        .prepare(
          `INSERT OR REPLACE INTO host_desired_objects (
             target_id, object_id, kind, want, spec_json, spec_digest,
             desired_revision, ever_contacted, origin_epoch_id, settlement_meta_json,
             last_observed_epoch, last_observed_seq, last_status_json,
             created_at, updated_at, schema_version
           ) VALUES (?, ?, 'sandbox', 'run', ?, ?, 1, 2, ?, ?, ?, 1, ?, ?, ?, 1)`
        )
        .run(
          targetId,
          spec.incarnationId,
          JSON.stringify(spec),
          sha256CanonicalJson(spec),
          physicalEpoch,
          JSON.stringify(meta),
          physicalEpoch,
          JSON.stringify({
            id: spec.incarnationId,
            kind: 'sandbox',
            phase: 'running',
            attempt: 1,
            facts: {},
          }),
          now,
          now
        );
      startRealHarnessPolling({
        sandboxBindingRef: spec.sandboxBindingRef,
        sandboxIntegrationBindingRef: spec.sandboxIntegrationBindingRef,
      });
      const targets = spec.storage.targets
        .map((t) => ({ ...t, initialized: true }))
        .sort((a, b) => (a.target < b.target ? -1 : 1));
      return {
        requestId: spec.createRequestId,
        state: 'created',
        outcomeDigest: `sha256:${sha256CanonicalJson({
          sandboxId: spec.sandboxId,
          state: 'created',
          storage: { ...spec.storage, targets },
        })}`,
      };
    },
    awaitSandboxBridgeOpen: async () => ({ bridgeOpen: true }),
    stopSandboxObject: async (req: {
      readonly incarnationId: string;
      readonly sandboxId: string;
      readonly originPhysicalEpoch: string;
    }) => {
      stoppedSandboxes.push(req.incarnationId);
      const proof = {
        kind: 'exact_stop',
        incarnationId: req.incarnationId,
        sandboxId: req.sandboxId,
        originPhysicalEpoch: req.originPhysicalEpoch,
        observingPhysicalEpoch: physicalEpoch,
        writerObservation: {},
      };
      const currentRow = fixture.core
        .prepare(
          `SELECT desired_revision AS desiredRevision, settlement_meta_json AS settlementMetaJson
           FROM host_desired_objects
           WHERE target_id = ? AND object_id = ?`
        )
        .get(targetId, req.incarnationId) as
        | { readonly desiredRevision: number; readonly settlementMetaJson: string | null }
        | undefined;
      const rev = Math.max(2, currentRow?.desiredRevision ?? 2);
      const parsedMeta = currentRow?.settlementMetaJson
        ? (JSON.parse(currentRow.settlementMetaJson) as Record<string, unknown>)
        : {};
      const stopNow = new Date().toISOString();
      fixture.core
        .prepare(
          `UPDATE host_desired_revisions
           SET revision = MAX(revision, ?),
               last_sent_revision = MAX(COALESCE(last_sent_revision, 0), ?),
               last_sync_seq = COALESCE(last_sync_seq, 1) + 1,
               updated_at = ?
           WHERE target_id = ?`
        )
        .run(rev, rev, stopNow, targetId);
      fixture.core
        .prepare(
          `UPDATE host_desired_objects
           SET want = 'absent',
               desired_revision = ?,
               settlement_meta_json = ?,
               last_observed_seq = COALESCE(last_observed_seq, 1) + 1,
               last_status_json = ?,
               updated_at = ?
           WHERE target_id = ? AND object_id = ?`
        )
        .run(
          rev,
          JSON.stringify({ ...parsedMeta, absentSentRevision: rev, retainedExactStopProof: proof }),
          JSON.stringify({ id: req.incarnationId, kind: 'sandbox', phase: 'absent', proof }),
          stopNow,
          targetId,
          req.incarnationId
        );
      return {
        sandboxId: req.sandboxId,
        incarnationId: req.incarnationId,
        state: 'deleted',
        proofKind: 'exact',
        originPhysicalEpoch: req.originPhysicalEpoch,
        observingPhysicalEpoch: physicalEpoch,
        proof,
      };
    },
    runTransferObject: async (req: {
      readonly spec: {
        readonly operation: string;
        readonly mode?: string;
        readonly slot?: string;
        readonly relativePath?: string;
      };
      readonly importPayload?: { readonly body?: Buffer };
    }) => {
      if (req.spec.operation === 'import') {
        if (
          req.spec.slot === 'package-config' &&
          req.spec.relativePath &&
          req.importPayload?.body
        ) {
          const dest = join(sandboxRoot, 'sessions', req.spec.relativePath);
          mkdirSync(dirname(dest), { recursive: true });
          // This shim runs without a container, so nothing mounts its Volume at /workspace.
          const mounted = req.importPayload.body
            .toString('utf8')
            .replaceAll('"/workspace', `"${workspaceHostDir}`);
          writeFileSync(dest, mounted);
        }
        return { byteLength: req.importPayload?.body?.byteLength ?? 0, reference: 'sandbox://ok' };
      }
      if (req.spec.operation === 'export') {
        const rel = req.spec.relativePath ?? '';
        const sourcePath = join(threadRoot, rel);
        try {
          const bytes = readFileSync(sourcePath);
          const stageDir = mkdtempSync(join(tmpdir(), 'openkit-real-shim-exp-'));
          cleanupDirs.push(stageDir);
          const stagingPath = join(stageDir, 'file');
          writeFileSync(stagingPath, bytes);
          return { state: 'exported', stagingPath };
        } catch {
          return { state: 'absent' };
        }
      }
      if (req.spec.operation === 'collect') {
        return req.spec.mode === 'baseline'
          ? { outcome: 'baseline', head: EMPTY_HEAD }
          : { outcome: 'no_new_head', unstable: false };
      }
      return {};
    },
  };

  const hosts = {
    objectExchange,
    readCurrentReadiness: () => ({
      targetId,
      identityId: targetId,
      deploymentId,
      connectionGeneration: 1,
      physicalEpoch,
      receiptStoreId,
    }),
  } as unknown as HostsCoreModule;

  const runner = createWorkerTurnRunner({
    dataRoot: fixture.dataRoot,
    hosts,
    gateway,
    runtimeConfig,
    runtimeEffects: {
      inspectImage: async () => ({
        imageDigest: IMAGE_DIGEST,
        environmentDefaults: { imageDigest: IMAGE_DIGEST, defaultsDigest, values: {} },
        layout,
      }),
    },
    broker,
    budgets: {
      startupMs: options?.budgets?.startupMs ?? 10_000,
      executionMs: options?.budgets?.executionMs ?? 10_000,
      interruptGraceMs: options?.budgets?.interruptGraceMs ?? 5_000,
      stopWaitMs: options?.budgets?.stopWaitMs ?? 5_000,
    },
    shutdown: shutdown.signal,
  });
  runner.start();

  const stopEnv = async () => {
    shutdown.abort();
    for (const timer of activePollLoops) clearInterval(timer);
    releaseHeldTurn?.();
    await Promise.allSettled([...inFlightPolls, ...inFlightControlFetches]);
    await runner.stop();
  };
  stoppers.push(stopEnv);

  const userHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
    kind: 'user',
    userId,
    isDeploymentAdministrator: true,
  });
  const coreHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);

  return {
    gateway,
    runtimeConfig,
    stopEnv,
    fixture,
    userId,
    broker,
    hono,
    runner,
    userHistory,
    coreHistory,
    observedInputs,
    pollErrors,
    resultReplies,
    stoppedSandboxes,
    threadRoot,
    heldTurnStarted,
    releaseHeldTurn: () => releaseHeldTurn?.(),
    async admitTask(inputText: string, existingThreadId?: string) {
      const threadId = existingThreadId ?? allocateEntityId('th');
      if (!existingThreadId) {
        const createdAt = new Date().toISOString();
        await createThread(coreHistory, {
          id: threadId,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          name: 'Real shim thread',
          preview: 'Real shim thread',
          visibility: 'workspace',
          entryPath: 'conversation',
          createdAt,
          updatedAt: createdAt,
          status: 'active',
        } as never);
      }
      const requestId = randomUUID();
      const { turn } = await admitStartedTurn(userHistory, 'task.start', {
        requestId,
        threadId,
        actor: { kind: 'user', id: userId },
        authentication: null,
        choices: { agentId: 'agent_codex_host' },
        facts: {
          agentId: 'agent_codex_host',
          text: inputText,
          agentProfileId: null,
          configVersion: 1,
          captureCoverage: { scope: 'server', value: 'off' },
        },
      });
      return {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId: turn.id,
        requestId,
      };
    },
    async waitForTerminal(turnId: string) {
      await waitFor(async () => {
        if (pollErrors.length > 0) throw pollErrors[0]!;
        const meta = await getTurnMetadata(coreHistory, turnId);
        return meta.completedAt !== null;
      }, `turn ${turnId} terminal`);
      return getTurn(coreHistory, turnId);
    },
  };
}

describe('Real packages/worker-shim WorkerHarness against Core WorkerHarnessBroker + WorkerTurnRunner', () => {
  it('completes a full session.open -> turn.start -> live heartbeat/events/final-status -> session.close cycle with real WorkerHarness', async () => {
    const env = setupRealShimEnvironment();
    const task = await env.admitTask('Solve with real worker-shim.');
    await env.runner.turnExecution.begin(task, {
      requestId: task.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });

    const finished = await env.waitForTerminal(task.turnId);
    expect(env.pollErrors).toEqual([]);
    expect(finished.status, JSON.stringify(finished.error)).toBe('completed');
    expect(env.observedInputs).toEqual([
      expect.stringMatching(/^Solve with real worker-shim\.\n\n/),
    ]);
    expect(
      finished.items.some(
        (item) => item.type === 'assistant-message' && item.text === 'Real worker-shim completed.'
      )
    ).toBe(true);
    expect(await listOpenExecutionSandboxesOffMain(env.fixture.dataRoot)).toHaveLength(0);

    // Real worker-shim wrote events.jsonl and items.jsonl at workerTurnCapturePaths!
    const expectedCapture = workerTurnCapturePaths(task.threadId, 'codex', task.turnId);
    const rel = expectedCapture.eventsPath.slice('/openkit/threads/'.length);
    expect(readFileSync(join(env.threadRoot, rel), 'utf8')).toContain('turn.completed');
  });

  it('interrupts an active Turn on the real WorkerHarness with schema-valid turn.interrupt', async () => {
    const env = setupRealShimEnvironment({ holdTurn: true });
    const task = await env.admitTask('Wait until interrupted.');
    await env.runner.turnExecution.begin(task, {
      requestId: task.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });

    await env.heldTurnStarted;
    await env.runner.turnExecution.stop(task);
    const finished = await env.waitForTerminal(task.turnId);
    expect(env.pollErrors).toEqual([]);
    expect(finished.status, JSON.stringify(finished.error)).toBe('interrupted');
    expect(await listOpenExecutionSandboxesOffMain(env.fixture.dataRoot)).toHaveLength(0);
  });

  it('delivers submittedInput mark on outcome Turns and refuses bad input.consumed BEFORE acking /events/append', async () => {
    const env = setupRealShimEnvironment();
    const wsTarget = await workspaceTarget(env.fixture.dataRoot, env.fixture.workspaceId, {
      access: 'write',
    });
    const threadId = allocateEntityId('th');
    const createdAt = new Date().toISOString();
    await createThread(env.coreHistory, {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: env.fixture.workspaceId },
      name: 'Outcome delivery thread',
      preview: 'Outcome delivery thread',
      visibility: 'workspace',
      entryPath: 'conversation',
      createdAt,
      updatedAt: createdAt,
      status: 'active',
    } as never);
    const raisingTurnId = allocateEntityId('tu');
    await createTurn(env.coreHistory, {
      turn: {
        id: raisingTurnId,
        owner: { kind: 'workspace', workspaceId: env.fixture.workspaceId },
        threadId,
        triggerActor: { kind: 'user', id: env.userId },
        agentId: 'agent_codex_host',
        error: null,
        configVersion: 1,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Raise worker gates',
      start: true,
    });
    const revisionOf = (turnId: string) =>
      (
        env.fixture.workspace
          .prepare('SELECT revision FROM control_turns WHERE id = ?')
          .get(turnId) as { readonly revision: number }
      ).revision;

    // Raise two non-blocking Worker Gates on the running Turn, then end it.
    const gate = await createGate(env.fixture.dataRoot, wsTarget, {
      requestId: allocateEntityId('ar'),
      workspaceId: env.fixture.workspaceId,
      threadId,
      raisingTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'worker',
      agentId: 'agent_codex_host',
      responsibleUserId: env.userId,
      expectedGeneration: 1,
      expectedTurnRevision: revisionOf(raisingTurnId),
      policyVersionId: 'pol_v1',
      approval: {
        kind: 'permission',
        title: 'Proceed with option A?',
        description: 'Approve option A.',
      },
      blocking: false,
    });
    const gate2 = await createGate(env.fixture.dataRoot, wsTarget, {
      requestId: allocateEntityId('ar'),
      workspaceId: env.fixture.workspaceId,
      threadId,
      raisingTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'worker',
      agentId: 'agent_codex_host',
      responsibleUserId: env.userId,
      expectedGeneration: 1,
      expectedTurnRevision: revisionOf(raisingTurnId),
      policyVersionId: 'pol_v1',
      approval: {
        kind: 'permission',
        title: 'Proceed with option B?',
        description: 'Approve option B.',
      },
      blocking: false,
    });
    await endTurn(env.coreHistory, raisingTurnId, { outcome: 'completed' });

    // Decide gate 1 so an outcome waits for the Worker.
    await respondGate(env.fixture.dataRoot, wsTarget, {
      approvalRequestId: gate.requestId,
      workspaceId: env.fixture.workspaceId,
      threadId,
      turnId: raisingTurnId,
      decision: 'denied',
      actorId: env.userId,
      actorAuthority: {
        isDeploymentAdministrator: true,
        policyPermits: true,
        policyVersionId: 'pol_v1',
      },
      requestId: randomUUID(),
      expectedUpdatedAt: gate.updatedAt,
      expectedGeneration: 1,
      expectedTurnRevision: revisionOf(raisingTurnId),
    });

    const outcomeTurnId = allocateEntityId('tu');
    const admitted = await admitOutcomeTurn(env.userHistory, {
      threadId,
      turnId: outcomeTurnId,
      userId: env.userId,
      facts: {
        agentId: 'agent_codex_host',
        agentProfileId: null,
        text: null,
        configVersion: 1,
        captureCoverage: { scope: 'server', value: 'off' },
      },
    });
    expect(admitted).toBe(true);

    const outcomeTurn = await getTurn(env.coreHistory, outcomeTurnId);
    const workerInput = await readWorkerInput(env.coreHistory, outcomeTurn);
    expect(workerInput?.outcomesDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(workerInput?.text).toContain(gate.requestId);

    // Direct /events/append durability test:
    const leaseId = allocateEntityId('attempt');
    const launchId = allocateEntityId('launch');
    const delivered = submittedInput(workerInput!, { launchId, leaseId });
    const submissionId = sha256Hex(leaseId);
    expect(delivered).toContain(`OpenKit submission ${submissionId}`);

    const snapshotId = `snap_${randomUUID()}`;
    const reg = env.broker.registerWorkerSession(
      {
        snapshotId,
        scope: {
          workspaceId: env.fixture.workspaceId,
          threadId,
          turnId: outcomeTurn.id,
          launchId,
          requestId: 'req_outcome_check',
          triggerActor: { kind: 'user', id: env.userId },
        },
      } as never,
      'sbind_outcome_test',
      { leaseId }
    );
    const lineage = {
      workspaceId: env.fixture.workspaceId,
      threadId,
      turnId: outcomeTurn.id,
      launchId,
      packageSnapshotId: snapshotId,
      requestId: 'req_outcome_check',
    };

    // 1. Wrong inputDigest MUST be refused 409 recovery_required WITHOUT advancing sequence or confirming outcomes.
    const badRecord = WorkerCanonicalEventRecordEmissionSchema.parse({
      schemaVersion: 1,
      kind: 'event',
      lineage,
      sequence: 0,
      event: {
        type: 'input.consumed',
        data: {
          submissionId,
          inputDigest: '0'.repeat(64),
        },
      },
    });
    const badRes = await env.hono.request(
      new Request('http://local/worker-control/events/append', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${reg.token}`,
        },
        body: JSON.stringify({ record: badRecord, lineage }),
      })
    );
    expect(badRes.status).toBe(409);
    const deliveryBefore = env.fixture.workspace
      .prepare('SELECT delivery FROM pending_requests WHERE request_id = ?')
      .get(gate.requestId) as { readonly delivery: string };
    expect(deliveryBefore.delivery).toBe('frozen');

    // 2. Exact submissionId + inputDigest at the SAME sequence 0 succeeds 200 and durably confirms the outcome!
    const goodRecord = WorkerCanonicalEventRecordEmissionSchema.parse({
      schemaVersion: 1,
      kind: 'event',
      lineage,
      sequence: 0,
      event: {
        type: 'input.consumed',
        data: {
          submissionId,
          inputDigest: sha256Hex(delivered),
        },
      },
    });
    const goodRes = await env.hono.request(
      new Request('http://local/worker-control/events/append', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${reg.token}`,
        },
        body: JSON.stringify({ record: goodRecord, lineage }),
      })
    );
    expect(goodRes.status).toBe(200);
    expect(await goodRes.json()).toEqual({
      schemaVersion: 2,
      accepted: true,
      nextExpectedSequence: 1,
      diagnostics: [],
    });
    const deliveryAfter = env.fixture.workspace
      .prepare('SELECT delivery FROM pending_requests WHERE request_id = ?')
      .get(gate.requestId) as { readonly delivery: string };
    expect(deliveryAfter.delivery).toBe('delivered');

    // 3. Exact replay returns 200 without duplicating work.
    const replayRes = await env.hono.request(
      new Request('http://local/worker-control/events/append', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${reg.token}`,
        },
        body: JSON.stringify({ record: goodRecord, lineage }),
      })
    );
    expect(replayRes.status).toBe(200);
    env.broker.unregisterWorkerSession(snapshotId);

    // 4. End outcomeTurn 1, decide gate 2, and run outcomeTurn 2 through REAL WorkerTurnRunner +
    // REAL WorkerHarness, proving Core delivers the `OpenKit submission <sha256(attemptId)>` mark
    // and the real Worker emits `input.consumed` on `/events/append` to durably mark gate2 delivered!
    await recordTurn(env.coreHistory, outcomeTurn.id, { start: true });
    await endTurn(env.coreHistory, outcomeTurn.id, { outcome: 'completed' });
    await respondGate(env.fixture.dataRoot, wsTarget, {
      approvalRequestId: gate2.requestId,
      workspaceId: env.fixture.workspaceId,
      threadId,
      turnId: raisingTurnId,
      decision: 'denied',
      actorId: env.userId,
      actorAuthority: {
        isDeploymentAdministrator: true,
        policyPermits: true,
        policyVersionId: 'pol_v1',
      },
      requestId: randomUUID(),
      expectedUpdatedAt: gate2.updatedAt,
      expectedGeneration: 1,
      expectedTurnRevision: revisionOf(raisingTurnId),
    });

    const outcomeTurn2Id = allocateEntityId('tu');
    const admitted2 = await admitOutcomeTurn(env.userHistory, {
      threadId,
      turnId: outcomeTurn2Id,
      userId: env.userId,
      facts: {
        agentId: 'agent_codex_host',
        agentProfileId: null,
        text: null,
        configVersion: 1,
        captureCoverage: { scope: 'server', value: 'off' },
      },
    });
    expect(admitted2).toBe(true);
    await env.runner.turnExecution.begin(
      { workspaceId: env.fixture.workspaceId, threadId, turnId: outcomeTurn2Id },
      {
        requestId: 'req_runner_outcome_2',
        modelId: 'smart',
        storageChoice: null,
        credential: null,
        serverAdminTokenId: null,
      }
    );
    expect((await env.waitForTerminal(outcomeTurn2Id)).status).toBe('completed');
    expect(env.observedInputs.at(-1)).toContain(gate2.requestId);
    expect(env.observedInputs.at(-1)).toMatch(/OpenKit submission [0-9a-f]{64}$/);
    const gate2Delivery = env.fixture.workspace
      .prepare('SELECT delivery FROM pending_requests WHERE request_id = ?')
      .get(gate2.requestId) as { readonly delivery: string };
    expect(gate2Delivery.delivery).toBe('delivered');

    // 5. Broker validates outgoing command schemas and incoming Harness result bodies.
    env.broker.registerHarness({
      harnessInstanceId: 'hinst_validate',
      sandboxBindingRef: 'sbind_validate',
      sandboxIntegrationBindingRef: 'sibind_validate',
      requiredAdapterKind: 'codex',
    });
    const headers = {
      'content-type': 'application/json',
      'x-openkit-sandbox-binding': 'sbind_validate',
      'x-openkit-integration-binding': 'sibind_validate',
    };
    const pendingClose = env.broker.sendHarnessCommand('sbind_validate', 'session.close', {
      launchId,
      harnessHandleId: 'hnd_validate',
    });
    const poll = await env.hono.request(
      new Request('http://local/worker-control/harness/poll', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          schemaVersion: 2,
          report: REAL_SHIM_REPORT,
          harnesses: [{ harnessInstanceId: 'hinst_validate', nextSequence: 0 }],
        }),
      })
    );
    expect(poll.status).toBe(200);
    const cmd = (await poll.json()) as {
      readonly harnessInstanceId: string;
      readonly operationId: string;
      readonly sequence: number;
    };
    expect(cmd.sequence).toBe(0);
    expect(cmd.operationId).toMatch(/^[0-9a-f]{64}$/);

    // Invalid result body -> 400 and command stays inflight!
    const badResult = await env.hono.request(
      new Request('http://local/worker-control/harness/result', {
        method: 'POST',
        headers: besideResult(headers),
        body: JSON.stringify({
          schemaVersion: 2,
          harnessInstanceId: cmd.harnessInstanceId,
          operationId: cmd.operationId,
          sequence: cmd.sequence,
          disposition: 'succeeded',
          body: { state: 'not-a-valid-close-state' },
        }),
      })
    );
    expect(badResult.status).toBe(400);

    // Valid result body settles the inflight command cleanly!
    const goodResult = await env.hono.request(
      new Request('http://local/worker-control/harness/result', {
        method: 'POST',
        headers: besideResult(headers),
        body: JSON.stringify({
          schemaVersion: 2,
          harnessInstanceId: cmd.harnessInstanceId,
          operationId: cmd.operationId,
          sequence: cmd.sequence,
          disposition: 'succeeded',
          body: { childState: 'absent', privateState: 'absent', state: 'closed' },
        }),
      })
    );
    expect(goodResult.status).toBe(204);
    expect(await pendingClose).toEqual({
      disposition: 'succeeded',
      body: { childState: 'absent', privateState: 'absent', state: 'closed' },
    });

    // Invalid outgoing command body is rejected BEFORE advancing sequence.
    await expect(
      env.broker.sendHarnessCommand('sbind_validate', 'session.open', {
        launchId,
        harnessHandleId: 'hnd_validate',
        adapterId: 'codex',
        bindingCompatibilityKey: 'not-hex',
        effectiveSetupGeneration: 1,
        resume: null,
        threadId,
        workspaceId: env.fixture.workspaceId,
        capabilityLoopbackCredential: randomBytes(32).toString('base64url'),
        inferenceLoopbackCredential: randomBytes(32).toString('base64url'),
        openAllowanceMs: 5000,
      })
    ).rejects.toThrow();
  });

  it('confirms a result of the Harness only when its owner keeps exactly this result', async () => {
    // A-FLT-60; live steer: the deciding proof is committed before the acknowledgement.
    const env = setupRealShimEnvironment();
    const binding = {
      sandboxBindingRef: 'sbind_recorded',
      sandboxIntegrationBindingRef: 'sibind_recorded',
    };
    env.broker.registerHarness({
      harnessInstanceId: 'hinst_recorded',
      requiredAdapterKind: 'codex',
      ...binding,
    });
    const post = (route: 'poll' | 'result', body: unknown) =>
      env.hono.request(`http://local/worker-control/harness/${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openkit-sandbox-binding': binding.sandboxBindingRef,
          'x-openkit-integration-binding': binding.sandboxIntegrationBindingRef,
        },
        body: JSON.stringify(body),
      });
    const send = (record: RecordHarnessResult, signal?: AbortSignal) =>
      env.broker.sendHarnessCommand(
        binding.sandboxBindingRef,
        'session.close',
        { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_recorded' },
        signal,
        { record }
      );
    /** The Harness fetches the next command and works on it. */
    const work = async () => {
      const reply = await post('poll', { schemaVersion: 2, report: REAL_SHIM_REPORT });
      const { operationId, sequence, harnessInstanceId } = await reply.json();
      return {
        schemaVersion: 2,
        harnessInstanceId,
        operationId,
        sequence,
        disposition: 'succeeded',
        body: { childState: 'absent', privateState: 'absent', state: 'closed' },
      };
    };
    const recording = Promise.withResolvers<void>();
    const record = vi.fn(({ fingerprint }: ArrivedHarnessResult) =>
      recording.promise.then(() => fingerprint)
    );
    const sent = send(record);
    const result = await work();
    const replies: number[] = [];
    const deliveries = [result, result].map(async (body) => {
      replies.push((await post('result', body)).status);
    });
    await vi.waitFor(() => expect(record).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(replies).toEqual([]);
    recording.resolve();
    await Promise.all(deliveries);
    expect(replies).toEqual([204, 204]);
    expect(await sent).toMatchObject({ disposition: 'succeeded' });
    expect((await post('result', result)).status).toBe(204);
    expect(record).toHaveBeenCalledOnce();

    // Nobody waits any more and the first attempt to store fails: the same result still gets stored.
    const patience = new AbortController();
    const store = vi.fn(async ({ fingerprint }: ArrivedHarnessResult) => fingerprint);
    store.mockRejectedValueOnce(new Error('database is locked'));
    const late = send(store, patience.signal);
    const lateResult = await work();
    patience.abort();
    await expect(late).rejects.toThrow('Aborted');
    const isBusy = () => env.broker.isWorkingOn(binding.sandboxBindingRef, 'session.close');
    expect((await post('result', lateResult)).status).toBe(503);
    expect(isBusy()).toBe(true);
    expect((await post('result', lateResult)).status).toBe(204);
    expect(isBusy()).toBe(false);
    expect(store).toHaveBeenCalledTimes(2);

    // The owner knows another end, so the Harness is not confirmed and gets nothing else.
    const contradicted = send(async () => null);
    contradicted.catch(() => {});
    const refused = await work();
    expect((await post('result', refused)).status).toBe(409);
    await expect(contradicted).rejects.toThrow('refused');
    send(record).catch(() => {});
    const next = await post('poll', { schemaVersion: 2, report: REAL_SHIM_REPORT });
    expect(next.status).toBe(204);
    env.broker.unregisterHarness(binding.sandboxBindingRef);
  });

  it('sends no instruction to a Harness when nobody records what becomes of it', async () => {
    // A-FLT-60; live steer: the deciding proof is committed before the acknowledgement.
    const { broker } = setupRealShimEnvironment();
    const sandboxBindingRef = 'sbind_unrecorded';
    broker.registerHarness({
      harnessInstanceId: 'hinst_unrecorded',
      requiredAdapterKind: 'codex',
      sandboxBindingRef,
      sandboxIntegrationBindingRef: 'sibind_unrecorded',
    });
    const body = vi.fn();
    await expect(
      broker.sendHarnessCommand(sandboxBindingRef, 'turn.steer', body)
    ).rejects.toBeInstanceOf(HarnessCommandUnsentError);
    expect(body).not.toHaveBeenCalled();
    broker.unregisterHarness(sandboxBindingRef);
  });

  it('stops the Worker in the ordinary time when the result of an instruction cannot be stored', async () => {
    // A-FLT-59; live steer: no acknowledgement without a record, and the interrupt still ends the Worker.
    const env = setupRealShimEnvironment({
      holdTurn: true,
      budgets: { interruptGraceMs: 250, stopWaitMs: 2_000 },
    });
    const task = await env.admitTask('Work until stopped.');
    await env.runner.turnExecution.begin(task, {
      requestId: task.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    await env.heldTurnStarted;
    await waitFor(
      async () => env.runner.turnExecution.steerability(task) === 'available',
      'a Worker that takes instructions'
    );
    let isStorageFree = false;
    const itemId = allocateEntityId('it');
    const text = 'Look at the tests';
    const settle = vi.fn(async (_result: SteerResult, stored: SteerReport | null) => {
      if (!isStorageFree) throw new Error('database is locked');
      return stored?.fingerprint ?? null;
    });
    const steered = env.runner.turnExecution.steer(task, {
      itemId,
      requestId: randomUUID(),
      open: async () => {},
      dispatch: async () => ({ itemId, text, inputDigest: sha256Hex(text) }),
      settle,
    });
    const unstored = expect(steered).rejects.toThrow('database is locked');
    const report = expect.objectContaining({ disposition: 'succeeded' });
    await waitFor(async () => settle.mock.calls.length > 0, 'the report of the Harness');
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({ disposition: 'accepted' }),
      report
    );
    const stopRequestedAt = Date.now();
    await env.runner.turnExecution.stop(task);
    await waitFor(async () => env.stoppedSandboxes.length > 0, 'the stop of the Sandbox');
    expect(Date.now() - stopRequestedAt).toBeLessThan(4_000);
    // The Harness worked on it and still has the result, so it never asked for the interrupt.
    expect(env.observedInputs).toContain(text);
    expect(env.resultReplies).not.toContainEqual({ operation: 'turn.steer', status: 204 });
    expect(env.pollErrors).toEqual([]);
    expect(env.resultReplies.map(({ operation }) => operation)).not.toContain('turn.interrupt');
    // Without a report that can still come, Core settles for an unknown end.
    await unstored;
    expect(settle).toHaveBeenLastCalledWith(
      expect.objectContaining({ disposition: 'unknown' }),
      null
    );
    isStorageFree = true;
    const finished = await env.waitForTerminal(task.turnId);
    expect(finished.status, JSON.stringify(finished.error)).toBe('interrupted');
  });

  it('gives the number of an abandoned command that never arrived to the next one, and never sends the abandoned one again', async () => {
    // A-FLT-60; live steer: Harness failure or response loss, and slow native acceptance.
    const env = setupRealShimEnvironment();
    const launchId = allocateEntityId('launch');
    const harnessInstanceId = 'hinst_abandoned';
    env.broker.registerHarness({
      harnessInstanceId,
      sandboxBindingRef: 'sbind_abandoned',
      sandboxIntegrationBindingRef: 'sibind_abandoned',
      requiredAdapterKind: 'codex',
    });
    const poll = async (nextSequence?: number) => {
      const harnesses = nextSequence === undefined ? [] : [{ harnessInstanceId, nextSequence }];
      const reply = await env.hono.request('http://local/worker-control/harness/poll', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openkit-sandbox-binding': 'sbind_abandoned',
          'x-openkit-integration-binding': 'sibind_abandoned',
        },
        body: JSON.stringify({ schemaVersion: 2, report: REAL_SHIM_REPORT, harnesses }),
      });
      return reply.status === 200 ? await reply.json() : null;
    };
    const close = (harnessHandleId: string, signal?: AbortSignal) =>
      env.broker.sendHarnessCommand(
        'sbind_abandoned',
        'session.close',
        { launchId, harnessHandleId },
        signal
      );
    const patience = new AbortController();
    const abandoned = close('hnd_abandoned', patience.signal);
    // The reply to this poll is lost, and then the caller stops waiting.
    expect(await poll()).toMatchObject({ sequence: 0, body: { harnessHandleId: 'hnd_abandoned' } });
    patience.abort();
    await expect(abandoned).rejects.not.toBeInstanceOf(HarnessCommandUnsentError);

    const next = close('hnd_next');
    next.catch(() => {});
    // The Harness that did get it is still busy with it, so nothing follows.
    expect(await poll(1)).toBeNull();
    expect(await poll()).toMatchObject({ sequence: 0, body: { harnessHandleId: 'hnd_next' } });
    env.broker.unregisterHarness('sbind_abandoned');
  });

  it('redelivers the exact original inflight Harness command on dropped poll response and handles dropped result ack separately (review2-n2-d6dd876c6 A1)', async () => {
    const env = setupRealShimEnvironment();
    const launchId = allocateEntityId('launch');
    env.broker.registerHarness({
      harnessInstanceId: 'hinst_drop_poll',
      sandboxBindingRef: 'sbind_drop_poll',
      sandboxIntegrationBindingRef: 'sibind_drop_poll',
      requiredAdapterKind: 'codex',
    });
    const headers = {
      'content-type': 'application/json',
      'x-openkit-sandbox-binding': 'sbind_drop_poll',
      'x-openkit-integration-binding': 'sibind_drop_poll',
    };

    const cmd0Promise = env.broker.sendHarnessCommand('sbind_drop_poll', 'session.close', {
      launchId,
      harnessHandleId: 'hnd_drop_0',
    });

    // First poll with empty harnesses (exact real-shim first poll) selects command 0.
    const poll0First = await env.hono.request(
      new Request('http://local/worker-control/harness/poll', {
        method: 'POST',
        headers,
        body: JSON.stringify({ schemaVersion: 2, report: REAL_SHIM_REPORT, harnesses: [] }),
      })
    );
    expect(poll0First.status).toBe(200);
    const cmd0 = (await poll0First.json()) as {
      readonly harnessInstanceId: string;
      readonly operationId: string;
      readonly sequence: number;
    };
    expect(cmd0.sequence).toBe(0);

    // Simulate DROPPED 200 poll response: repeated poll with empty harnesses OR explicit nextSequence 0
    // MUST redeliver the EXACT original command (same operationId & sequence), NOT 204!
    const poll0RetryEmpty = await env.hono.request(
      new Request('http://local/worker-control/harness/poll', {
        method: 'POST',
        headers,
        body: JSON.stringify({ schemaVersion: 2, report: REAL_SHIM_REPORT, harnesses: [] }),
      })
    );
    expect(poll0RetryEmpty.status).toBe(200);
    expect(await poll0RetryEmpty.json()).toMatchObject({
      operationId: cmd0.operationId,
      sequence: 0,
    });

    const poll0RetryExplicit = await env.hono.request(
      new Request('http://local/worker-control/harness/poll', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          schemaVersion: 2,
          report: REAL_SHIM_REPORT,
          harnesses: [{ harnessInstanceId: 'hinst_drop_poll', nextSequence: 0 }],
        }),
      })
    );
    expect(poll0RetryExplicit.status).toBe(200);
    expect(await poll0RetryExplicit.json()).toMatchObject({
      operationId: cmd0.operationId,
      sequence: 0,
    });

    // Receiver executes command 0 and posts result; simulate DROPPED 204 result acknowledgement.
    const result0Payload = JSON.stringify({
      schemaVersion: 2,
      harnessInstanceId: cmd0.harnessInstanceId,
      operationId: cmd0.operationId,
      sequence: 0,
      disposition: 'succeeded',
      body: { childState: 'absent', privateState: 'absent', state: 'closed' },
    });
    const res0First = await env.hono.request(
      new Request('http://local/worker-control/harness/result', {
        method: 'POST',
        headers: besideResult(headers),
        body: result0Payload,
      })
    );
    expect(res0First.status).toBe(204);
    expect(await cmd0Promise).toMatchObject({ disposition: 'succeeded' });

    // Exact retry of dropped 204 result ack returns 204 without allocating a new command.
    const res0Retry = await env.hono.request(
      new Request('http://local/worker-control/harness/result', {
        method: 'POST',
        headers: besideResult(headers),
        body: result0Payload,
      })
    );
    expect(res0Retry.status).toBe(204);

    // Queue command 1 (sequence 1): dropped poll response with nextSequence: 1 redelivers exact command 1,
    // while omitted harness (shim holding resultRefused) returns 204.
    const cmd1Promise = env.broker.sendHarnessCommand('sbind_drop_poll', 'session.close', {
      launchId,
      harnessHandleId: 'hnd_drop_1',
    });
    const poll1First = await env.hono.request(
      new Request('http://local/worker-control/harness/poll', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          schemaVersion: 2,
          report: REAL_SHIM_REPORT,
          harnesses: [{ harnessInstanceId: 'hinst_drop_poll', nextSequence: 1 }],
        }),
      })
    );
    expect(poll1First.status).toBe(200);
    const cmd1 = (await poll1First.json()) as {
      readonly operationId: string;
      readonly sequence: number;
    };
    expect(cmd1.sequence).toBe(1);

    const poll1Retry = await env.hono.request(
      new Request('http://local/worker-control/harness/poll', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          schemaVersion: 2,
          report: REAL_SHIM_REPORT,
          harnesses: [{ harnessInstanceId: 'hinst_drop_poll', nextSequence: 1 }],
        }),
      })
    );
    expect(poll1Retry.status).toBe(200);
    expect(await poll1Retry.json()).toMatchObject({
      operationId: cmd1.operationId,
      sequence: 1,
    });

    const poll1Omitted = await env.hono.request(
      new Request('http://local/worker-control/harness/poll', {
        method: 'POST',
        headers,
        body: JSON.stringify({ schemaVersion: 2, report: REAL_SHIM_REPORT, harnesses: [] }),
      })
    );
    expect(poll1Omitted.status).toBe(204);

    // Conflicting result for already-settled cmd0 refuses 409 and blocks further redelivery.
    const conflictRes = await env.hono.request(
      new Request('http://local/worker-control/harness/result', {
        method: 'POST',
        headers: besideResult(headers),
        body: JSON.stringify({
          schemaVersion: 2,
          harnessInstanceId: cmd0.harnessInstanceId,
          operationId: cmd0.operationId,
          sequence: 0,
          disposition: 'refused',
          body: { reasonCode: 'stale' },
        }),
      })
    );
    expect(conflictRes.status).toBe(409);
    const pollAfterRefusal = await env.hono.request(
      new Request('http://local/worker-control/harness/poll', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          schemaVersion: 2,
          report: REAL_SHIM_REPORT,
          harnesses: [{ harnessInstanceId: 'hinst_drop_poll', nextSequence: 1 }],
        }),
      })
    );
    expect(pollAfterRefusal.status).toBe(204);
    env.broker.unregisterHarness('sbind_drop_poll');
    await expect(cmd1Promise).rejects.toThrow();
  });

  it('persists accepted Worker control records before HTTP 200 and serves exact replay + conflict detection across Core broker replacement (review2-n2-d6dd876c6 A2)', async () => {
    const capturedRequests = new Map<
      string,
      { readonly headers: Record<string, string>; readonly body: string }
    >();
    const env = setupRealShimEnvironment({
      onWorkerControlRequest: (path, init) => {
        if (path === '/worker-control/final-status' || path === '/worker-control/events/append') {
          if (!capturedRequests.has(path)) {
            capturedRequests.set(path, { headers: { ...init.headers }, body: init.body });
          }
        }
      },
    });
    const task = await env.admitTask('Persist control records across restart.');
    await env.runner.turnExecution.begin(task, {
      requestId: task.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const finished = await env.waitForTerminal(task.turnId);
    expect(finished.status, JSON.stringify(finished.error)).toBe('completed');

    const capturedFinal = capturedRequests.get('/worker-control/final-status');
    const capturedEvent = capturedRequests.get('/worker-control/events/append');
    expect(capturedFinal).toBeDefined();
    expect(capturedEvent).toBeDefined();
    const parsedFinal = JSON.parse(capturedFinal!.body) as {
      readonly lineage: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly launchId: string;
        readonly packageSnapshotId: string;
        readonly requestId?: string | null;
      };
      readonly sequence: number;
      readonly body: {
        readonly status: string;
        readonly stopReason: string;
        readonly evidenceManifestDigests: Record<string, string>;
      };
    };

    // Simulate Core process replacement: stop the old runner, close the old fixture handles so
    // the storage worker shuts down cleanly with checkpoint, then mount a BRAND NEW broker with
    // completely empty in-memory maps against the exact same dataRoot (zero second Worker launch!).
    await env.stopEnv();
    if (env.fixture.core.open) env.fixture.core.close();
    if (env.fixture.workspace.open) env.fixture.workspace.close();
    await shutdownAllCoreStorageClients();
    const replacementBroker = createWorkerHarnessBroker({
      dataRoot: env.fixture.dataRoot,
      gateway: env.gateway,
      runtimeConfig: env.runtimeConfig,
      readWorkerAdmission: async () => null,
      onRawOutputStop: async () => {},
    });
    const replacementHono = new Hono();
    replacementBroker.mountRoutes(replacementHono as never);

    // 1. Retained accepted final-status receipt survives separately in nanohost.sqlite (A-FLT-47).
    const retainedFinal = await readAcceptedWorkerFinalStatusOffMain(
      env.fixture.dataRoot,
      parsedFinal.lineage
    );
    expect(retainedFinal).not.toBeNull();
    expect(retainedFinal?.status).toBe('completed');
    expect(retainedFinal?.sequence).toBe(parsedFinal.sequence);

    // 2. Exact replay of /worker-control/final-status on the replacement broker returns 200!
    const replayFinal = await replacementHono.request(
      new Request('http://local/worker-control/final-status', {
        method: 'POST',
        headers: capturedFinal!.headers,
        body: capturedFinal!.body,
      })
    );
    expect(replayFinal.status).toBe(200);
    expect(await replayFinal.json()).toMatchObject({
      accepted: true,
      nextExpectedSequence: parsedFinal.sequence + 1,
    });

    // 3. Exact replay of /worker-control/events/append on the replacement broker returns 200!
    const replayEvent = await replacementHono.request(
      new Request('http://local/worker-control/events/append', {
        method: 'POST',
        headers: capturedEvent!.headers,
        body: capturedEvent!.body,
      })
    );
    expect(replayEvent.status).toBe(200);
    expect(await replayEvent.json()).toMatchObject({ accepted: true });

    // 4. Conflicting payload on the accepted final-status sequence returns 409 sequence_conflict!
    const conflictingFinal = await replacementHono.request(
      new Request('http://local/worker-control/final-status', {
        method: 'POST',
        headers: capturedFinal!.headers,
        body: JSON.stringify({
          ...parsedFinal,
          body: { ...parsedFinal.body, status: 'failed', stopReason: 'error' },
        }),
      })
    );
    expect(conflictingFinal.status).toBe(409);

    // 5. A brand-new (never-accepted) artifact notice on the closed/restarted session is refused 403!
    const freshArtifactAfterRestart = await replacementHono.request(
      new Request('http://local/worker-control/artifacts', {
        method: 'POST',
        headers: capturedFinal!.headers,
        body: JSON.stringify({
          lineage: parsedFinal.lineage,
          sequence: 0,
          artifact: { title: 'Late', path: '/workspace/late.txt' },
        }),
      })
    );
    expect(freshArtifactAfterRestart.status).toBe(403);
  });

  it('honors a stop arriving before turn.start and arms interrupt grace timer for a stop arriving during turn.start reply wait (review2-n2-d6dd876c6 B1)', async () => {
    // Part 1: Stop arrives while session.open is in progress (BEFORE turn.start is submitted).
    let enteredSessionOpen!: () => void;
    const sessionOpenStarted = new Promise<void>((resolve) => {
      enteredSessionOpen = resolve;
    });
    let releaseSessionOpen!: () => void;
    const sessionOpenGate = new Promise<void>((resolve) => {
      releaseSessionOpen = resolve;
    });
    let sawTurnStart = false;
    const envPreStart = setupRealShimEnvironment({
      onBeforeHarnessHandle: async (operation) => {
        if (operation === 'session.open') {
          enteredSessionOpen();
          await sessionOpenGate;
        }
        if (operation === 'turn.start') {
          sawTurnStart = true;
        }
      },
    });
    const preTask = await envPreStart.admitTask('Stop before native turn.start.');
    await envPreStart.runner.turnExecution.begin(preTask, {
      requestId: preTask.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    await sessionOpenStarted;
    await envPreStart.runner.turnExecution.stop(preTask);
    releaseSessionOpen();

    const preFinished = await envPreStart.waitForTerminal(preTask.turnId);
    expect(envPreStart.pollErrors).toEqual([]);
    expect(sawTurnStart).toBe(false);
    expect(preFinished.status, JSON.stringify(preFinished.error)).toBe('interrupted');
    expect(preFinished.error).toMatchObject({ code: 'turn_interrupted' });
    expect(await listOpenExecutionSandboxesOffMain(envPreStart.fixture.dataRoot)).toHaveLength(0);
    await envPreStart.stopEnv();

    // Part 2: Stop arrives DURING the turn.start result reply wait (before armInterruptDeadline is installed)
    // while the Worker ignores interrupt. The short interruptGraceMs (250ms) MUST bound it instead of hanging
    // for the full executionMs (10s)!
    let enteredTurnStartReply!: () => void;
    const turnStartReplyWaiting = new Promise<void>((resolve) => {
      enteredTurnStartReply = resolve;
    });
    let releaseTurnStartReply!: () => void;
    const turnStartReplyGate = new Promise<void>((resolve) => {
      releaseTurnStartReply = resolve;
    });
    const envDuringReply = setupRealShimEnvironment({
      holdTurn: true,
      ignoreInterrupt: true,
      budgets: {
        startupMs: 10_000,
        executionMs: 10_000,
        interruptGraceMs: 250,
        stopWaitMs: 2_000,
      },
      onBeforeHarnessResult: async (operation) => {
        if (operation === 'turn.start') {
          enteredTurnStartReply();
          await turnStartReplyGate;
        }
      },
    });
    const replyTask = await envDuringReply.admitTask('Stop during turn.start reply wait.');
    await envDuringReply.runner.turnExecution.begin(replyTask, {
      requestId: replyTask.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    await turnStartReplyWaiting;
    const stopRequestedAt = Date.now();
    await envDuringReply.runner.turnExecution.stop(replyTask);
    releaseTurnStartReply();

    const replyFinished = await envDuringReply.waitForTerminal(replyTask.turnId);
    const elapsedMs = Date.now() - stopRequestedAt;
    expect(replyFinished.status, JSON.stringify(replyFinished.error)).toBe('interrupted');
    expect(elapsedMs).toBeLessThan(4_000);
    await envDuringReply.stopEnv();
  });

  /** Runs a Turn in which the Worker observes these contents of two parts each. */
  async function observing(
    contents: readonly Buffer[],
    prepare: (env: ReturnType<typeof setupRealShimEnvironment>, turnId: string) => Promise<void>,
    /** What the report at this index says: its id, and its place among the observations. */
    reportOf = (index: number) => ({ id: `obs-${index}`, place: index })
  ) {
    const refusals: unknown[] = [];
    const env = setupRealShimEnvironment({
      onInputReceived: ({ runtimeCapture }) => {
        contents.forEach((body, index) => {
          const { id, place } = reportOf(index);
          const emitted = runtimeCapture?.emit(
            {
              observationId: id,
              sourceRef: 'source-1',
              sourceSequence: place,
              observedAt: '2026-12-23T00:00:00.000Z',
              fact: {
                kind: 'assistant',
                runtimeOriginRef: null,
                phase: 'completed',
                messageRef: `message-${place}`,
                representation: 'snapshot',
              },
              content: {
                state: 'expected',
                mediaType: 'text/plain',
                boundary: 'assistant-message',
                bytes: body.byteLength,
                sha256: `sha256:${createHash('sha256').update(body).digest('hex')}`,
                chunkCount: 2,
              },
            },
            body
          );
          emitted?.catch((refused: unknown) => refusals.push(refused));
        });
      },
    });
    const task = await env.admitTask('Observe this.');
    await prepare(env, task.turnId);

    // Core stores each receipt of an observation, and the Worker loses the first answer to each.
    const client = getCoreStorageClient(env.fixture.dataRoot);
    const write = client.write.bind(client) as (...call: unknown[]) => Promise<unknown>;
    const lost = new Set<string>();
    const spy = vi.spyOn(client, 'write').mockImplementation(async (...call: unknown[]) => {
      const answer = await write(...call);
      const { op } = call[1] as { readonly op: string };
      const { recordJson } = call[2] as { readonly recordJson?: string };
      if (op !== 'execution.worker-control.accept-record' || !recordJson) return answer;
      const { event, sequence } = JSON.parse(recordJson);
      if (!event?.type.startsWith('observation.') || lost.has(sequence)) return answer;
      lost.add(sequence);
      throw new Error('The answer of the storage was lost.');
    });
    stoppers.push(() => spy.mockRestore());

    await env.runner.turnExecution.begin(task, {
      requestId: task.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    // What the Worker refused on the way is for each case to judge.
    await waitFor(
      async () => (await getTurnMetadata(env.coreHistory, task.turnId)).completedAt !== null,
      `turn ${task.turnId} terminal`
    );
    const finished = await getTurn(env.coreHistory, task.turnId);
    expect(lost.size).toBeGreaterThan(0);
    const kept = (await listTurnObservations(env.coreHistory, task.turnId))!.observations;

    const problems = env.pollErrors.splice(0);
    await env.stopEnv();
    env.fixture.core.close();
    env.fixture.workspace.close();
    await shutdownAllCoreStorageClients();
    const nanohost = new Database(serverStoragePath(env.fixture.dataRoot, 'nanohost'), {
      readonly: true,
    });
    const receipts = nanohost
      .prepare(`SELECT record_json AS json FROM worker_control_records`)
      .all() as { readonly json: string }[];
    nanohost.close();
    return {
      finished,
      kept,
      problems,
      refusals,
      receipts: receipts
        .map(({ json }) => JSON.parse(json))
        .filter(({ event }) => event?.type.startsWith('observation.')),
    };
  }

  it('A-STO-95, A-FLT-60: keeps what the Worker observes with its Turn, also when it loses each answer once', async () => {
    const part = 48 * 1024;
    const whole = Buffer.from('observed '.repeat(6_000));
    // The credential begins in the first part and ends in the second.
    const secret = Buffer.concat([
      whole.subarray(0, part - 9),
      Buffer.from(OBSERVED_CREDENTIAL),
      whole.subarray(0, 900),
    ]);
    const { finished, kept, problems, receipts } = await observing([whole, secret], async () => {});
    expect(finished.status, JSON.stringify(finished.error)).toBe('completed');
    expect(problems).toEqual([]);
    const belowOf = (id: string) => kept.filter(({ parent }) => parent === id);
    const content = belowOf('worker:obs-0');
    const bytesOf = ({ content }: (typeof kept)[number]) => Buffer.from(content ?? '', 'base64');
    expect(Buffer.concat(content.map(bytesOf)).equals(whole)).toBe(true);
    expect(content.at(-1)).toMatchObject({ type: 'capture.published', payload: { chunkCount: 2 } });
    // Content with a credential is left out as a whole, not only the part that shows it.
    expect(belowOf('worker:obs-1').map(({ type, content }) => [type, content])).toEqual([
      ['capture.content', undefined],
      ['capture.unavailable', undefined],
    ]);
    const parts = receipts.filter(({ event }) => event.type === 'observation.content.chunk');
    expect(parts).toHaveLength(4);
    for (const { event } of parts) {
      expect(event.data).not.toHaveProperty('data');
      expect(event.data).toMatchObject({
        bytes: expect.any(Number),
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    }
  });

  it('A-FLT-60: tells the Worker again that a full Turn keeps no more, and the Turn still ends as it should', async () => {
    const content = Buffer.from('observed '.repeat(6_000));
    // The first content takes seven units: its four rows and three receipts.
    const earlier = TURN_OBSERVATION_LIMITS.units - 7;
    const { finished, kept, receipts } = await observing(
      [content, content],
      async (env, turnId) => {
        const fill = Array.from({ length: earlier }, (_, n) => ({
          id: `earlier-${n}`,
          type: 'model.observed',
          ts: '2026-12-23T00:00:00.000Z',
          obs: 'nanocore' as const,
          payload: {},
        }));
        await Promise.all(
          fill.map((observation) => recordTurnObservation(env.coreHistory, turnId, observation))
        );
      }
    );
    expect(finished.status, JSON.stringify(finished.error)).toBe('completed');
    expect(kept.at(-1)).toMatchObject({ parent: 'worker:obs-0', type: 'capture.published' });
    const keptReceipts = receipts.filter(({ observationOmitted }) => !observationOmitted);
    expect(kept.length + keptReceipts.length).toBe(TURN_OBSERVATION_LIMITS.units);
    // The Worker heard that its second observation is not kept, and sent nothing of its content.
    expect(receipts.filter((receipt) => !keptReceipts.includes(receipt))).toMatchObject([
      { event: { type: 'observation.recorded', data: { observationId: 'obs-1' } } },
    ]);
  });

  it.each([
    ['the same report', 0, 'worker_observation_reported_twice'],
    ['another report under its name', 1, 'conflict'],
  ])(
    'A-FLT-60: writes nothing for a second report of an observation: %s',
    async (_, place, code) => {
      const content = Buffer.from('observed '.repeat(6_000));
      const { kept, receipts, refusals } = await observing(
        [content, content],
        async () => {},
        (index) => ({ id: 'obs-same', place: index * place })
      );
      expect(refusals).toMatchObject([{ code }]);
      expect(kept.map(({ type }) => type)).toEqual([
        'runtime.observed',
        'capture.content',
        'capture.content',
        'capture.published',
      ]);
      expect(receipts).toHaveLength(3);
    }
  );

  it('ends interrupted when worker-shim stops live events/append delivery on interrupt with diagnostics.transcript=incomplete (review2-n2-d6dd876c6 B2)', async () => {
    const env = setupRealShimEnvironment({
      holdTurn: true,
      onWorkerControlRequest: async (path, init) => {
        if (path === '/worker-control/events/append') {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 2_000);
            init.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(init.signal?.reason ?? new Error('Aborted live event delivery.'));
              },
              { once: true }
            );
          });
        }
      },
    });
    const task = await env.admitTask('Interrupt while turn.started live append is in-flight.');
    await env.runner.turnExecution.begin(task, {
      requestId: task.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    await env.heldTurnStarted;
    await env.runner.turnExecution.stop(task);

    const finished = await env.waitForTerminal(task.turnId);
    expect(env.pollErrors).toEqual([]);
    expect(finished.status, JSON.stringify(finished.error)).toBe('interrupted');
    expect(finished.error).toMatchObject({ code: 'turn_interrupted' });
    expect(await listOpenExecutionSandboxesOffMain(env.fixture.dataRoot)).toHaveLength(0);
  });

  it('reconciles a storage-committed final_status on live replay with original acceptedAt when return from storage is dropped (review2-n2-a98d26c4b A1)', async () => {
    const env = setupRealShimEnvironment({
      budgets: {
        startupMs: 5_000,
        executionMs: 3_000,
        interruptGraceMs: 500,
        stopWaitMs: 2_000,
      },
    });
    const client = getCoreStorageClient(env.fixture.dataRoot);
    const origWrite = client.write.bind(client) as (...call: unknown[]) => Promise<unknown>;
    let droppedFirstFinalReturn = false;
    let firstCommittedAcceptedAt: string | null = null;
    let finalWriteCount = 0;
    const writeSpy = vi.spyOn(client, 'write').mockImplementation(async (...call: unknown[]) => {
      const op = (call[1] as { readonly op?: string } | undefined)?.op;
      const input = call[2] as { readonly operation?: string } | undefined;
      if (op === 'execution.worker-control.accept-record' && input?.operation === 'final_status') {
        finalWriteCount += 1;
        const committed = (await origWrite(...call)) as {
          readonly value?: { readonly status?: string; readonly acceptedAt?: string };
        };
        if (!droppedFirstFinalReturn) {
          droppedFirstFinalReturn = true;
          firstCommittedAcceptedAt = committed.value?.acceptedAt ?? null;
          // Simulate lost return between storage commit and broker handler (storage DID commit!).
          throw new Error('injected_lost_storage_return_after_final_commit');
        }
        return committed;
      }
      return origWrite(...call);
    });
    stoppers.push(() => writeSpy.mockRestore());

    const task = await env.admitTask('Drop storage return after first final_status commit.');
    await env.runner.turnExecution.begin(task, {
      requestId: task.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });

    const finished = await env.waitForTerminal(task.turnId);
    writeSpy.mockRestore();
    expect(droppedFirstFinalReturn).toBe(true);
    expect(finalWriteCount).toBeGreaterThanOrEqual(2);
    expect(firstCommittedAcceptedAt).not.toBeNull();
    expect(env.pollErrors).toEqual([]);
    expect(finished.status, JSON.stringify(finished.error)).toBe('completed');
    expect(await listOpenExecutionSandboxesOffMain(env.fixture.dataRoot)).toHaveLength(0);
    const bindings = await listWorkerStorageBindingsOffMain(
      env.fixture.dataRoot,
      env.fixture.workspaceId
    );
    expect(bindings[0]?.state).toBe('idle');
    // Verify original committed acceptedAt was preserved in nanohost.sqlite (not overwritten on replay).
    const nh = new Database(serverStoragePath(env.fixture.dataRoot, 'nanohost'), {
      readonly: true,
    });
    try {
      const row = nh
        .prepare(
          `SELECT accepted_at AS acceptedAt FROM worker_control_records
           WHERE turn_id = ? AND operation = 'final_status' AND record_key = 'final'`
        )
        .get(task.turnId) as { readonly acceptedAt: string } | undefined;
      expect(row?.acceptedAt).toBe(firstCommittedAcceptedAt);
    } finally {
      nh.close();
    }
  });

  it('takes the start back when the stop arrives before the Harness got it', async () => {
    const received: string[] = [];
    const env = setupRealShimEnvironment({
      onBeforeHarnessHandle: (operation) => {
        received.push(operation);
      },
    });
    const task = await env.admitTask('Stop while the start is queued.');
    const send = env.broker.sendHarnessCommand.bind(env.broker);
    let stopped: Promise<void> | null = null;
    vi.spyOn(env.broker, 'sendHarnessCommand').mockImplementation((binding, operation, ...rest) => {
      const sent = send(binding, operation, ...rest);
      if (operation === 'turn.start') stopped = env.runner.turnExecution.stop(task);
      return sent;
    });
    await env.runner.turnExecution.begin(task, {
      requestId: task.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const finished = await env.waitForTerminal(task.turnId);
    expect(stopped).not.toBeNull();
    await stopped;
    expect(received).toContain('session.open');
    expect(received).not.toContain('turn.start');
    expect(received).not.toContain('turn.interrupt');
    expect(finished.status).toBe('interrupted');
    expect(finished.error).toMatchObject({ code: 'turn_interrupted' });
    expect(env.pollErrors).toEqual([]);
    expect(await listOpenExecutionSandboxesOffMain(env.fixture.dataRoot)).toHaveLength(0);
    await env.stopEnv();
  });

  it('rechecks stop right at native turn.start submission after checkpoint bind and bounds held turn.start replies from the stop request (review2-n2-a98d26c4b B1)', async () => {
    // Part 1: Stop arrives RIGHT AFTER bindWorkerCheckpointOffMain (after participant join & History start,
    // immediately before turn.start submission) -> Harness NEVER receives turn.start, Turn ends interrupted
    // (turn_interrupted), and prepared Sandbox + Volume are cleanly released!
    let sawTurnStart = false;
    const envPreSubmit = setupRealShimEnvironment({
      onBeforeHarnessHandle: async (operation) => {
        if (operation === 'turn.start') {
          sawTurnStart = true;
        }
      },
    });
    const taskPreSubmit = await envPreSubmit.admitTask('Stop immediately after checkpoint bind.');
    const clientPre = getCoreStorageClient(envPreSubmit.fixture.dataRoot);
    const origWritePre = clientPre.write.bind(clientPre) as (
      ...call: unknown[]
    ) => Promise<unknown>;
    let injectedPreSubmitStop = false;
    const bindSpy = vi.spyOn(clientPre, 'write').mockImplementation(async (...call: unknown[]) => {
      const op = (call[1] as { readonly op?: string } | undefined)?.op;
      const result = await origWritePre(...call);
      if (op === 'execution.worker-checkpoint.bind' && !injectedPreSubmitStop) {
        injectedPreSubmitStop = true;
        await envPreSubmit.runner.turnExecution.stop(taskPreSubmit);
      }
      return result;
    });
    stoppers.push(() => bindSpy.mockRestore());

    await envPreSubmit.runner.turnExecution.begin(taskPreSubmit, {
      requestId: taskPreSubmit.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const preFinished = await envPreSubmit.waitForTerminal(taskPreSubmit.turnId);
    bindSpy.mockRestore();
    expect(injectedPreSubmitStop).toBe(true);
    expect(sawTurnStart).toBe(false);
    expect(envPreSubmit.pollErrors).toEqual([]);
    expect(preFinished.status, JSON.stringify(preFinished.error)).toBe('interrupted');
    expect(preFinished.error).toMatchObject({ code: 'turn_interrupted' });
    expect(await listOpenExecutionSandboxesOffMain(envPreSubmit.fixture.dataRoot)).toHaveLength(0);
    const preBindings = await listWorkerStorageBindingsOffMain(
      envPreSubmit.fixture.dataRoot,
      envPreSubmit.fixture.workspaceId
    );
    expect(preBindings[0]?.state).toBe('idle');
    await envPreSubmit.stopEnv();

    // Part 2: Hold the real Harness turn.start reply BEYOND interruptGraceMs (do NOT release early!).
    // stop() MUST start the grace clock immediately at the request so the run aborts right at interruptGraceMs
    // (well below startupMs=10s / executionMs=10s).
    let enteredTurnStartReply!: () => void;
    const turnStartReplyWaiting = new Promise<void>((resolve) => {
      enteredTurnStartReply = resolve;
    });
    let releaseTurnStartReply!: () => void;
    const turnStartReplyHold = new Promise<void>((resolve) => {
      releaseTurnStartReply = resolve;
    });
    const envHeldReply = setupRealShimEnvironment({
      holdTurn: true,
      ignoreInterrupt: true,
      budgets: {
        startupMs: 10_000,
        executionMs: 10_000,
        interruptGraceMs: 250,
        stopWaitMs: 600,
      },
      onBeforeHarnessResult: async (operation) => {
        if (operation === 'turn.start') {
          enteredTurnStartReply();
          await turnStartReplyHold;
        }
      },
    });
    stoppers.push(() => releaseTurnStartReply());
    const heldTask = await envHeldReply.admitTask('Hold turn.start reply past interrupt grace.');
    await envHeldReply.runner.turnExecution.begin(heldTask, {
      requestId: heldTask.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    await turnStartReplyWaiting;
    const stopRequestedAt = Date.now();
    await envHeldReply.runner.turnExecution.stop(heldTask);
    // Keep turnStartReplyHold UNRELEASED while waiting for grace expiry!
    const heldFinished = await envHeldReply.waitForTerminal(heldTask.turnId, 4_000);
    const elapsedMs = Date.now() - stopRequestedAt;
    releaseTurnStartReply();

    expect(heldFinished.status, JSON.stringify(heldFinished.error)).toBe('interrupted');
    expect(heldFinished.error).toMatchObject({ code: 'worker_deadline_exceeded' });
    expect(elapsedMs).toBeLessThan(2_500);
    // The outcome stays unknown, but the Host proved the end of the Sandbox, so nothing stays held for it.
    await expect
      .poll(() => listOpenExecutionSandboxesOffMain(envHeldReply.fixture.dataRoot))
      .toEqual([]);
    const heldBindings = await listWorkerStorageBindingsOffMain(
      envHeldReply.fixture.dataRoot,
      envHeldReply.fixture.workspaceId
    );
    expect(heldBindings[0]?.state).toBe('idle');
    await envHeldReply.stopEnv();
  });
});
