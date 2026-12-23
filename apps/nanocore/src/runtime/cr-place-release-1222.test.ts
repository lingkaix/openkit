// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  canonicalNativeEnvironment,
  WorkerCanonicalEventRecordEmissionSchema,
} from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import {
  deriveExecutionCaptureCollectionId,
  listOpenExecutionSandboxesOffMain,
  listUnsettledStoppedSandboxesOffMain,
  mutateExecutionSandboxLifecycleOffMain,
  recordSandboxReleaseHandoffOffMain,
} from '../storage/execution-turn-storage-ops.js';
import { coreDbPath, serverStoragePath, workspaceDbPath } from '../storage/fs-layout.js';
import { applyServerOwnerJournal } from '../storage/migrate.js';
import { mutateNanoHostDesiredObjectsOffMain } from '../storage/nanohost-desired-objects-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  listWorkerStorageBindingsOffMain,
  readWorkerStorageBindingOffMain,
} from '../storage/worker-storage-binding-storage-ops.js';
import { startCore } from '../test-support/core-process.js';
import {
  besideResult,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  workerTurn,
} from '../test-support/outside-host.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { admitStartedTurn } from './turn-commands.js';
import { getTurn, getTurnMetadata, workspaceHistory } from './work-history.js';
import { createThread } from './work-history-writes.js';
import { createWorkerHarnessBroker, type WorkerHarnessBroker } from './worker-harness-broker.js';
import type { WorkerStorageLayout } from './worker-storage-binding-records.js';
import type { WorkerStorageInspector } from './worker-storage-bindings.js';
import {
  createWorkerTurnRunner,
  type WorkerTurnBudgets,
  type WorkerTurnRunner,
} from './worker-turn-runner.js';
import { readWorkspaceCollection } from './workspace-snapshot-chain.js';

const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const EMPTY_HEAD = {
  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
};
const CHANGED_HEAD = {
  tree: '1111111111111111111111111111111111111111',
  manifest: '2222222222222222222222222222222222222222',
};
const LAYOUT: WorkerStorageLayout = {
  family: 'openkit-base',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: { os: 'linux', architecture: 'x86_64' },
  targets: [{ target: '/workspace' }],
};

const fixtures: StorageFixture[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  for (const fixture of fixtures) {
    if (fixture.workspace.open) fixture.workspace.close();
    if (fixture.core.open) fixture.core.close();
  }
  await shutdownAllCoreStorageClients();
  while (fixtures.length > 0) {
    await fixtures.pop()?.close();
  }
});

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8_000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

/** The native conversation that every Worker of this file reports from its start. */
const CONVERSATION = 'c'.repeat(64);
const conversationReport = (digest: string | undefined) => ({
  nativeHandleDigest: digest ?? null,
  nativeHandleState: digest ? 'ready' : 'pending',
});

function makeRuntimeConfigAndGateway(workspaceId: string) {
  const runtimeConfig = {
    current: () => ({
      version: 1,
      openKitConfig: { security: {} },
      agentManifests: [
        {
          schemaVersion: 1,
          id: 'agent_codex_host',
          displayName: 'Codex Worker',
          models: { preferredLogicalModelId: 'smart', allowedLogicalModelIds: ['smart'] },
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
      providerRegistry: new ProviderRegistry([
        {
          baseUrl: 'https://openrouter.ai/api/v1',
          defaultModel: 'openai/gpt-5.1',
          displayName: 'Agent OpenRouter',
          id: 'agent-openrouter',
          kind: 'custom',
          models: ['openai/gpt-5.1'],
          vendor: 'openrouter',
        },
      ]),
      workspaceConfigs: [{ workspaceId, config: { workspace: { agents: [] } } }],
      workspaceDataSourceCatalogs: [],
      userConfigs: [],
    }),
  } as unknown as RuntimeConfigManager;
  const gateway = {
    providerCredentialConfigured: () => true,
    providerSubscriptionAccountManager: undefined,
  } as unknown as GatewayModule;
  return { runtimeConfig, gateway };
}

interface CrHarness {
  readonly fixture: StorageFixture;
  readonly userId: string;
  readonly targetId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly defaultsDigest: string;
  readonly runtimeConfig: RuntimeConfigManager;
  readonly gateway: GatewayModule;
  readonly hosts: HostsCoreModule;
  readonly broker: WorkerHarnessBroker;
  readonly hono: Hono;
  readonly runner: WorkerTurnRunner;
  readonly shutdown: AbortController;
  readonly state: {
    createCalls: number;
    deleteCalls: number;
    collectCaptureCalls: number;
    exportCalls: number;
    turnStartCount: number;
    dropTurnStartReply: boolean;
    skipFinalStatus: boolean;
    silentOnStopCommands: boolean;
    holdBeforeFinalStatus: Promise<void> | null;
    capturedTokens: {
      control?: string;
      capability?: string;
      inference?: string;
    };
    capturedTurnStartEnvelope: {
      launchId: string;
      packageSnapshotId: string;
      harnessInstanceId: string;
      operationId: string;
      sequence: number;
      headers: Record<string, string>;
    } | null;
    collectCapture: () => Record<string, unknown> | Promise<Record<string, unknown>>;
    lastSpec: Record<string, unknown> | null;
  };
  admitAndBegin(
    input: string,
    threadId?: string
  ): Promise<{ threadId: string; turnId: string; requestId: string }>;
  stopRunner(): Promise<void>;
  coldRestartRunner(): Promise<WorkerTurnRunner>;
  readCoreAuditActions(): readonly string[];
  readCoverageCount(sandboxRuntimeId: string): number;
}

function createCrHarness(budgets?: WorkerTurnBudgets): CrHarness {
  const userId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId]);
  fixtures.push(fixture);
  const targetId = 'host-cr';
  const deploymentId = 'dep-cr';
  const physicalEpoch = allocateEntityId('hepoch');
  const receiptStoreId = 'b'.repeat(64);
  const now = '2026-12-22T05:00:00.000Z';

  fixture.core
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, kind, status)
       VALUES (?, 'Owner', ?, 1, 'human', 'active')`
    )
    .run(userId, `${userId}@example.test`);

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
    nh.prepare(
      `INSERT INTO nanohost_physical_epochs (
         deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation
       ) VALUES (?, ?, ?, 0)`
    ).run(deploymentId, targetId, physicalEpoch);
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
      'req_img_cr',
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

  const { runtimeConfig, gateway } = makeRuntimeConfigAndGateway(fixture.workspaceId);
  const state: CrHarness['state'] = {
    createCalls: 0,
    deleteCalls: 0,
    collectCaptureCalls: 0,
    exportCalls: 0,
    turnStartCount: 0,
    dropTurnStartReply: false,
    skipFinalStatus: false,
    silentOnStopCommands: false,
    holdBeforeFinalStatus: null,
    capturedTokens: {},
    capturedTurnStartEnvelope: null,
    collectCapture: () => ({ outcome: 'no_new_head', unstable: false }),
    lastSpec: null,
  };

  let activeShutdown = new AbortController();
  let activeBroker = createWorkerHarnessBroker({
    dataRoot: fixture.dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });
  let activeHono = new Hono();
  activeBroker.mountRoutes(activeHono as never);
  const pollTimers: Array<ReturnType<typeof setInterval>> = [];
  const importedPackages = new Map<string, { readonly scope?: { readonly requestId?: string } }>();
  let lastLineage: Record<string, unknown> | null = null;

  const objectExchange = {
    waitForSessionReady: async () => {},
    startSandboxObject: async (req: { readonly spec: Record<string, unknown> }) => {
      state.createCalls += 1;
      state.lastSpec = req.spec;
      const spec = req.spec as {
        incarnationId: string;
        sandboxId: string;
        attemptId: string;
        createRequestId: string;
        sandboxBindingRef: string;
        sandboxIntegrationBindingRef: string;
        storage: {
          attachmentGeneration: number;
          layoutDigest: string;
          scopeDigest: string;
          storageRef: string;
          targets: readonly { target: string; volumeRef: string }[];
        };
      };
      const startNow = new Date().toISOString();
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
      const coreNow = new Database(coreDbPath(fixture.dataRoot));
      try {
        coreNow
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
          .run(targetId, physicalEpoch, '0'.repeat(64), startNow);
        coreNow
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
            startNow,
            startNow
          );
      } finally {
        coreNow.close();
      }
      const headers = {
        'content-type': 'application/json',
        'x-openkit-sandbox-binding': spec.sandboxBindingRef,
        'x-openkit-integration-binding': spec.sandboxIntegrationBindingRef,
      };
      let polling = false;
      const honoRef = activeHono;
      const shutdownRef = activeShutdown;
      const timer = setInterval(() => {
        if (polling || shutdownRef.signal.aborted) return;
        polling = true;
        void (async () => {
          try {
            const pollRes = await honoRef.request(
              new Request('http://local/worker-control/harness/poll', {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  schemaVersion: 2,
                  report: {
                    contract: 'openkit-worker-v2',
                    adapters: [
                      { kind: 'codex', nativeVersion: '0.169.0', features: ['turn.steer'] },
                    ],
                  },
                }),
              })
            );
            if (pollRes.status !== 200) return;
            const cmd = (await pollRes.json()) as {
              harnessInstanceId: string;
              operationId: string;
              sequence: number;
              operation: string;
              body: Record<string, unknown>;
            };
            if (cmd.operation === 'turn.start') {
              state.turnStartCount += 1;
              state.capturedTokens = {
                control: String(cmd.body.workerControlToken ?? ''),
                capability: String(cmd.body.capabilityToken ?? ''),
                inference: String(cmd.body.inferenceToken ?? ''),
              };
              state.capturedTurnStartEnvelope = {
                launchId: String(cmd.body.launchId),
                packageSnapshotId: String(cmd.body.packageSnapshotId),
                harnessInstanceId: cmd.harnessInstanceId,
                operationId: cmd.operationId,
                sequence: cmd.sequence,
                headers,
              };
              if (state.dropTurnStartReply) {
                return;
              }
            }
            if (
              state.silentOnStopCommands &&
              (cmd.operation === 'turn.interrupt' || cmd.operation === 'session.close')
            ) {
              return;
            }
            const body: Record<string, unknown> =
              cmd.operation === 'session.open'
                ? {
                    ...conversationReport(
                      (cmd.body.resume as { digest: string } | undefined)?.digest
                    ),
                    maxActiveTurns: 1,
                    state: 'open',
                  }
                : cmd.operation === 'turn.start'
                  ? {
                      ...conversationReport(CONVERSATION),
                      state: 'started',
                    }
                  : cmd.operation === 'turn.interrupt'
                    ? { childState: 'absent', state: 'interrupted' }
                    : { childState: 'absent', privateState: 'absent', state: 'closed' };
            await honoRef.request(
              new Request('http://local/worker-control/harness/result', {
                method: 'POST',
                headers: besideResult(headers),
                body: JSON.stringify({
                  schemaVersion: 2,
                  harnessInstanceId: cmd.harnessInstanceId,
                  operationId: cmd.operationId,
                  sequence: cmd.sequence,
                  disposition: 'succeeded',
                  body,
                }),
              })
            );
            if (cmd.operation === 'turn.start' && !state.skipFinalStatus) {
              if (state.holdBeforeFinalStatus) {
                await state.holdBeforeFinalStatus;
              }
              if (shutdownRef.signal.aborted) return;
              const launchId = String(cmd.body.launchId);
              const requestId = String(importedPackages.get(launchId)?.scope?.requestId ?? '');
              const lineage = {
                workspaceId: String(cmd.body.workspaceId),
                threadId: String(cmd.body.threadId),
                turnId: String(cmd.body.turnId),
                launchId,
                packageSnapshotId: String(cmd.body.packageSnapshotId),
                requestId,
              };
              lastLineage = lineage;
              await honoRef.request(
                new Request('http://local/worker-control/final-status', {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${String(cmd.body.workerControlToken)}`,
                  },
                  body: JSON.stringify({
                    schemaVersion: 2,
                    operation: 'final_status',
                    sequence: 0,
                    lineage,
                    body: {
                      status: 'completed',
                      stopReason: 'completed',
                      evidenceManifestDigests: {},
                    },
                  }),
                })
              );
            }
          } finally {
            polling = false;
          }
        })();
      }, 15);
      pollTimers.push(timer);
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
      incarnationId: string;
      sandboxId: string;
      deleteRequestId: string;
      originPhysicalEpoch: string;
    }) => {
      state.deleteCalls += 1;
      const proof = {
        kind: 'exact_stop',
        incarnationId: req.incarnationId,
        sandboxId: req.sandboxId,
        originPhysicalEpoch: req.originPhysicalEpoch,
        observingPhysicalEpoch: physicalEpoch,
        writerObservation: {},
      };
      const coreStop = new Database(coreDbPath(fixture.dataRoot));
      try {
        const currentRow = coreStop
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
        coreStop
          .prepare(
            `UPDATE host_desired_revisions
             SET revision = MAX(revision, ?),
                 last_sent_revision = MAX(COALESCE(last_sent_revision, 0), ?),
                 last_sync_seq = COALESCE(last_sync_seq, 1) + 1,
                 updated_at = ?
             WHERE target_id = ?`
          )
          .run(rev, rev, stopNow, targetId);
        coreStop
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
            JSON.stringify({
              ...parsedMeta,
              absentSentRevision: rev,
              retainedExactStopProof: proof,
            }),
            JSON.stringify({ id: req.incarnationId, kind: 'sandbox', phase: 'absent', proof }),
            stopNow,
            targetId,
            req.incarnationId
          );
      } finally {
        coreStop.close();
      }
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
      spec: { operation: string; mode?: string; relativePath?: string };
      importPayload?: { readonly body?: Buffer };
    }) => {
      if (req.spec.operation === 'import') {
        if (req.importPayload?.body) {
          const parsedPkg = JSON.parse(req.importPayload.body.toString('utf8')) as {
            readonly scope?: { readonly launchId?: string; readonly requestId?: string };
          };
          if (parsedPkg.scope?.launchId) {
            importedPackages.set(parsedPkg.scope.launchId, parsedPkg);
          }
        }
        return { byteLength: 10, reference: 'sandbox://ok' };
      }
      if (req.spec.operation === 'export') {
        state.exportCalls += 1;
        if (req.spec.relativePath?.endsWith('events.jsonl') && lastLineage) {
          const ev0 = WorkerCanonicalEventRecordEmissionSchema.parse({
            schemaVersion: 1,
            kind: 'event',
            lineage: lastLineage,
            sequence: 0,
            event: {
              type: 'turn.completed',
              data: {
                status: 'completed',
                stopReason: 'completed',
                evidenceManifestDigests: {},
              },
            },
          });
          const stageDir = mkdtempSync(join(tmpdir(), 'openkit-cr-exp-'));
          const stagingPath = join(stageDir, 'events.jsonl');
          writeFileSync(stagingPath, `${JSON.stringify(ev0)}\n`, 'utf8');
          cleanups.push(async () => {
            rmSync(stageDir, { recursive: true, force: true });
          });
          return { state: 'exported', stagingPath };
        }
        return { state: 'absent' };
      }
      if (req.spec.operation === 'collect') {
        if (req.spec.mode === 'baseline') return { outcome: 'baseline', head: EMPTY_HEAD };
        state.collectCaptureCalls += 1;
        return await state.collectCapture();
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

  const runnerBudgets: WorkerTurnBudgets = budgets ?? {
    startupMs: 5_000,
    executionMs: 5_000,
    interruptGraceMs: 1_000,
    stopWaitMs: 3_000,
  };

  let activeRunner = createWorkerTurnRunner({
    dataRoot: fixture.dataRoot,
    hosts,
    gateway,
    runtimeConfig,
    runtimeEffects: {
      inspectImage: async () => ({
        imageDigest: IMAGE_DIGEST,
        environmentDefaults: { imageDigest: IMAGE_DIGEST, defaultsDigest, values: {} },
        layout: LAYOUT,
      }),
      inspectStorage: storageOf(fixture.dataRoot),
    },
    broker: activeBroker,
    budgets: runnerBudgets,
    shutdown: activeShutdown.signal,
  });
  activeRunner.start();

  const stopRunner = async () => {
    activeShutdown.abort();
    for (const t of pollTimers.splice(0)) clearInterval(t);
    await activeRunner.stop();
  };

  cleanups.push(stopRunner);

  const admitAndBegin = async (input: string, existingThreadId?: string) => {
    const coreHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    const userHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
      kind: 'user',
      userId,
      isDeploymentAdministrator: true,
    });
    const threadId = existingThreadId ?? allocateEntityId('th');
    if (!existingThreadId) {
      const createdAt = new Date().toISOString();
      await createThread(coreHistory, {
        id: threadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'CR Place Release Thread',
        preview: 'CR Place Release Thread',
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt,
        updatedAt: createdAt,
        status: 'active',
      } as never);
    }
    const requestId = randomUUID();
    const admitted = await admitStartedTurn(userHistory, 'task.start', {
      requestId,
      threadId,
      actor: { kind: 'user', id: userId },
      authentication: null,
      choices: { agentId: 'agent_codex_host' },
      facts: {
        agentId: 'agent_codex_host',
        text: input,
        agentProfileId: null,
        configVersion: 1,
        captureCoverage: { scope: 'server', value: 'off' },
      },
    });
    await activeRunner.turnExecution.begin(
      { workspaceId: fixture.workspaceId, threadId, turnId: admitted.turn.id },
      {
        requestId,
        modelId: 'smart',
        storageChoice: null,
        credential: null,
        serverAdminTokenId: null,
      }
    );
    return { threadId, turnId: admitted.turn.id, requestId };
  };

  const coldRestartRunner = async (): Promise<WorkerTurnRunner> => {
    await stopRunner();
    if (fixture.workspace.open) fixture.workspace.close();
    if (fixture.core.open) fixture.core.close();
    await shutdownAllCoreStorageClients();
    activeShutdown = new AbortController();
    activeBroker = createWorkerHarnessBroker({
      dataRoot: fixture.dataRoot,
      gateway,
      runtimeConfig,
      readWorkerAdmission: async () => null,
      onRawOutputStop: async () => {},
    });
    activeHono = new Hono();
    activeBroker.mountRoutes(activeHono as never);
    activeRunner = createWorkerTurnRunner({
      dataRoot: fixture.dataRoot,
      hosts,
      gateway,
      runtimeConfig,
      runtimeEffects: {
        inspectImage: async () => ({
          imageDigest: IMAGE_DIGEST,
          environmentDefaults: { imageDigest: IMAGE_DIGEST, defaultsDigest, values: {} },
          layout: LAYOUT,
        }),
        inspectStorage: storageOf(fixture.dataRoot),
      },
      broker: activeBroker,
      budgets: runnerBudgets,
      shutdown: activeShutdown.signal,
    });
    await activeRunner.recover();
    activeRunner.start();
    return activeRunner;
  };

  const readCoreAuditActions = (): readonly string[] => {
    const db = new Database(coreDbPath(fixture.dataRoot), { readonly: true });
    try {
      return (
        db.prepare(`SELECT action FROM audit_events ORDER BY rowid ASC`).all() as Array<{
          readonly action: string;
        }>
      ).map((r) => r.action);
    } finally {
      db.close();
    }
  };

  const readCoverageCount = (sandboxRuntimeId: string): number => {
    const db = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'), { readonly: true });
    try {
      const row = db
        .prepare(`SELECT COUNT(*) AS count FROM worker_retirement_coverage WHERE physical_key = ?`)
        .get(sandboxRuntimeId) as { readonly count: number };
      return row.count;
    } finally {
      db.close();
    }
  };

  return {
    fixture,
    userId,
    targetId,
    deploymentId,
    physicalEpoch,
    receiptStoreId,
    defaultsDigest,
    runtimeConfig,
    gateway,
    hosts,
    get broker() {
      return activeBroker;
    },
    get hono() {
      return activeHono;
    },
    get runner() {
      return activeRunner;
    },
    get shutdown() {
      return activeShutdown;
    },
    state,
    admitAndBegin,
    stopRunner,
    coldRestartRunner,
    readCoreAuditActions,
    readCoverageCount,
  };
}

function stageCandidate(content: string): {
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
} {
  const bytes = Buffer.from(content, 'utf8');
  const dir = mkdtempSync(join(tmpdir(), 'openkit-cr-cand-'));
  const path = join(dir, 'candidate.bin');
  writeFileSync(path, bytes);
  cleanups.push(async () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    path,
    bytes,
    sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
}

/** The Host has every storage as Core knows it, and nothing uses it. */
const storageOf =
  (dataRoot: string): WorkerStorageInspector =>
  async ({ binding }) => {
    const stored = await readWorkerStorageBindingOffMain(dataRoot, binding.storageRef);
    return {
      ...{ storageRef: binding.storageRef, state: 'available', attachment: null },
      ...{ layoutDigest: binding.layoutDigest, scopeDigest: binding.scopeDigest },
      targets: stored!.targets.filter(({ initialized }) => initialized),
      capacity: { availableBytes: 1_000, totalBytes: 1_000 },
    };
  };

describe('CR-PLACE-RELEASE-1222 contract suite (design-place-release-1222.md §4 + review2-n2-f60d34e1c)', () => {
  it('Case 1: Files publication decides release (changed bytes and empty/no_new_head, forged receipt refused, failed complete-stop recovers across two cold restarts with 0 rescans)', async () => {
    // Part A: Changed bytes ('candidate') with injected complete-stop failure -> 2 cold restarts.
    const h = createCrHarness();
    const staged = stageCandidate(
      'OPENKIT_ARCHIVE_V1\nfile:note.txt\ncontent:cr-place-release-bytes\n'
    );
    h.state.collectCapture = () => ({
      outcome: 'candidate',
      head: CHANGED_HEAD,
      previousHead: EMPTY_HEAD,
      acceptedBase: EMPTY_HEAD,
      unstable: false,
      byteLength: staged.bytes.byteLength,
      sha256: staged.sha256,
      stagingPath: staged.path,
    });

    const storageClient1 = getCoreStorageClient(h.fixture.dataRoot);
    const origWrite1 = storageClient1.write.bind(storageClient1) as (
      ...call: unknown[]
    ) => Promise<unknown>;
    let failedCompleteStopOnce = false;
    const writeSpy = vi.spyOn(storageClient1, 'write').mockImplementation((...call: unknown[]) => {
      const op = (call[1] as { readonly op?: string } | undefined)?.op;
      const input = call[2] as { readonly kind?: string } | undefined;
      if (
        op === 'execution.sandbox.lifecycle' &&
        input?.kind === 'complete-stop' &&
        !failedCompleteStopOnce
      ) {
        failedCompleteStopOnce = true;
        return Promise.reject(new Error('injected_complete_stop_failure'));
      }
      return origWrite1(...call);
    });
    cleanups.push(async () => {
      writeSpy.mockRestore();
    });

    const { turnId } = await h.admitAndBegin('Task with changed bytes');
    const coreHistory = workspaceHistory(h.fixture.dataRoot, h.fixture.workspaceId, CORE_CALLER);
    await waitFor(
      async () => (await getTurnMetadata(coreHistory, turnId)).completedAt !== null,
      'case 1 turn 1 terminal'
    );
    expect((await getTurn(coreHistory, turnId)).status).toBe('completed');
    writeSpy.mockRestore();

    const openBeforeRestart = await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot);
    expect(openBeforeRestart).toHaveLength(1);
    const sbx = openBeforeRestart[0]!;
    expect(sbx.lifecycleState).toBe('closing');
    expect(h.state.collectCaptureCalls).toBe(1);
    expect(h.state.deleteCalls).toBe(1);

    // Forged collectionId (nonexistent) MUST be refused by Core handoff verification.
    await expect(
      recordSandboxReleaseHandoffOffMain(h.fixture.dataRoot, {
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: h.fixture.workspaceId,
        threadId: sbx.threadId!,
        turnId: sbx.turnId!,
        attemptId: sbx.attemptId!,
        launchId: sbx.launchId!,
        packageSnapshotId: sbx.packageSnapshotId!,
        storageRef: sbx.storageRef!,
        scopeDigest: sbx.scopeDigest!,
        attachmentGeneration: sbx.attachmentGeneration!,
        workSlot: sbx.workSlotRef!,
        collectionId: 'col_forged_nonexistent',
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // Cold restart #1: recovers and releases purely from committed Files receipt + Core handoff (0 rescans, 0 duplicate deletes!).
    await h.coldRestartRunner();
    await waitFor(
      async () => (await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).length === 0,
      'case 1 cold restart 1 releases held sandbox'
    );
    await waitFor(
      async () => (await listUnsettledStoppedSandboxesOffMain(h.fixture.dataRoot)).length === 0,
      'case 1 post-stopped tail settled'
    );
    expect(h.state.collectCaptureCalls).toBe(1);
    expect(h.state.deleteCalls).toBe(1);
    expect(h.readCoverageCount(sbx.sandboxRuntimeId)).toBeGreaterThanOrEqual(2);
    const bindings1 = await listWorkerStorageBindingsOffMain(
      h.fixture.dataRoot,
      h.fixture.workspaceId
    );
    expect(bindings1[0]?.state).toBe('idle');
    const auditsAfterRestart1 = h.readCoreAuditActions();
    expect(
      auditsAfterRestart1.filter((a) => a === 'execution.sandbox.release_handoff_verified')
    ).toHaveLength(1);
    expect(auditsAfterRestart1.filter((a) => a === 'execution.attempt.closed')).toHaveLength(1);

    // Verify exact changed bytes were preserved in Workspace Files storage.
    const wsDb = new Database(workspaceDbPath(h.fixture.dataRoot, h.fixture.workspaceId), {
      readonly: true,
    });
    try {
      const colId = deriveExecutionCaptureCollectionId({
        workspaceId: h.fixture.workspaceId,
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        attemptId: sbx.attemptId!,
        launchId: sbx.launchId!,
        packageSnapshotId: sbx.packageSnapshotId!,
        storageRef: sbx.storageRef!,
        attachmentGeneration: sbx.attachmentGeneration!,
        workSlot: sbx.workSlotRef!,
      });
      const rec = readWorkspaceCollection(
        {
          get: <T>(sql: string, ...params: unknown[]) =>
            wsDb.prepare(sql).get(...params) as T | undefined,
          all: <T>(sql: string, ...params: unknown[]) => wsDb.prepare(sql).all(...params) as T[],
        },
        {
          workspaceId: h.fixture.workspaceId,
          storageRef: sbx.storageRef!,
          scopeDigest: sbx.scopeDigest!,
          workSlot: sbx.workSlotRef!,
          attachmentGeneration: sbx.attachmentGeneration!,
          sandboxId: sbx.sandboxRuntimeId,
          collectionId: colId,
          launchId: sbx.launchId!,
          threadId: sbx.threadId!,
          turnId: sbx.turnId!,
          packageSnapshotId: sbx.packageSnapshotId!,
        }
      );
      expect(rec?.candidate?.equals(staged.bytes)).toBe(true);
    } finally {
      wsDb.close();
    }

    // Cold restart #2: strictly idempotent (no rescan, no extra delete, no duplicate Audit).
    await h.coldRestartRunner();
    await new Promise((r) => setTimeout(r, 250));
    expect(h.state.collectCaptureCalls).toBe(1);
    expect(h.state.deleteCalls).toBe(1);
    expect(await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).toHaveLength(0);
    const auditsAfterRestart2 = h.readCoreAuditActions();
    expect(
      auditsAfterRestart2.filter((a) => a === 'execution.sandbox.release_handoff_verified')
    ).toHaveLength(1);
    expect(auditsAfterRestart2.filter((a) => a === 'execution.attempt.closed')).toHaveLength(1);

    // Part B: Verify both 'empty' (reverted back to acceptedBase on reused slot) AND 'no_new_head' receipts!
    const h2 = createCrHarness();
    const staged2 = stageCandidate('OPENKIT_ARCHIVE_V1\nfile:temp.txt\ncontent:will-revert\n');
    h2.state.collectCapture = () => ({
      outcome: 'candidate',
      head: CHANGED_HEAD,
      previousHead: EMPTY_HEAD,
      acceptedBase: EMPTY_HEAD,
      unstable: false,
      byteLength: staged2.bytes.byteLength,
      sha256: staged2.sha256,
      stagingPath: staged2.path,
    });
    const t2a = await h2.admitAndBegin('Create file then revert');
    const coreHistory2 = workspaceHistory(h2.fixture.dataRoot, h2.fixture.workspaceId, CORE_CALLER);
    await waitFor(
      async () => (await getTurnMetadata(coreHistory2, t2a.turnId)).completedAt !== null,
      'case 1 part B turn 1 terminal'
    );
    await waitFor(
      async () => (await listOpenExecutionSandboxesOffMain(h2.fixture.dataRoot)).length === 0,
      'case 1 part B turn 1 released'
    );
    // Turn 2 on SAME thread/slot reverts CHANGED_HEAD -> EMPTY_HEAD -> 'empty' receipt!
    h2.state.collectCapture = () => ({
      outcome: 'empty',
      head: EMPTY_HEAD,
      previousHead: CHANGED_HEAD,
      acceptedBase: EMPTY_HEAD,
      unstable: false,
    });
    const t2b = await h2.admitAndBegin('Revert to empty', t2a.threadId);
    await waitFor(
      async () => (await getTurnMetadata(coreHistory2, t2b.turnId)).completedAt !== null,
      'case 1 part B empty task terminal'
    );
    await waitFor(
      async () => (await listOpenExecutionSandboxesOffMain(h2.fixture.dataRoot)).length === 0,
      'case 1 part B released after empty receipt'
    );
    expect((await getTurn(coreHistory2, t2b.turnId)).status).toBe('completed');
    // Turn 3 with 'no_new_head' receipt also releases cleanly.
    h2.state.collectCapture = () => ({ outcome: 'no_new_head', unstable: false });
    const t2c = await h2.admitAndBegin('No changes', t2a.threadId);
    await waitFor(
      async () => (await getTurnMetadata(coreHistory2, t2c.turnId)).completedAt !== null,
      'case 1 part B no_new_head task terminal'
    );
    await waitFor(
      async () => (await listOpenExecutionSandboxesOffMain(h2.fixture.dataRoot)).length === 0,
      'case 1 part B released after no_new_head receipt'
    );
    expect((await getTurn(coreHistory2, t2c.turnId)).status).toBe('completed');
    expect(
      h2.readCoreAuditActions().filter((a) => a === 'execution.sandbox.release_handoff_verified')
    ).toHaveLength(3);
  });

  it('Case 2: Restart never revives old execution (real core.kill() + startCore AND failed absent withdrawal repaired atomically on first apply-sync)', async () => {
    // Part A: Full out-of-process crash with real openWorkers + core.kill() + startCore.
    const seed = await seedWorkers({ workerSlotCount: 1 });
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    cleanups.push(async () => {
      await host.disconnect().catch(() => {});
      await core.stop().catch(() => {});
    });

    host.worker = async (turn) => {
      await turn.start();
      await new Promise(() => {});
    };
    const threadRes = await core.call(
      'thread.create',
      { workspaceId, name: 'CR Case 2', visibility: 'workspace' },
      owner.session,
      randomUUID()
    );
    expect(threadRes.status, JSON.stringify(threadRes.body)).toBe(200);
    const threadId = (threadRes.body as { id: string }).id;
    const started = await core.call(
      'task.start',
      { workspaceId, threadId, input: 'Run and crash', agentId: WORKER_AGENT },
      owner.session,
      randomUUID()
    );
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const turnId = (started.body as { turn: { id: string } }).turn.id;
    await workerTurn(host, { threadId, turnId });
    await host.disconnect();
    const dataRoot = core.dataRoot;
    await core.kill();

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    cleanups.push(async () => {
      await restarted.stop().catch(() => {});
    });

    const coreDb = new Database(coreDbPath(dataRoot), { readonly: true });
    const nhDb = new Database(serverStoragePath(dataRoot, 'nanohost'), { readonly: true });
    let crashedSandboxId = '';
    try {
      const desiredRows = coreDb
        .prepare(`SELECT object_id, kind, want FROM host_desired_objects WHERE kind = 'sandbox'`)
        .all() as Array<{ object_id: string; kind: string; want: string }>;
      const sandboxRows = nhDb
        .prepare(
          `SELECT sandbox_runtime_id, lifecycle_state, stop_request_id FROM sandbox_runtime_records`
        )
        .all() as Array<{
        sandbox_runtime_id: string;
        lifecycle_state: string;
        stop_request_id: string | null;
      }>;
      expect(desiredRows.length).toBeGreaterThanOrEqual(1);
      expect(desiredRows.every((r) => r.want === 'absent')).toBe(true);
      expect(sandboxRows.length).toBeGreaterThanOrEqual(1);
      expect(
        sandboxRows.every((r) => r.lifecycle_state === 'closing' && r.stop_request_id !== null)
      ).toBe(true);
      crashedSandboxId = sandboxRows[0]!.sandbox_runtime_id;
    } finally {
      coreDb.close();
      nhDb.close();
    }
    await restarted.stop();

    // Part B: Simulate a crash/fault AFTER begin-stop (sandbox='closing') while host_desired_objects
    // still had want='run' -> the VERY FIRST apply-sync (/objects/exchange) MUST advance want->'absent'
    // atomically before emitting outbound desired objects AND refuse late admit-sandbox-allocation.
    const h = createCrHarness();
    h.state.skipFinalStatus = true;
    h.state.silentOnStopCommands = true;
    // Let turn start, then stop runner mid-flight so Sandbox is open and host_desired_objects has want='run'.
    const t = await h.admitAndBegin('Crash before absent write');
    await waitFor(() => h.state.turnStartCount === 1, 'turn start delivered');
    await h.stopRunner();
    const openSandboxes = await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot);
    expect(openSandboxes).toHaveLength(1);
    const sbx = openSandboxes[0]!;
    // Mark closing in nanohost.sqlite ONLY (simulating cross-DB fault before Core withdrawal ran!).
    await mutateExecutionSandboxLifecycleOffMain(h.fixture.dataRoot, {
      kind: 'begin-stop',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      stopRequestId: 'a'.repeat(64),
      stopDeadlineAt: new Date(Date.now() + 5_000).toISOString(),
    });
    // Confirm Core row is STILL want='run' before apply-sync.
    const coreBeforeSync = new Database(coreDbPath(h.fixture.dataRoot), { readonly: true });
    try {
      const before = coreBeforeSync
        .prepare(`SELECT want FROM host_desired_objects WHERE target_id = ? AND object_id = ?`)
        .get(h.targetId, sbx.sandboxRuntimeId) as { readonly want: string };
      expect(before.want).toBe('run');
    } finally {
      coreBeforeSync.close();
    }

    // First /objects/exchange (apply-sync) MUST derive want='absent' atomically and NEVER emit want='run'!
    const syncRes = await mutateNanoHostDesiredObjectsOffMain(h.fixture.dataRoot, {
      mutation: {
        kind: 'apply-sync',
        targetId: h.targetId,
        inventory: {
          schemaVersion: 1,
          session: {
            physicalEpoch: h.physicalEpoch,
            connectionGeneration: 1,
            receiptStoreId: h.receiptStoreId,
          },
          appliedRevision: 1,
          seq: 2,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [
            {
              id: sbx.sandboxRuntimeId,
              kind: 'sandbox',
              phase: 'running',
              attempt: 1,
              facts: {},
            },
          ],
        },
        observer: {
          identityId: h.targetId,
          deploymentId: h.deploymentId,
          receiptStoreId: h.receiptStoreId,
        },
      },
      pinnedReady: {
        deploymentId: h.deploymentId,
        identityId: h.targetId,
        targetId: h.targetId,
        physicalEpoch: h.physicalEpoch,
        connectionGeneration: 1,
        receiptStoreId: h.receiptStoreId,
        connectionId: 'gen:1',
      },
    });
    expect(syncRes.kind).toBe('apply-sync');
    if (syncRes.kind === 'apply-sync') {
      const emitted = syncRes.objects.find((o) => o.id === sbx.sandboxRuntimeId);
      expect(emitted?.want).toBe('absent');
    }

    // Late sandbox-ready / join-participant on closing Sandbox MUST be refused, and complete-stop without exact_stop MUST be refused.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(h.fixture.dataRoot, {
        kind: 'sandbox-ready',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        physicalEpoch: h.physicalEpoch,
        receiptStoreId: h.receiptStoreId,
        outcomeDigest: `sha256:${'c'.repeat(64)}`,
      })
    ).rejects.toThrow();
    await expect(
      mutateExecutionSandboxLifecycleOffMain(h.fixture.dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        physicalEpoch: h.physicalEpoch,
        receiptStoreId: h.receiptStoreId,
        stopProof: { kind: 'exact-stop', stopRequestId: 'a'.repeat(64) },
      })
    ).rejects.toThrow();
    expect(crashedSandboxId.startsWith('sbxi_')).toBe(true);
    expect(t.turnId.startsWith('tu_')).toBe(true);
  });

  it('Case 3: Lost turn.start reply still interrupts on time (startupMs >> executionMs, tokens revoked, delivered strictly once, late result rejected)', async () => {
    const h = createCrHarness({
      startupMs: 5_000,
      executionMs: 300,
      interruptGraceMs: 150,
      stopWaitMs: 250,
    });
    h.state.dropTurnStartReply = true;
    h.state.silentOnStopCommands = true;

    const startedAt = Date.now();
    const { turnId, requestId } = await h.admitAndBegin('Lost turn.start reply');
    const coreHistory = workspaceHistory(h.fixture.dataRoot, h.fixture.workspaceId, CORE_CALLER);
    await waitFor(
      async () => (await getTurnMetadata(coreHistory, turnId)).completedAt !== null,
      'case 3 lost turn.start reply terminal',
      3_000
    );
    const elapsedMs = Date.now() - startedAt;
    const ended = await getTurn(coreHistory, turnId);
    expect(ended.status).toBe('interrupted');
    expect(ended.error).toMatchObject({ code: 'worker_deadline_exceeded' });
    // Proves executionMs (300ms) bounded turn.start reply wait — NOT startupMs (5000ms)!
    expect(elapsedMs).toBeLessThan(5_000);
    expect(h.state.turnStartCount).toBe(1);
    expect(h.state.deleteCalls).toBe(1);

    // Late control token submission after timeout MUST NOT be accepted as a live completion (replay-only refuses new records with 409).
    const controlToken = h.state.capturedTokens.control!;
    expect(controlToken.length).toBeGreaterThan(10);
    const env = h.state.capturedTurnStartEnvelope!;
    const lateFinal = await h.hono.request(
      new Request('http://local/worker-control/final-status', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${controlToken}`,
        },
        body: JSON.stringify({
          schemaVersion: 2,
          operation: 'final_status',
          sequence: 0,
          lineage: {
            workspaceId: h.fixture.workspaceId,
            threadId: ended.threadId,
            turnId,
            launchId: env.launchId,
            packageSnapshotId: env.packageSnapshotId,
            requestId,
          },
          body: {
            status: 'completed',
            stopReason: 'completed',
            evidenceManifestDigests: {},
          },
        }),
      })
    );
    expect([401, 403, 409]).toContain(lateFinal.status);
    expect((await getTurn(coreHistory, turnId)).status).toBe('interrupted');

    // Late /worker-control/harness/result for dropped turn.start MUST be rejected (401/409, never 204).
    const lateResult = await h.hono.request(
      new Request('http://local/worker-control/harness/result', {
        method: 'POST',
        headers: besideResult(env.headers),
        body: JSON.stringify({
          schemaVersion: 2,
          harnessInstanceId: env.harnessInstanceId,
          operationId: env.operationId,
          sequence: env.sequence,
          disposition: 'succeeded',
          body: { nativeHandleDigest: null, nativeHandleState: 'pending', state: 'started' },
        }),
      })
    );
    expect([401, 409]).toContain(lateResult.status);
  });

  it('Case 4: No-final-but-readable collects before unmount (0 file.export), uncontrollable stops timely, and collection failure recovers automatically without Task 2', async () => {
    // Part A: No final_status, yet Harness cleanly proves childState='absent' & privateState='absent' ->
    // collects read-only workspace changes BEFORE unmount (0 file.export!), publishes exact bytes, releases cleanly!
    const hA = createCrHarness({
      startupMs: 3_000,
      executionMs: 250,
      interruptGraceMs: 150,
      stopWaitMs: 1_500,
    });
    hA.state.skipFinalStatus = true;
    hA.state.silentOnStopCommands = false;
    const stagedA = stageCandidate(
      'OPENKIT_ARCHIVE_V1\nfile:nofinal.txt\ncontent:saved-without-final\n'
    );
    hA.state.collectCapture = () => ({
      outcome: 'candidate',
      head: CHANGED_HEAD,
      previousHead: EMPTY_HEAD,
      acceptedBase: EMPTY_HEAD,
      unstable: false,
      byteLength: stagedA.bytes.byteLength,
      sha256: stagedA.sha256,
      stagingPath: stagedA.path,
    });
    const tA = await hA.admitAndBegin('No final but cleanly readable');
    const histA = workspaceHistory(hA.fixture.dataRoot, hA.fixture.workspaceId, CORE_CALLER);
    await waitFor(
      async () => (await getTurnMetadata(histA, tA.turnId)).completedAt !== null,
      'case 4A terminal'
    );
    expect((await getTurn(histA, tA.turnId)).status).toBe('interrupted');
    // Must NEVER call file.export without accepted final_status (design §2.3)!
    expect(hA.state.exportCalls).toBe(0);
    // Must HAVE collected and released cleanly!
    expect(hA.state.collectCaptureCalls).toBe(1);
    expect(hA.state.deleteCalls).toBe(1);
    expect(await listOpenExecutionSandboxesOffMain(hA.fixture.dataRoot)).toHaveLength(0);
    const bindingsA = await listWorkerStorageBindingsOffMain(
      hA.fixture.dataRoot,
      hA.fixture.workspaceId
    );
    expect(bindingsA[0]?.state).toBe('idle');
    expect(hA.readCoreAuditActions()).toContain('execution.sandbox.release_handoff_verified');

    // Part B: Collection failure after clean end -> Task 2 cannot delete or steal -> automatic background recovery WITHOUT Task 2 or manual helper!
    const hB = createCrHarness({
      startupMs: 3_000,
      executionMs: 3_000,
      interruptGraceMs: 500,
      stopWaitMs: 1_500,
    });
    hB.state.collectCapture = () => ({ outcome: 'failed' });
    const tB = await hB.admitAndBegin('Collection fails then auto-recovers');
    const histB = workspaceHistory(hB.fixture.dataRoot, hB.fixture.workspaceId, CORE_CALLER);
    await waitFor(
      async () => (await getTurnMetadata(histB, tB.turnId)).completedAt !== null,
      'case 4B turn 1 terminal'
    );
    expect((await getTurn(histB, tB.turnId)).status).toBe('failed');
    expect(hB.state.deleteCalls).toBe(0);
    expect(await listOpenExecutionSandboxesOffMain(hB.fixture.dataRoot)).toHaveLength(1);

    // Clear collection fault -> background reconciler automatically collects, publishes, handoffs, stops & releases WITHOUT any Task 2 or manual helper!
    const stagedB = stageCandidate('OPENKIT_ARCHIVE_V1\nfile:auto.txt\ncontent:auto-recovered\n');
    hB.state.collectCapture = () => ({
      outcome: 'candidate',
      head: CHANGED_HEAD,
      previousHead: EMPTY_HEAD,
      acceptedBase: EMPTY_HEAD,
      unstable: false,
      byteLength: stagedB.bytes.byteLength,
      sha256: stagedB.sha256,
      stagingPath: stagedB.path,
    });
    await waitFor(
      async () => (await listOpenExecutionSandboxesOffMain(hB.fixture.dataRoot)).length === 0,
      'case 4B background reconciler releases sandbox automatically'
    );
    await waitFor(
      async () => (await listUnsettledStoppedSandboxesOffMain(hB.fixture.dataRoot)).length === 0,
      'case 4B post-stopped tail settled'
    );
    expect(hB.state.deleteCalls).toBe(1);
    const bindingsB = await listWorkerStorageBindingsOffMain(
      hB.fixture.dataRoot,
      hB.fixture.workspaceId
    );
    expect(bindingsB[0]?.state).toBe('idle');
    expect(hB.readCoreAuditActions()).toContain('execution.sandbox.release_handoff_verified');
  });

  it('Case 5 + B1: Native refuses replaced writer gen, omitted historical package, unreadable Workspace, insufficient Epoch watermark; dropped ACK replay leaves successor untouched; B1 refuses active run and never swallows tail errors', async () => {
    // Sub-case 5A: Active run refused by collectAndReleaseHeldSandbox (409 sandbox_in_use) & tail close failure throws + recovers (B1).
    const h1 = createCrHarness();
    const releaseFinal = Promise.withResolvers<void>();
    h1.state.holdBeforeFinalStatus = releaseFinal.promise;
    const t1 = await h1.admitAndBegin('Active run B1 check');
    await waitFor(() => h1.state.turnStartCount === 1, 'case 5A turn active');
    const activeOpen = await listOpenExecutionSandboxesOffMain(h1.fixture.dataRoot);
    expect(activeOpen).toHaveLength(1);
    const activeId = activeOpen[0]!.sandboxRuntimeId;
    await expect(h1.runner.collectAndReleaseHeldSandbox(activeId)).rejects.toMatchObject({
      code: 'sandbox_in_use',
      status: 409,
    });
    // Now fail collection so Turn 1 ends with held open Sandbox, then test tail close failure in collectAndReleaseHeldSandbox!
    h1.state.collectCapture = () => ({ outcome: 'failed' });
    releaseFinal.resolve();
    const hist1 = workspaceHistory(h1.fixture.dataRoot, h1.fixture.workspaceId, CORE_CALLER);
    await waitFor(
      async () => (await getTurnMetadata(hist1, t1.turnId)).completedAt !== null,
      'case 5A turn 1 failed collection'
    );
    // Stop background retries by closing runner1, cold restart into a paused state or spy on execution.attempt.update(close)
    const client1 = getCoreStorageClient(h1.fixture.dataRoot);
    const origWrite = client1.write.bind(client1) as (...call: unknown[]) => Promise<unknown>;
    let failCloseOnce = true;
    const closeSpy = vi.spyOn(client1, 'write').mockImplementation((...call: unknown[]) => {
      const op = (call[1] as { readonly op?: string } | undefined)?.op;
      const input = call[2] as { readonly kind?: string } | undefined;
      if (op === 'execution.turn.attempt-update' && input?.kind === 'close' && failCloseOnce) {
        failCloseOnce = false;
        return Promise.reject(new Error('injected_attempt_close_failure'));
      }
      return origWrite(...call);
    });
    cleanups.push(async () => {
      closeSpy.mockRestore();
    });
    h1.state.collectCapture = () => ({ outcome: 'no_new_head', unstable: false });
    // B1: collectAndReleaseHeldSandbox MUST THROW when attempt close fails (never swallow and return success!).
    await expect(h1.runner.collectAndReleaseHeldSandbox(activeId)).rejects.toThrow(
      'injected_attempt_close_failure'
    );
    closeSpy.mockRestore();
    // Unsettled post-Stopped tail item MUST be visible and then settled cleanly by background reconciler!
    await waitFor(
      async () => (await listUnsettledStoppedSandboxesOffMain(h1.fixture.dataRoot)).length === 0,
      'case 5A unsettled tail recovered'
    );
    expect(h1.readCoreAuditActions()).toContain('execution.attempt.closed');

    // Sub-case 5B: Native complete-stop refuses (a) omitted historical package, (b) replaced writer attachmentGeneration,
    // (c) insufficient epoch-replacement watermark, (d) unreadable Workspace DB; then valid release + dropped ACK replay leaves successor untouched!
    const h2 = createCrHarness();
    const client2 = getCoreStorageClient(h2.fixture.dataRoot);
    const origWrite2 = client2.write.bind(client2) as (...call: unknown[]) => Promise<unknown>;
    let blockCompleteStop = true;
    const blockSpy = vi.spyOn(client2, 'write').mockImplementation((...call: unknown[]) => {
      const op = (call[1] as { readonly op?: string } | undefined)?.op;
      const input = call[2] as { readonly kind?: string } | undefined;
      if (
        op === 'execution.sandbox.lifecycle' &&
        input?.kind === 'complete-stop' &&
        blockCompleteStop
      ) {
        return Promise.reject(new Error('hold_for_native_guard_probes'));
      }
      return origWrite2(...call);
    });
    cleanups.push(async () => {
      blockSpy.mockRestore();
    });
    const t2 = await h2.admitAndBegin('Native guard probe');
    const hist2 = workspaceHistory(h2.fixture.dataRoot, h2.fixture.workspaceId, CORE_CALLER);
    await waitFor(
      async () => (await getTurnMetadata(hist2, t2.turnId)).completedAt !== null,
      'case 5B turn terminal'
    );
    await h2.stopRunner();
    blockCompleteStop = false;
    blockSpy.mockRestore();
    const open2 = await listOpenExecutionSandboxesOffMain(h2.fixture.dataRoot);
    expect(open2).toHaveLength(1);
    const sbx2 = open2[0]!;
    const stopReqId2 = sbx2.stopRequestId!;

    // (a) Omitted historical package: add a second launching worker_backend_sessions row on the SAME sandbox_binding_ref with NO handoff!
    const extraAttemptId = allocateEntityId('attempt');
    const extraLaunchId = allocateEntityId('launch');
    const extraPkgId = `aep_${randomUUID()}`;
    const nh2 = new Database(serverStoragePath(h2.fixture.dataRoot, 'nanohost'));
    try {
      nh2
        .prepare(
          `INSERT INTO worker_backend_sessions (
           attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
           backend_kind, deployment_id, backend_version, backend_session_id,
           runtime_target_id, origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
           staging_directory_ref, transient_provider_instance_id,
           workspace_handoff_state, original_placement_json, state, physical_cleaned_at,
           created_at, updated_at, schema_version
         )
         SELECT ?, workspace_id, thread_id, turn_id, ?, ?,
                backend_kind, deployment_id, backend_version, backend_session_id,
                runtime_target_id, origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
                ?, transient_provider_instance_id,
                'complete', original_placement_json, 'launching', NULL,
                created_at, updated_at, schema_version
         FROM worker_backend_sessions
         WHERE attempt_id = ?`
        )
        .run(
          extraAttemptId,
          extraLaunchId,
          extraPkgId,
          `/tmp/openkit-staging/${extraLaunchId}`,
          sbx2.attemptId!
        );
      nh2.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2.close();
    }
    await expect(
      mutateExecutionSandboxLifecycleOffMain(h2.fixture.dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId: sbx2.sandboxRuntimeId,
        physicalEpoch: h2.physicalEpoch,
        receiptStoreId: h2.receiptStoreId,
        stopProof: { kind: 'exact-stop', stopRequestId: stopReqId2 },
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    // Remove extra package row after proving refusal.
    const nh2b = new Database(serverStoragePath(h2.fixture.dataRoot, 'nanohost'));
    try {
      nh2b.prepare(`DELETE FROM worker_backend_sessions WHERE attempt_id = ?`).run(extraAttemptId);
      nh2b.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2b.close();
    }

    // (b) Replaced writer attachmentGeneration on worker_storage_bindings -> complete-stop REFUSED!
    const nh2c = new Database(serverStoragePath(h2.fixture.dataRoot, 'nanohost'));
    try {
      nh2c
        .prepare(
          `UPDATE worker_storage_bindings SET attachment_generation = attachment_generation + 1 WHERE storage_ref = ?`
        )
        .run(sbx2.storageRef!);
      nh2c.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2c.close();
    }
    await expect(
      mutateExecutionSandboxLifecycleOffMain(h2.fixture.dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId: sbx2.sandboxRuntimeId,
        physicalEpoch: h2.physicalEpoch,
        receiptStoreId: h2.receiptStoreId,
        stopProof: { kind: 'exact-stop', stopRequestId: stopReqId2 },
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    // Restore original attachmentGeneration.
    const nh2d = new Database(serverStoragePath(h2.fixture.dataRoot, 'nanohost'));
    try {
      nh2d
        .prepare(
          `UPDATE worker_storage_bindings SET attachment_generation = ? WHERE storage_ref = ?`
        )
        .run(sbx2.attachmentGeneration!, sbx2.storageRef!);
      nh2d.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2d.close();
    }

    // (c) Unreadable Workspace DB -> recordSandboxReleaseHandoffOffMain REFUSED!
    await expect(
      recordSandboxReleaseHandoffOffMain(h2.fixture.dataRoot, {
        sandboxRuntimeId: sbx2.sandboxRuntimeId,
        sandboxBindingRef: sbx2.sandboxBindingRef,
        workspaceId: allocateEntityId('ws'),
        threadId: sbx2.threadId!,
        turnId: sbx2.turnId!,
        attemptId: sbx2.attemptId!,
        launchId: sbx2.launchId!,
        packageSnapshotId: sbx2.packageSnapshotId!,
        storageRef: sbx2.storageRef!,
        scopeDigest: sbx2.scopeDigest!,
        attachmentGeneration: sbx2.attachmentGeneration!,
        workSlot: sbx2.workSlotRef!,
        collectionId: allocateEntityId('col'),
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // (d) S10 refuses premature stop-expired before stop_deadline_at; once expired, S10 moves to Lost;
    // then S13 refuses insufficient Epoch replacement watermark and commits S13 + V2 on qualified watermark!
    await expect(
      mutateExecutionSandboxLifecycleOffMain(h2.fixture.dataRoot, {
        kind: 'mark-lost',
        sandboxRuntimeId: sbx2.sandboxRuntimeId,
        reason: 'stop-expired',
      })
    ).rejects.toThrow();
    const nh2Deadline = new Database(serverStoragePath(h2.fixture.dataRoot, 'nanohost'));
    try {
      nh2Deadline
        .prepare(
          `UPDATE sandbox_runtime_records SET stop_deadline_at = '2026-01-01T00:00:00.000Z' WHERE sandbox_runtime_id = ?`
        )
        .run(sbx2.sandboxRuntimeId);
      nh2Deadline.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2Deadline.close();
    }
    await mutateExecutionSandboxLifecycleOffMain(h2.fixture.dataRoot, {
      kind: 'mark-lost',
      sandboxRuntimeId: sbx2.sandboxRuntimeId,
      reason: 'stop-expired',
    });
    const successorEpoch = allocateEntityId('hepoch');
    const nh2e = new Database(serverStoragePath(h2.fixture.dataRoot, 'nanohost'));
    try {
      nh2e
        .prepare(
          `UPDATE nanohost_runtime_targets SET physical_epoch = ?, connection_generation = 2 WHERE target_id = ?`
        )
        .run(successorEpoch, h2.targetId);
      // Watermark closed_up_to_generation is 0 < highestCarriedGeneration 1 -> MUST refuse!
      nh2e.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2e.close();
    }
    await expect(
      mutateExecutionSandboxLifecycleOffMain(h2.fixture.dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId: sbx2.sandboxRuntimeId,
        physicalEpoch: successorEpoch,
        receiptStoreId: h2.receiptStoreId,
        stopProof: {
          kind: 'epoch-replacement',
          successorPhysicalEpoch: successorEpoch,
          highestCarriedGeneration: 1,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // Advance watermark to cover generation 1 (closed_up_to_generation = 1 < observing connection_generation = 2),
    // then commit valid S13 + V2 release!
    const nh2f = new Database(serverStoragePath(h2.fixture.dataRoot, 'nanohost'));
    try {
      nh2f
        .prepare(
          `UPDATE nanohost_physical_epochs
           SET closed_up_to_generation = 1
           WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?`
        )
        .run(h2.deploymentId, h2.targetId, h2.physicalEpoch);
      nh2f.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2f.close();
    }
    await mutateExecutionSandboxLifecycleOffMain(h2.fixture.dataRoot, {
      kind: 'complete-stop',
      sandboxRuntimeId: sbx2.sandboxRuntimeId,
      physicalEpoch: successorEpoch,
      receiptStoreId: h2.receiptStoreId,
      stopProof: {
        kind: 'epoch-replacement',
        successorPhysicalEpoch: successorEpoch,
        highestCarriedGeneration: 1,
      },
    });
    expect(h2.readCoverageCount(sbx2.sandboxRuntimeId)).toBeGreaterThanOrEqual(2);

    // Simulate Volume re-attached to a brand-new successor occupant at attachmentGeneration + 1,
    // then replay original complete-stop (lost ACK after commit) -> succeeds idempotently AND leaves successor 100% untouched!
    const successorBindingRef = `sbind_${randomUUID()}`;
    const successorGen = sbx2.attachmentGeneration! + 1;
    const successorLaunchId = allocateEntityId('launch');
    const nh2g = new Database(serverStoragePath(h2.fixture.dataRoot, 'nanohost'));
    try {
      nh2g
        .prepare(
          `UPDATE worker_storage_bindings
           SET state = 'attached',
               writer_hold = 1,
               attachment_generation = ?,
               current_sandbox_binding_ref = ?,
               current_work_slot_ref = ?,
               revision = revision + 1
           WHERE storage_ref = ?`
        )
        .run(successorGen, successorBindingRef, sbx2.workSlotRef!, sbx2.storageRef!);
      nh2g
        .prepare(
          `INSERT INTO worker_storage_contributors (
             contributor_ref, storage_ref, attachment_generation, workspace_id,
             responsible_user_id, thread_id, reservation_launch_id, goal_id, task_id,
             purpose, work_slot_ref, created_at
           )
           SELECT ?, storage_ref, ?, workspace_id,
                  responsible_user_id, thread_id, ?, goal_id, task_id,
                  purpose, ?, created_at
           FROM worker_storage_contributors
           WHERE storage_ref = ?
           ORDER BY rowid DESC
           LIMIT 1`
        )
        .run(
          `contrib_${randomUUID()}`,
          successorGen,
          successorLaunchId,
          sbx2.workSlotRef!,
          sbx2.storageRef!
        );
      nh2g.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2g.close();
    }
    await mutateExecutionSandboxLifecycleOffMain(h2.fixture.dataRoot, {
      kind: 'complete-stop',
      sandboxRuntimeId: sbx2.sandboxRuntimeId,
      physicalEpoch: successorEpoch,
      receiptStoreId: h2.receiptStoreId,
      stopProof: {
        kind: 'epoch-replacement',
        successorPhysicalEpoch: successorEpoch,
        highestCarriedGeneration: 1,
      },
    });
    const bindingsAfterReplay = await listWorkerStorageBindingsOffMain(
      h2.fixture.dataRoot,
      h2.fixture.workspaceId
    );
    expect(bindingsAfterReplay[0]?.state).toBe('attached');
    expect(bindingsAfterReplay[0]?.attachmentGeneration).toBe(sbx2.attachmentGeneration! + 1);
    expect(bindingsAfterReplay[0]?.currentSandboxBindingRef).toBe(successorBindingRef);
  });
});
