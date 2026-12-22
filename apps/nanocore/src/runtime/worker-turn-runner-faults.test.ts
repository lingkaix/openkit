// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  canonicalNativeEnvironment,
  HarnessCommandBodySchemas,
  HarnessCommandEnvelopeReaderSchema,
  isHarnessResultBodyValid,
} from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { OperationError } from '../operation-error.js';
import { ProviderRegistry } from '../providers/registry.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import {
  listOpenExecutionSandboxesOffMain,
  listOpenWorkerAttemptsOffMain,
} from '../storage/execution-turn-storage-ops.js';
import { serverStoragePath, workspaceDbPath } from '../storage/fs-layout.js';
import { applyServerOwnerJournal } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { listWorkerStorageBindingsOffMain } from '../storage/worker-storage-binding-storage-ops.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { admitStartedTurn } from './turn-commands.js';
import { getTurn, getTurnMetadata, workspaceHistory } from './work-history.js';
import { createThread } from './work-history-writes.js';
import { createWorkerHarnessBroker, type WorkerHarnessBroker } from './worker-harness-broker.js';
import type { WorkerStorageLayout } from './worker-storage-binding-records.js';
import { createWorkerTurnRunner, type WorkerTurnBudgets } from './worker-turn-runner.js';
import { readWorkspaceCollection } from './workspace-snapshot-chain.js';

function readStoredCollectionResult(
  workspaceDb: Database.Database,
  collectionId: string
): Record<string, unknown> | null {
  const row = workspaceDb
    .prepare('SELECT result_json FROM workspace_snapshot_collections WHERE collection_id = ?')
    .get(collectionId) as { readonly result_json: string } | undefined;
  return row ? (JSON.parse(row.result_json) as Record<string, unknown>) : null;
}

const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const EMPTY_HEAD = {
  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
};
const CHANGED_HEAD = {
  tree: '1'.repeat(40),
  manifest: '2'.repeat(40),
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

interface FaultHarness {
  readonly fixture: StorageFixture;
  readonly userId: string;
  readonly targetId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly broker: WorkerHarnessBroker;
  readonly shutdown: AbortController;
  readonly runner: ReturnType<typeof createWorkerTurnRunner>;
  readonly state: {
    createCalls: number;
    deleteCalls: number;
    unknownCreateNext: boolean;
    stops: boolean;
    silentAfterStart: boolean;
    silentOnInterrupt: boolean;
    collectCapture: () => Record<string, unknown>;
    lastCaptureIdentity: {
      storageRef?: string;
      workSlot?: string;
      collectionId?: string;
    };
  };
  admitTask(
    inputText: string,
    threadId?: string
  ): Promise<{
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly requestId: string;
  }>;
  waitForTurnTerminal(
    turnId: string,
    timeoutMs?: number
  ): Promise<Awaited<ReturnType<typeof getTurn>>>;
  cleanup(): Promise<void>;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 6_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function createFaultHarness(budgets?: WorkerTurnBudgets): FaultHarness {
  const userId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId]);
  const targetId = 'host-fault';
  const deploymentId = 'dep-fault';
  const physicalEpoch = allocateEntityId('hepoch');
  const receiptStoreId = 'b'.repeat(64);
  const now = '2026-12-22T05:00:00.000Z';

  fixture.core
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, kind, status)
       VALUES (?, 'Owner', ?, 1, 'human', 'active')`
    )
    .run(userId, `${userId}@example.test`);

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

    const defaultsDigest = `sha256:${createHash('sha256')
      .update(canonicalNativeEnvironment({}), 'utf8')
      .digest('hex')}`;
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
      'req_img_1',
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

  const defaultsDigest = `sha256:${createHash('sha256')
    .update(canonicalNativeEnvironment({}), 'utf8')
    .digest('hex')}`;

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
      workspaceConfigs: [],
      userConfigs: [],
    }),
  } as unknown as RuntimeConfigManager;

  const gateway = {
    providerCredentialConfigured: () => true,
    providerSubscriptionAccountManager: undefined,
  } as unknown as GatewayModule;

  const broker = createWorkerHarnessBroker({
    dataRoot: fixture.dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });

  const transcripts = new Map<string, { events: string; items: string }>();
  const importedPackages = new Map<string, { readonly scope?: { readonly requestId?: string } }>();
  const harnessCommands: Array<{
    readonly operation: string;
    readonly body: Record<string, unknown>;
  }> = [];
  const state: FaultHarness['state'] & {
    readonly harnessCommands: Array<{
      readonly operation: string;
      readonly body: Record<string, unknown>;
    }>;
  } = {
    createCalls: 0,
    deleteCalls: 0,
    unknownCreateNext: false,
    stops: true,
    silentAfterStart: false,
    silentOnInterrupt: false,
    collectCapture: () => ({ outcome: 'no_new_head', unstable: false }),
    lastCaptureIdentity: {},
    harnessCommands,
  };

  // Drive broker via HTTP routes directly in-process when a Sandbox opens.
  const activeBindings = new Set<{
    readonly sandboxBindingRef: string;
    readonly sandboxIntegrationBindingRef: string;
    readonly sandboxId: string;
  }>();

  const pollHandles: ReturnType<typeof setInterval>[] = [];
  const startMiniHarnessLoop = (binding: {
    readonly sandboxBindingRef: string;
    readonly sandboxIntegrationBindingRef: string;
    readonly sandboxId: string;
  }) => {
    activeBindings.add(binding);
    const hono = new Hono();
    broker.mountRoutes(hono as never);
    const headers = {
      'content-type': 'application/json',
      'x-openkit-sandbox-binding': binding.sandboxBindingRef,
      'x-openkit-integration-binding': binding.sandboxIntegrationBindingRef,
    };
    let busy = false;
    const interval = setInterval(() => {
      if (busy || !activeBindings.has(binding)) return;
      busy = true;
      void (async () => {
        try {
          const pollRes = await hono.request(
            new Request('http://local/worker-control/harness/poll', {
              method: 'POST',
              headers,
              body: JSON.stringify({
                schemaVersion: 2,
                report: {
                  contract: 'openkit-worker-v2',
                  adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: ['turn.steer'] }],
                },
              }),
            })
          );
          if (pollRes.status !== 200) return;
          const cmd = HarnessCommandEnvelopeReaderSchema.parse(await pollRes.json());
          HarnessCommandBodySchemas[cmd.operation].parse(cmd.body);
          harnessCommands.push({
            operation: cmd.operation,
            body: cmd.body as Record<string, unknown>,
          });
          const resultBody =
            cmd.operation === 'session.open'
              ? {
                  nativeHandleDigest: null,
                  nativeHandleState: 'pending',
                  maxActiveTurns: 1,
                  state: 'open',
                }
              : cmd.operation === 'turn.start'
                ? { nativeHandleDigest: null, nativeHandleState: 'pending', state: 'started' }
                : cmd.operation === 'turn.interrupt'
                  ? { childState: 'absent', state: 'interrupted' }
                  : { childState: 'absent', privateState: 'absent', state: 'closed' };
          const settledResult = {
            schemaVersion: 2 as const,
            harnessInstanceId: cmd.harnessInstanceId,
            operationId: cmd.operationId,
            sequence: cmd.sequence,
            disposition: 'succeeded' as const,
            body: resultBody,
          };
          expect(isHarnessResultBodyValid(cmd.operation, settledResult)).toBe(true);

          const resReply = await hono.request(
            new Request('http://local/worker-control/harness/result', {
              method: 'POST',
              headers,
              body: JSON.stringify(settledResult),
            })
          );
          expect(resReply.status).toBe(204);

          if (cmd.operation === 'turn.start' && !state.silentAfterStart) {
            const launchId = String(cmd.body.launchId);
            const packageSnapshotId = String(cmd.body.packageSnapshotId);
            const importedPkg = importedPackages.get(launchId);
            const requestId = String(importedPkg?.scope?.requestId ?? '');
            const workspaceId = String(cmd.body.workspaceId);
            const threadId = String(cmd.body.threadId);
            const turnId = String(cmd.body.turnId);
            const controlToken = String(cmd.body.workerControlToken);
            const lineage = {
              workspaceId,
              threadId,
              turnId,
              launchId,
              packageSnapshotId,
              requestId,
            };
            const endBody = {
              status: 'completed',
              stopReason: 'completed',
              evidenceManifestDigests: {},
            };
            const terminalEvent = {
              lineage,
              schemaVersion: 1,
              sequence: 0,
              kind: 'event',
              event: { type: 'turn.completed', data: endBody },
            };
            const itemRecord = {
              lineage,
              schemaVersion: 1,
              sequence: 1,
              kind: 'item',
              item: { type: 'assistant-message', status: 'completed', text: 'Done.' },
            };
            transcripts.set(`${threadId}/codex/capture/${turnId}`, {
              events: `${JSON.stringify(terminalEvent)}\n`,
              items: `${JSON.stringify(itemRecord)}\n`,
            });
            const finalReply = await hono.request(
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
                  lineage,
                  body: endBody,
                }),
              })
            );
            expect(finalReply.status).toBe(200);
          }
          if (cmd.operation === 'turn.interrupt' && !state.silentOnInterrupt) {
            // Handled via silence in interrupt deadline test.
          }
        } finally {
          busy = false;
        }
      })();
    }, 15);
    pollHandles.push(interval);
  };

  const objectExchange = {
    waitForSessionReady: async () => {},
    startSandboxObject: async (req: {
      readonly spec: {
        readonly incarnationId: string;
        readonly sandboxId: string;
        readonly createRequestId: string;
        readonly deleteRequestId: string;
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
      state.createCalls += 1;
      const { spec } = req;
      const phase = state.unknownCreateNext ? 'unknown' : 'running';
      fixture.core
        .prepare(
          `INSERT OR REPLACE INTO host_desired_objects (
             target_id, object_id, kind, want, spec_json, spec_digest,
             desired_revision, ever_contacted, origin_epoch_id, last_status_json,
             created_at, updated_at, schema_version
           ) VALUES (?, ?, 'sandbox', 'run', ?, ?, 1, 1, ?, ?, ?, ?, 1)`
        )
        .run(
          targetId,
          spec.incarnationId,
          JSON.stringify(spec),
          `sha256:${'a'.repeat(64)}`,
          physicalEpoch,
          JSON.stringify({ id: spec.incarnationId, kind: 'sandbox', phase }),
          now,
          now
        );
      if (state.unknownCreateNext) {
        state.unknownCreateNext = false;
        throw new OperationError(
          'recovery_required',
          'Sandbox creation outcome is unknown on the connected Host.',
          409
        );
      }
      startMiniHarnessLoop({
        sandboxBindingRef: spec.sandboxBindingRef,
        sandboxIntegrationBindingRef: spec.sandboxIntegrationBindingRef,
        sandboxId: spec.sandboxId,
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
      readonly deleteRequestId: string;
      readonly originPhysicalEpoch: string;
      readonly signal?: AbortSignal;
    }) => {
      state.deleteCalls += 1;
      while (!state.stops) {
        if (req.signal?.aborted) {
          throw new OperationError('recovery_required', 'Deletion proof withheld.', 409);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      for (const b of [...activeBindings]) {
        if (b.sandboxId === req.sandboxId) activeBindings.delete(b);
      }
      const proof = {
        kind: 'exact_stop',
        incarnationId: req.incarnationId,
        sandboxId: req.sandboxId,
        originPhysicalEpoch: req.originPhysicalEpoch,
        observingPhysicalEpoch: physicalEpoch,
        writerObservation: {},
      };
      fixture.core
        .prepare(
          `UPDATE host_desired_objects
           SET want = 'absent',
               last_status_json = ?,
               updated_at = ?
           WHERE target_id = ? AND object_id = ?`
        )
        .run(
          JSON.stringify({ id: req.incarnationId, kind: 'sandbox', phase: 'absent', proof }),
          new Date().toISOString(),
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
        readonly relativePath?: string;
        readonly storageRef?: string;
        readonly workSlot?: string;
        readonly collectionId?: string;
      };
      readonly importPayload?: { readonly body?: Buffer };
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
        return { byteLength: 10, reference: 'sandbox://imported' };
      }
      if (req.spec.operation === 'export') {
        const rel = req.spec.relativePath ?? '';
        const captureDir = rel.replace(/\/(?:events|items)\.jsonl$/, '');
        const pair = transcripts.get(captureDir);
        if (!pair) return { state: 'absent' };
        const content = rel.endsWith('events.jsonl') ? pair.events : pair.items;
        const dir = join(tmpdir(), `openkit-fault-exp-${randomUUID()}`);
        mkdirSync(dir, { recursive: true });
        const stagingPath = join(dir, 'file');
        writeFileSync(stagingPath, content, 'utf8');
        return { state: 'exported', stagingPath };
      }
      if (req.spec.operation === 'collect') {
        if (req.spec.mode === 'baseline') {
          return { outcome: 'baseline', head: EMPTY_HEAD };
        }
        state.lastCaptureIdentity = {
          storageRef: req.spec.storageRef,
          workSlot: req.spec.workSlot,
          collectionId: req.spec.collectionId,
        };
        return state.collectCapture();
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

  const shutdown = new AbortController();
  const runner = createWorkerTurnRunner({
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
    },
    broker,
    budgets,
    shutdown: shutdown.signal,
  });

  const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
  const userHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
    kind: 'user',
    userId,
    isDeploymentAdministrator: true,
  });

  return {
    fixture,
    userId,
    targetId,
    deploymentId,
    physicalEpoch,
    receiptStoreId,
    broker,
    shutdown,
    runner,
    state,
    async admitTask(inputText: string, existingThreadId?: string) {
      const threadId = existingThreadId ?? allocateEntityId('th');
      if (!existingThreadId) {
        const createdAt = new Date().toISOString();
        await createThread(history, {
          id: threadId,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          name: 'Fault test thread',
          preview: 'Fault test thread',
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
      return { workspaceId: fixture.workspaceId, threadId, turnId: turn.id, requestId };
    },
    async waitForTurnTerminal(turnId: string, timeoutMs = 6_000) {
      await waitFor(
        async () => {
          const meta = await getTurnMetadata(history, turnId);
          return meta.completedAt !== null;
        },
        `turn ${turnId} terminal`,
        timeoutMs
      );
      return getTurn(history, turnId);
    },
    async cleanup() {
      shutdown.abort();
      for (const h of pollHandles) clearInterval(h);
      activeBindings.clear();
      await runner.stop();
      await fixture.close();
    },
  };
}

/** Puts a fault around the writes of one storage client, until the returned function or the test ends it. */
function onWrite(
  storage: ReturnType<typeof getCoreStorageClient>,
  around: (op: string, run: () => Promise<unknown>) => Promise<unknown>
): () => void {
  const write = storage.write.bind(storage) as (...call: unknown[]) => Promise<unknown>;
  const spy = vi
    .spyOn(storage, 'write')
    .mockImplementation(((...call: Parameters<typeof storage.write>) =>
      around(call[1].op, () => write(...call))) as typeof storage.write);
  const restore = () => spy.mockRestore();
  onTestFinished(restore);
  return restore;
}

async function startTask(h: FaultHarness) {
  const task = await h.admitTask('Write something.');
  await h.runner.turnExecution.begin(task, {
    requestId: task.requestId,
    modelId: 'smart',
    storageChoice: null,
    credential: null,
    serverAdminTokenId: null,
  });
  return task;
}

/** The evidence that the only Turn of a harness left. */
function readEvidence({ fixture }: FaultHarness) {
  const db = new Database(workspaceDbPath(fixture.dataRoot, fixture.workspaceId));
  const bundles = db.prepare('SELECT evidence_bundle_id FROM evidence_bundles').pluck().all();
  const records = db
    .prepare(
      `SELECT evidence_bundle_ids_json AS ids, transcript_summary AS files, outcome,
              policy_digest AS policyDigest
       FROM runtime_evidence`
    )
    .all() as { ids: string; files: string; outcome: string; policyDigest: string | null }[];
  db.close();
  return { bundles, records };
}

describe('WorkerTurnRunner fault and boundary contracts (review2-n2-a37c4e5dc)', () => {
  const harnesses: FaultHarness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) {
      await h.cleanup();
    }
    await shutdownAllCoreStorageClients();
  });

  it('preserves Sandbox and Volume hold on unknown sandbox.create on a connected Host until exact_stop proof arrives (A1)', async () => {
    const h = createFaultHarness({
      startupMs: 500,
      executionMs: 1_000,
      interruptGraceMs: 300,
      stopWaitMs: 250,
    });
    harnesses.push(h);

    h.state.unknownCreateNext = true;
    h.state.stops = false;

    const first = await h.admitTask('Unknown create turn.');
    await h.runner.turnExecution.begin(first, {
      requestId: first.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const firstEnded = await h.waitForTurnTerminal(first.turnId);
    expect(firstEnded.status).toBe('failed');
    expect(firstEnded.error).toMatchObject({ code: 'recovery_required' });

    // Hold MUST remain intact: Sandbox closing, Volume attached, Attempt closing/unknown.
    const openSandboxes = await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot);
    expect(openSandboxes).toHaveLength(1);
    expect(openSandboxes[0]?.lifecycleState).toBe('closing');
    const bindings = await listWorkerStorageBindingsOffMain(
      h.fixture.dataRoot,
      h.fixture.workspaceId
    );
    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.state).toBe('attached');

    // Start a second Turn while deletion proof is withheld: MUST NOT launch a second Sandbox.
    const second = await h.admitTask('Blocked behind unknown create.');
    await h.runner.turnExecution.begin(second, {
      requestId: second.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(h.state.createCalls).toBe(1);

    // Release exact_stop proof -> lingering Sandbox stops, Volume detaches, second Turn launches and completes.
    h.state.stops = true;
    const secondEnded = await h.waitForTurnTerminal(second.turnId);
    expect(secondEnded.status).toBe('completed');
    expect(h.state.createCalls).toBe(2);
    expect(await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).toHaveLength(0);
  });

  it('publishes workspace.collect candidate archive bytes through Files owner and preserves material on publication failure (A2)', async () => {
    const h = createFaultHarness({
      startupMs: 1_000,
      executionMs: 2_000,
      interruptGraceMs: 300,
      stopWaitMs: 500,
    });
    harnesses.push(h);

    // Part 1: valid staged candidate archive containing one changed file -> published durably & readable after removal.
    const candidateBytes = Buffer.from(
      'OPENKIT_ARCHIVE_V1\nfile:hello.txt\ncontent:hello from worker\n',
      'utf8'
    );
    const candidateSha = `sha256:${createHash('sha256').update(candidateBytes).digest('hex')}`;
    const goodStageDir = join(tmpdir(), `openkit-a2-good-${randomUUID()}`);
    mkdirSync(goodStageDir, { recursive: true });
    const goodStagePath = join(goodStageDir, 'candidate.bin');
    writeFileSync(goodStagePath, candidateBytes);

    h.state.collectCapture = () => ({
      outcome: 'candidate',
      head: CHANGED_HEAD,
      previousHead: EMPTY_HEAD,
      acceptedBase: EMPTY_HEAD,
      unstable: false,
      byteLength: candidateBytes.byteLength,
      sha256: candidateSha,
      stagingPath: goodStagePath,
    });

    const first = await h.admitTask('Write hello.txt');
    await h.runner.turnExecution.begin(first, {
      requestId: first.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const firstEnded = await h.waitForTurnTerminal(first.turnId);
    expect(firstEnded).toMatchObject({ status: 'completed', error: null });
    expect(await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).toHaveLength(0);
    // Staged temp directory was cleaned up after durable publication.
    expect(existsSync(goodStagePath)).toBe(false);

    // Exact candidate bytes are retrievable through the Files owner after Sandbox and staged removal!
    const wsTarget = await workspaceTarget(h.fixture.dataRoot, h.fixture.workspaceId, {
      access: 'read',
    });
    const { storageRef, workSlot, collectionId } = h.state.lastCaptureIdentity;
    expect(storageRef && workSlot && collectionId).toBeTruthy();
    const published = (await getCoreStorageClient(h.fixture.dataRoot).read(
      wsTarget,
      filesSyncStorageOperations.ops.captureRead,
      {
        workspaceId: h.fixture.workspaceId,
        caller: CORE_CALLER,
        query: {
          kind: 'collection',
          storageRef: storageRef!,
          workSlot: workSlot!,
          collectionId: collectionId!,
        },
      }
    )) as {
      readonly identity: Parameters<typeof readWorkspaceCollection>[1];
      readonly hasCandidate: boolean;
    } | null;
    expect(published?.hasCandidate).toBe(true);
    const storedCollection = readWorkspaceCollection(
      {
        get: <T>(sql: string, ...params: unknown[]) =>
          h.fixture.workspace.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          h.fixture.workspace.prepare(sql).all(...params) as T[],
      },
      published!.identity
    );
    expect(storedCollection?.candidate?.equals(candidateBytes)).toBe(true);

    // Part 2: publication failure (digest mismatch on staged archive) -> withhold completion, preserve Sandbox & staged file.
    const badStageDir = join(tmpdir(), `openkit-a2-bad-${randomUUID()}`);
    mkdirSync(badStageDir, { recursive: true });
    const badStagePath = join(badStageDir, 'candidate.bin');
    writeFileSync(badStagePath, Buffer.from('corrupted candidate bytes', 'utf8'));
    h.state.collectCapture = () => ({
      outcome: 'candidate',
      head: CHANGED_HEAD,
      previousHead: EMPTY_HEAD,
      acceptedBase: EMPTY_HEAD,
      unstable: false,
      byteLength: Buffer.byteLength('corrupted candidate bytes'),
      sha256: `sha256:${'0'.repeat(64)}`,
      stagingPath: badStagePath,
    });

    const second = await h.admitTask('Fail publication');
    await h.runner.turnExecution.begin(second, {
      requestId: second.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const secondEnded = await h.waitForTurnTerminal(second.turnId);
    expect(secondEnded.status).toBe('failed');
    expect(secondEnded.error).toMatchObject({ code: 'workspace_publication_failed' });
    // Staged archive and Sandbox stay preserved on disk!
    expect(existsSync(badStagePath)).toBe(true);
    expect(await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).toHaveLength(1);
  });

  it('tells that the files of a Worker are kept when only the answer of that write was lost', async () => {
    const h = createFaultHarness();
    harnesses.push(h);
    const storage = getCoreStorageClient(h.fixture.dataRoot);
    let lost = 0;
    onWrite(storage, async (op, run) => {
      const written = await run();
      if (op !== 'history.worker-transcript.keep') return written;
      lost += 1;
      throw new OperationError('recovery_required', 'The storage worker ended.', 409);
    });
    const { turnId } = await startTask(h);
    expect(await h.waitForTurnTerminal(turnId)).toMatchObject({ status: 'completed' });
    expect(lost).toBe(1);

    const { bundles, records } = readEvidence(h);
    expect(bundles).toHaveLength(1);
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0]?.ids ?? '')).toEqual(bundles);
    expect(records[0]?.files).toContain('events.jsonl: kept. items.jsonl: kept.');
  });

  it('records what it kept when Core ended between the cleanup of a Worker and the end of its Turn', async () => {
    const h = createFaultHarness();
    harnesses.push(h);
    const ending = Promise.withResolvers<void>();
    const restore = onWrite(getCoreStorageClient(h.fixture.dataRoot), async (op, run) => {
      if (op !== 'history.turn.end') return run();
      ending.resolve();
      throw new OperationError('storage_unavailable', 'Core ended.', 503);
    });
    const { turnId } = await startTask(h);
    await ending.promise;
    expect(await listOpenWorkerAttemptsOffMain(h.fixture.dataRoot)).toEqual([]);
    restore();

    await h.runner.recover();
    expect(await h.waitForTurnTerminal(turnId)).toMatchObject({
      status: 'interrupted',
      error: { code: 'worker_outcome_unknown' },
    });
    const { bundles, records } = readEvidence(h);
    expect(bundles).toHaveLength(1);
    expect(records).toMatchObject([
      { outcome: 'unknown', policyDigest: expect.stringMatching(/^sha256:/) },
    ]);
    expect(JSON.parse(records[0]?.ids ?? '')).toEqual(bundles);
    expect(records[0]?.files).toContain('events.jsonl: kept. items.jsonl: kept.');
    expect(h.state.createCalls).toBe(1);
  });

  it('throws on failed Core scheduler claim during begin and launches once on exact replay (A4)', async () => {
    const h = createFaultHarness({
      startupMs: 1_000,
      executionMs: 2_000,
      interruptGraceMs: 300,
      stopWaitMs: 500,
    });
    harnesses.push(h);

    const task = await h.admitTask('Injected core failure then replay');
    // Inject a Core SQLite write failure right after the Workspace Turn write committed.
    h.fixture.core.exec(
      `CREATE TRIGGER fail_scheduler_claim_once
       BEFORE INSERT ON scheduler_admission_entries
       BEGIN
         SELECT RAISE(ABORT, 'injected_core_claim_failure');
       END;`
    );

    const startArgs = {
      requestId: task.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    };

    // First begin MUST throw (never silently acknowledge without durable scheduler admission).
    await expect(h.runner.turnExecution.begin(task, startArgs)).rejects.toThrow();
    expect(h.state.createCalls).toBe(0);

    // Clear injected failure and replay exact begin -> claims once and runs once.
    h.fixture.core.exec('DROP TRIGGER fail_scheduler_claim_once;');
    await h.runner.turnExecution.begin(task, startArgs);
    // Second replay is idempotent and launches no second Worker.
    await h.runner.turnExecution.begin(task, startArgs);

    const ended = await h.waitForTurnTerminal(task.turnId);
    expect(ended.status).toBe('completed');
    expect(h.state.createCalls).toBe(1);
  });

  it('bounds silent Harness waits by execution and interrupt deadlines, holds exclusion until exact_stop, and lets the next Turn run (A5)', async () => {
    const h = createFaultHarness({
      startupMs: 300,
      executionMs: 350,
      interruptGraceMs: 250,
      stopWaitMs: 250,
    });
    harnesses.push(h);

    // Part 1: silent Harness after turn.start with withheld stop proof -> expires on executionMs, holds exclusion, then unblocks next Turn.
    h.state.silentAfterStart = true;
    h.state.stops = false;
    const hung = await h.admitTask('Hung worker');
    await h.runner.turnExecution.begin(hung, {
      requestId: hung.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const hungEnded = await h.waitForTurnTerminal(hung.turnId);
    expect(hungEnded.status).toBe('failed');
    expect(hungEnded.error).toMatchObject({ code: 'worker_deadline_exceeded' });
    const openAttempts = await listOpenWorkerAttemptsOffMain(h.fixture.dataRoot);
    expect(openAttempts.some((a) => a.turnId === hung.turnId && a.disposition === 'unknown')).toBe(
      true
    );
    expect(await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).toHaveLength(1);

    // Queue next Turn while stops = false: must stay excluded until exact_stop proof arrives.
    h.state.silentAfterStart = false;
    const next = await h.admitTask('Follow-up after hang');
    await h.runner.turnExecution.begin(next, {
      requestId: next.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(h.state.createCalls).toBe(1);

    // Allow exact_stop proof -> slot releases and follow-up Turn runs and completes.
    h.state.stops = true;
    const nextEnded = await h.waitForTurnTerminal(next.turnId);
    expect(nextEnded.status).toBe('completed');
    expect(h.state.createCalls).toBe(2);

    // Part 2: silent Harness after turn.interrupt -> expires on interruptGraceMs as interrupted and lets next Turn run.
    h.state.silentAfterStart = true;
    h.state.silentOnInterrupt = true;
    const stuckOnStop = await h.admitTask('Ignores interrupt');
    await h.runner.turnExecution.begin(stuckOnStop, {
      requestId: stuckOnStop.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    await waitFor(() => h.state.createCalls === 3, 'third sandbox created');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await h.runner.turnExecution.stop(stuckOnStop);

    const stoppedEnded = await h.waitForTurnTerminal(stuckOnStop.turnId);
    expect(stoppedEnded.status).toBe('interrupted');
    expect(stoppedEnded.error).toMatchObject({ code: 'worker_deadline_exceeded' });
    expect(await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).toHaveLength(0);

    h.state.silentAfterStart = false;
    const afterInterrupt = await h.admitTask('Runs after silent interrupt');
    await h.runner.turnExecution.begin(afterInterrupt, {
      requestId: afterInterrupt.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const afterInterruptEnded = await h.waitForTurnTerminal(afterInterrupt.turnId);
    expect(afterInterruptEnded.status).toBe('completed');
    expect(h.state.createCalls).toBe(4);
  });

  it('refuses launch before turn.start when backend handoff or launching persistence fails (review2-n2-a29b30f79 A1)', async () => {
    const h = createFaultHarness({
      startupMs: 5_000,
      executionMs: 5_000,
      interruptGraceMs: 2_000,
      stopWaitMs: 5_000,
    });
    harnesses.push(h);
    // Warm up the storage worker's open nanohost handle before installing the fault trigger,
    // matching a running Core whose nanohost database is already admitted.
    expect(await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).toEqual([]);
    const nanoDbPath = serverStoragePath(h.fixture.dataRoot, 'nanohost');

    // 1. Force handoff update to fail via SQLite trigger on nanohost.sqlite.
    const db1 = new Database(nanoDbPath);
    db1.exec(`
      CREATE TRIGGER fail_handoff_update
      BEFORE UPDATE OF workspace_handoff_state ON worker_backend_sessions
      WHEN NEW.workspace_handoff_state = 'complete'
      BEGIN
        SELECT RAISE(ABORT, 'injected_handoff_failure');
      END;
    `);
    db1.close();

    const first = await h.admitTask('Handoff fails');
    await h.runner.turnExecution.begin(first, {
      requestId: first.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const firstEnded = await h.waitForTurnTerminal(first.turnId);
    expect(firstEnded.status).toBe('failed');
    expect(h.state.harnessCommands.filter((c) => c.operation === 'turn.start')).toHaveLength(0);
    expect(await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).toHaveLength(0);

    // 2. Drop handoff trigger and force launching update to fail.
    const db2 = new Database(nanoDbPath);
    db2.exec(`
      DROP TRIGGER fail_handoff_update;
      CREATE TRIGGER fail_launching_update
      BEFORE UPDATE OF state ON worker_backend_sessions
      WHEN NEW.state = 'launching'
      BEGIN
        SELECT RAISE(ABORT, 'injected_launching_failure');
      END;
    `);
    db2.close();

    const second = await h.admitTask('Launching fails');
    await h.runner.turnExecution.begin(second, {
      requestId: second.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const secondEnded = await h.waitForTurnTerminal(second.turnId);
    expect(secondEnded.status).toBe('failed');
    expect(h.state.harnessCommands.filter((c) => c.operation === 'turn.start')).toHaveLength(0);
    expect(await listOpenExecutionSandboxesOffMain(h.fixture.dataRoot)).toHaveLength(0);

    const db3 = new Database(nanoDbPath);
    db3.exec(`DROP TRIGGER fail_launching_update;`);
    db3.close();
  });

  it('refuses missing or wrong-type capture unstable flag and preserves explicit booleans (review2-n2-fbc9206d7 A1)', async () => {
    const h = createFaultHarness({
      startupMs: 5_000,
      executionMs: 5_000,
      interruptGraceMs: 2_000,
      stopWaitMs: 5_000,
    });
    harnesses.push(h);

    // 1. Missing unstable flag must fail closed before capturePublish.
    h.state.collectCapture = () => ({ outcome: 'no_new_head' });
    const missingFlag = await h.admitTask('Missing unstable flag');
    await h.runner.turnExecution.begin(missingFlag, {
      requestId: missingFlag.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const missingEnded = await h.waitForTurnTerminal(missingFlag.turnId);
    expect(missingEnded.status).toBe('failed');
    expect(missingEnded.error?.code).toBe('workspace_publication_failed');
    expect(
      readStoredCollectionResult(
        h.fixture.workspace,
        String(h.state.lastCaptureIdentity.collectionId)
      )
    ).toBeNull();
    harnesses.pop();
    await h.cleanup();

    // 2. Wrong-type unstable flag must fail closed before capturePublish.
    const h2 = createFaultHarness({
      startupMs: 5_000,
      executionMs: 5_000,
      interruptGraceMs: 2_000,
      stopWaitMs: 5_000,
    });
    harnesses.push(h2);
    h2.state.collectCapture = () => ({ outcome: 'no_new_head', unstable: 'false' });
    const badType = await h2.admitTask('String unstable flag');
    await h2.runner.turnExecution.begin(badType, {
      requestId: badType.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const badTypeEnded = await h2.waitForTurnTerminal(badType.turnId);
    expect(badTypeEnded.status).toBe('failed');
    expect(badTypeEnded.error?.code).toBe('workspace_publication_failed');
    expect(
      readStoredCollectionResult(
        h2.fixture.workspace,
        String(h2.state.lastCaptureIdentity.collectionId)
      )
    ).toBeNull();
    harnesses.pop();
    await h2.cleanup();

    // 3. Explicit unstable: true and unstable: false both publish and retain their exact boolean.
    const h3 = createFaultHarness({
      startupMs: 5_000,
      executionMs: 5_000,
      interruptGraceMs: 2_000,
      stopWaitMs: 5_000,
    });
    harnesses.push(h3);
    h3.state.collectCapture = () => ({
      outcome: 'no_new_head',
      unstable: true,
      head: EMPTY_HEAD,
      previousHead: EMPTY_HEAD,
      acceptedBase: EMPTY_HEAD,
    });
    const unstableTrue = await h3.admitTask('Explicit unstable true');
    await h3.runner.turnExecution.begin(unstableTrue, {
      requestId: unstableTrue.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const trueEnded = await h3.waitForTurnTerminal(unstableTrue.turnId);
    expect(trueEnded.status).toBe('completed');
    const trueCol = readStoredCollectionResult(
      h3.fixture.workspace,
      String(h3.state.lastCaptureIdentity.collectionId)
    );
    expect(trueCol?.unstable).toBe(true);

    h3.state.collectCapture = () => ({ outcome: 'no_new_head', unstable: false });
    const unstableFalse = await h3.admitTask('Explicit unstable false');
    await h3.runner.turnExecution.begin(unstableFalse, {
      requestId: unstableFalse.requestId,
      modelId: 'smart',
      storageChoice: null,
      credential: null,
      serverAdminTokenId: null,
    });
    const falseEnded = await h3.waitForTurnTerminal(unstableFalse.turnId);
    expect(falseEnded.status).toBe('completed');
    const falseCol = readStoredCollectionResult(
      h3.fixture.workspace,
      String(h3.state.lastCaptureIdentity.collectionId)
    );
    expect(falseCol?.unstable).toBe(false);
  });
});
