/// <reference lib="es2024.promise" />
import { createHash } from 'node:crypto';
import fs, { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { WorkerEnvironmentStorageChoice } from '@openkit/app-api-schemas';
import {
  ActorRefSchema,
  allocateEntityId,
  deriveEntityId,
  isRecord,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  HarnessCommandBodySchemas,
  type HostDesiredSet,
  type HostObjectStatus,
  buildWorkerCanonicalTerminalEventRecord as terminalEvent,
} from '@openkit/worker-protocol';
import { expect, vi } from 'vitest';
import { createApp, createDefaultWorkerControlGateway } from '../app.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
  type RuntimeConfigManager,
  type RuntimeConfigSnapshot,
} from '../config/runtime-config.js';
import type { FsStore } from '../lib/store.js';
import { requireAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { listOpenSchedulerExecutionAttempts } from '../runtime/execution-attempt-records.js';
import { createExecutionStepJournalReader } from '../runtime/execution-journal.js';
import type { ExecutionJournalRef } from '../runtime/execution-step-journal.js';
import { runIdempotentCommand } from '../runtime/idempotent-command.js';
import * as harnessOwner from '../runtime/nanohost-harness.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
import { runSchedulerDispatchLoop } from '../runtime/scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import type { TurnExecutor } from '../runtime/types.js';
import { getWorkerCheckpoint } from '../runtime/worker-checkpoints.js';
import type { getWorkerControlAcceptedFinalStatus } from '../runtime/worker-control-records.js';
import { WorkerGovernanceCapacityUnavailableError } from '../runtime/worker-governance-backend.js';
import * as workerDelivery from '../runtime/worker-outcome-delivery.js';
import type { WorkerStorageBinding } from '../runtime/worker-storage-binding-records.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { configuredFileStorageAdmission } from '../storage/configured-file-admission.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type openCoreDb, openWorkspaceDb } from '../storage/db.js';
import {
  runtimePolicyIdentityForSnapshot,
  sameRuntimePolicyIdentity,
} from '../storage/runtime-policy-publication.js';
import {
  currentAdmittedTestNanoHostStorage,
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
  reopenAdmittedTestNanoHost,
} from './admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID, seedDemoWorkspace } from './demo-store.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from './native-environment.js';
import { operationRequest } from './operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './release-identity.js';
import {
  createModeledNanoHostObjectExchange,
  createStockNanoHostPeer,
  nextStockExchangeSeq,
  postStockNanoHost,
  stockCreateReceipt,
  stockReleasedWriterInspection,
  withStockIdleDeleteReception,
  withStockNanoHostStopPeer,
} from './stock-nanohost-peer.js';
import {
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from './store.js';

/** One fixture Policy publisher per data root, so a Core reopen keeps the same publisher. */
const fixturePolicyPublishers = new Map<
  string,
  { manager: RuntimeConfigManager; publisherId: string | null }
>();

/**
 * Publishes the fixture's actual runtime snapshot as the Core runtime Policy, as index.ts:885 and
 * app.ts:1294 do, through the existing RuntimeConfigManager.bindNativePolicyPublication.
 * A publisher that this fixture does not own is respected and left in place.
 * On a Core reopen the same manager publishes again on the new opening.
 * When the saved configuration changed, the same manager reloads it before it publishes.
 * @param coreDb Caller-owned Core database of the fixture.
 * @param snapshot The fixture's current runtime configuration snapshot.
 */
export async function publishNativeTaskFixturePolicy(
  coreDb: ReturnType<typeof openCoreDb>,
  snapshot: RuntimeConfigSnapshot
): Promise<void> {
  const client = getControlStoreWorkerClient();
  const key = resolve(coreDb.dataRoot);
  const own = fixturePolicyPublishers.get(key);
  const observed = await client.runtimePolicyPublication(coreDb, { kind: 'inspect' });
  if (observed.publisherId !== null && observed.publisherId !== own?.publisherId) {
    // Another owner (for example createApp) publishes this Core generation.
    if (observed.state !== 'active') throw new Error('Fixture runtime Policy is unavailable.');
    return;
  }
  const entry = own ?? {
    manager: createRuntimeConfigManager({ dataRoot: coreDb.dataRoot, initialSnapshot: snapshot }),
    publisherId: null,
  };
  fixturePolicyPublishers.set(key, entry);
  const wanted = runtimePolicyIdentityForSnapshot(snapshot);
  if (
    own &&
    !sameRuntimePolicyIdentity(runtimePolicyIdentityForSnapshot(entry.manager.current()), wanted)
  ) {
    // Changed saved configuration: the same publisher reloads and publishes it.
    await entry.manager.bindNativePolicyPublication(coreDb);
    await entry.manager.reload({ mode: 'safe', dryRun: false });
  }
  await entry.manager.bindNativePolicyPublication(coreDb);
  const published = await client.runtimePolicyPublication(coreDb, { kind: 'inspect' });
  if (
    published.state !== 'active' ||
    !published.identity ||
    !sameRuntimePolicyIdentity(published.identity, wanted)
  )
    throw new Error('Fixture runtime Policy publication does not match the fixture snapshot.');
  entry.publisherId = published.publisherId;
}

/**
 * Models the peer; native owners fence delivery and release; interrupted finals follow real commands.
 * @param coreDb Caller-owned migrated Core database for this fixture lifetime.
 * @param store Caller-created Demo store sharing the same data root.
 * @param options Shared runtime configuration, optional Core build identity and outside peer Git checkout report.
 * @param outside Opaque outside peer facts retained across sequential stopped controllers.
 * @returns Outside facts, native executor, per-Turn gates, effects, runtime, admission, gateway and stop.
 */
export async function createNativeTaskAdmissionFixture(
  coreDb: ReturnType<typeof openCoreDb>,
  store: FsStore,
  options: Pick<
    NonNullable<Parameters<typeof createConfiguredWorkerLifecycleRuntime>[0]>,
    | 'releaseIdentity'
    | 'vaultBackend'
    | 'policyInterception'
    | 'goalTaskPolicy'
    | 'workerControlGateway'
  > & {
    /**
     * The complete runtime snapshot. The runtime reads its public network fields; the fixture
     * publishes its runtime Policy through the RuntimeConfigManager.
     */
    readRuntimeConfig?: () => RuntimeConfigSnapshot;
    /**
     * Create and the stock Stop share this fixture's Core database and admitted target.
     * The modeled host does not discharge that row before the stock observer reads it.
     */
    shareDesiredLifecycle?: boolean;
    readIdlePeer?: Parameters<typeof withStockIdleDeleteReception>[2];
    /** Wraps the fixture's object exchange to route selected object families through a real H2 dispatcher. */
    wrapObjectExchange?: (
      base: NonNullable<NanoHostSessionDispatch['objectExchange']>
    ) => NonNullable<NanoHostSessionDispatch['objectExchange']>;
    /** Observe the real reservation after Native commits and before its caller receives the reply. */
    afterStorageReservation?: (createRequestId: string) => void;
    /** Routes Create through the supplied native dispatcher and the stock Host's real H2 posts. */
    stockCreateTransport?: {
      readonly dispatch: NanoHostSessionDispatch;
      readonly post: Parameters<typeof createStockNanoHostPeer>[0]['post'];
      /** The same physical peer survives replacement of the Core dispatcher. */
      readonly peer?: ReturnType<typeof createStockNanoHostPeer>;
    };
    /** Outside checkout HEAD/tree; Core verifies its commit against the admitted source pin. */
    workspaceGitBaseline?: { commit: string; tree: string };
    /** Models a stale Harness interrupt after observing the exact cancellation before polling. */
    beforeStaleInterruptPoll?: () => Promise<void>;
    /**
     * Models the Worker control client, which retries an ambiguous final status failure once with the
     * exact same envelope. The default fixture Worker posts its final once.
     */
    retryAmbiguousFinal?: boolean;
    /** Pauses the fixture immediately before the real ordinary scope-release writer. */
    beforeTerminalScopeRelease?: (attemptId: string, fenceRef: string) => Promise<void>;
    /** Observes Native claims before the real idle attachment handback. */
    beforeIdleStorageRelease?: () => void;
    /** Uses stock pending/null native-handle replies on fresh session.open and first turn.start. */
    /** Overrides the modeled Host result for an original writer inspection. */
    inspectStorage?: (request: NanoHostSessionEffectRequest) => unknown;
    /** Models a peer that cannot prove the requested native conversation on reopen. */
    resumeEvidence?: 'missing' | 'different';
    /** Reports a settled, non-reusable terminal inspection on the original binding. */
    requireTerminalSessionClose?: () => boolean;
    /** Carries the idle member's pre-bind inspection through the actual H2 poll and result routes. */
    adoptionPoll?: 'exact' | 'first-mismatch' | 'repeat-mismatch';
    /** Observes the actual first poll reply before the modeled Host posts the inspect result. */
    observeAdoptionFirstPoll?: (reply: { status: number; body: string }) => void;
    /** Fault window after the exact inspect result ACK and before the adopter resumes. */
    afterAdoptionReceipt?: () => Promise<void>;
    /** Holds the covering Native ACK of an ordinary Harness queue before waking the peer. */
    afterHarnessQueue?: (command: harnessOwner.NanoHostHarnessCommand) => void | Promise<void>;
    /** Delegates only interrupt refusal to the receiving Harness under test. */
    interruptRefusal?: (
      command: harnessOwner.NanoHostHarnessCommand
    ) => Promise<'stale' | 'conflict'>;
    /**
     * Optional real Worker consumer for a component fixture. Image/transport facts
     * remain the explicit outside peer; Harness results and file bytes do not.
     */
    actualWorker?: {
      /** Delivers the real admitted command and returns only its actual Harness result. */
      handle(
        command: harnessOwner.NanoHostHarnessCommand,
        integrationBindingRef: string
      ): Promise<import('../runtime/nanohost-harness.js').NanoHostHarnessResult>;
      /** Owns the conditional outside peer and actual bridge, file and Git effects. */
      effect(request: NanoHostSessionEffectRequest): Promise<unknown>;
      /** Calls the actual Core transport admission owner on its native H2 connection. */
      route: NanoHostSessionDispatch['route'];
    };
  } = {},
  outside = {
    bindings: new Map<
      string,
      Map<
        string,
        {
          state: string;
          turnId: string | null;
          nativeHandleReady: boolean;
        }
      >
    >(),
    integrationBindingRef: undefined as string | undefined,
    transcripts: new Map<
      string,
      {
        input: string;
        events: unknown[];
        lineage: Parameters<typeof getWorkerControlAcceptedFinalStatus>[1];
      }
    >(),
    effects: [] as NanoHostSessionEffectRequest[],
    peerFaults: {
      failedFinal: false,
      failFileExport: false,
      closeRefusal: undefined as 'cleanup_required' | 'conflict' | undefined,
      failSandboxDelete: false,
      failedExportPaths: [] as string[],
    },
  }
) {
  const wireCreate = options.stockCreateTransport;
  const existingStorage = wireCreate ? currentAdmittedTestNanoHostStorage(coreDb) : undefined;
  const existingTarget = existingStorage?.owner.readRuntimeTarget
    ? await existingStorage.owner.readRuntimeTarget('target_local')
    : undefined;
  const existingReadyStorage =
    existingTarget?.state === 'ready' && existingTarget.value?.physicalEpoch
      ? existingStorage
      : undefined;
  const runtimeTarget =
    existingReadyStorage && existingTarget?.state === 'ready' && existingTarget.value?.physicalEpoch
      ? existingTarget.value
      : await recordTestNativeRuntimeTarget(coreDb);
  if (wireCreate && !runtimeTarget.physicalEpoch)
    throw new Error('Stock Create peer requires an admitted physical Epoch.');
  const stockCreatePeer =
    wireCreate && runtimeTarget.physicalEpoch
      ? (wireCreate.peer ??
        createStockNanoHostPeer({
          ...runtimeTarget,
          physicalEpoch: runtimeTarget.physicalEpoch,
          generation: () => runtimeTarget.connectionGeneration,
          post: wireCreate.post,
        }))
      : undefined;
  const fileAdmission =
    getControlStoreWorkerClient().getFileStorageAdmission(coreDb.dataRoot) ??
    configuredFileStorageAdmission(coreDb.dataRoot);
  const startup = observeNativeTaskStartup(store);
  const readFixtureRuntimeConfig =
    options.readRuntimeConfig ??
    (() =>
      createInMemoryRuntimeConfigSnapshot({
        dataRoot: coreDb.dataRoot,
        workspaceConfigs: loadRuntimeConfig(coreDb.dataRoot).workspaceConfigs,
      }));
  const admitted = existingReadyStorage
    ? ({ state: 'ready', value: existingReadyStorage } as const)
    : await reopenAdmittedTestNanoHost(coreDb);
  // Core decisions require the published runtime Policy; publish it on this opening before the
  // first grant. A reopened Core gets a new opening, so each fixture creation publishes again.
  await publishNativeTaskFixturePolicy(coreDb, readFixtureRuntimeConfig());
  const { owner } = admitted.value;
  const harnessWriter = owner.harnessTurnLifecycle;
  const workerControlGateway =
    options.workerControlGateway ??
    createDefaultWorkerControlGateway(coreDb, undefined, admitted, undefined, store);
  const readFinal = (lineage: Parameters<typeof getWorkerControlAcceptedFinalStatus>[1]) =>
    readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [lineage]);
  const steerCalls: import('../runtime/nanohost-harness.js').NanoHostHarnessCommand[] = [];
  const completion = Promise.withResolvers<void>();
  const launched = Promise.withResolvers<void>();
  const observedExecution = Promise.withResolvers<void>();
  type Lineage = Parameters<typeof workerControlGateway.recordFinalStatus>[0]['lineage'];
  type Gate = ReturnType<typeof Promise.withResolvers<void>>;
  const executions = new Map<
    string,
    {
      completion: Gate;
      launched: Gate;
      observed: Gate;
      execution?: Promise<void>;
      input: string;
      context?: Parameters<TurnExecutor['startTurn']>[3];
      ownerStore?: FsStore;
      lineage?: Lineage;
      workerControlToken?: string;
      events: unknown[];
      settled: boolean;
      executionSettled: Gate;
      started: boolean;
      acceptedStart?: boolean;
      reportFinal?: (interrupted: boolean) => Promise<void>;
      reported?: boolean;
      failure?: unknown;
      interrupt?: Promise<void>;
      delivery?: Promise<void>;
    }
  >();
  /** Keeps separate ephemeral gates for the exact Turn that its real admission will execute. */
  const executionFor = (turnId: string) => {
    if (stopped) throw new Error('Native peer is stopped.');
    let turn = executions.get(turnId);
    if (!turn) {
      store.getTurnById(turnId);
      turn = {
        completion: executions.size ? Promise.withResolvers<void>() : completion,
        launched: executions.size ? Promise.withResolvers<void>() : launched,
        observed: executions.size ? Promise.withResolvers<void>() : observedExecution,
        input: '',
        events: [],
        settled: false,
        executionSettled: Promise.withResolvers<void>(),
        started: false,
      };
      void turn.launched.promise.catch(() => undefined);
      // A refused materialization rejects this gate after the caller has moved on.
      void turn.observed.promise.catch(() => undefined);
      executions.set(turnId, turn);
    }
    return turn;
  };
  let stopped = false;
  let restored = false;
  let peerFailure: unknown;
  // The outside peer retains accepted facts across sequential stopped Core controllers.
  const { bindings, transcripts, effects, peerFaults } = outside;
  const detachedWriters = new Map<string, WorkerStorageBinding>();
  const journalRefs = new Map<string, ExecutionJournalRef>();
  const writeIntent = store.writeWorkspaceExecutionJournalIntent.bind(store);
  const journalObservation = vi
    .spyOn(store, 'writeWorkspaceExecutionJournalIntent')
    .mockImplementation(async (...args) => {
      const invocation = await writeIntent(...args);
      journalRefs.set(args[1].execution.workId, invocation.ref.execution);
      return invocation;
    });
  void launched.promise.catch(() => undefined);
  const unsupported = () => Promise.reject(new Error('Native peer operation is not admitted.'));
  const peerEffect = async (
    requestOrConnection: object,
    carried?: NanoHostSessionEffectRequest
  ): Promise<unknown> => {
    if (stopped) throw new Error('Native peer is stopped.');
    const request = carried ?? (requestOrConnection as NanoHostSessionEffectRequest);
    if (
      !options.actualWorker &&
      request.cleanupCarriage &&
      (request.kind === 'bridge.close' || request.kind === 'sandbox.delete')
    ) {
      if (!request.requestId) throw new Error('Claimed cleanup has no original command ID.');
      request.cleanupCarriage.admit({ kind: request.kind, requestId: request.requestId });
    }
    effects.push(request);
    if (options.actualWorker) {
      const result = await options.actualWorker.effect(request);
      // Command polling needs the Core-selected bridge locator, even when
      // a real component owns connection establishment and its result.
      if (request.kind === 'bridge.open') {
        const ref = request.input.sandboxIntegrationBindingRef;
        if (typeof ref !== 'string' || !ref)
          throw new Error('Actual bridge lacks its Core-selected Integration binding.');
        outside.integrationBindingRef = ref;
        available.resolve();
      } else if (request.kind === 'bridge.close' || request.kind === 'sandbox.delete') {
        outside.integrationBindingRef = undefined;
      }
      return result;
    }
    if (request.kind === 'storage.inspect' && options.inspectStorage)
      return options.inspectStorage(request);
    const retirementInspection = (
      request as NanoHostSessionEffectRequest & {
        readonly retirementInspection?: import('../storage/nanohost-transport-owner.js').RetirementInspectionIntent;
      }
    ).retirementInspection;
    if (request.kind === 'storage.inspect' && retirementInspection) {
      const inspection = retirementInspection;
      const binding = detachedWriters.get(inspection.incarnationId);
      if (!binding) throw new Error('The Host has no detached writer for this inspection.');
      return withStockNanoHostStopPeer(coreDb, inspection.target, async (dispatch, connection) => {
        const controller = new AbortController();
        const requestId = request.requestId!;
        const result = dispatch.objectExchange.runStorageObject({
          operation: 'storage.inspect',
          objectId: requestId,
          spec: {
            operation: 'inspect',
            storageRef: String(request.input.storageRef),
            attachmentGeneration: Number(request.input.attachmentGeneration),
          },
          retirementInspection: inspection,
          signal: controller.signal,
        });
        void result.catch(() => undefined);
        const exchangePath = '/api/nanohost/transport/objects/exchange';
        let seq =
          nextStockExchangeSeq(coreDb, {
            targetId: inspection.target.targetId,
            physicalEpoch: inspection.target.physicalEpoch,
            connectionGeneration: inspection.target.connectionGeneration,
          }) - 1;
        let lastDesired: HostDesiredSet | null = null;
        try {
          await vi.waitFor(async () => {
            seq += 1;
            const sync1 = await postStockNanoHost(connection, exchangePath, {
              schemaVersion: 1,
              session: {
                physicalEpoch: inspection.target.physicalEpoch,
                connectionGeneration: inspection.target.connectionGeneration,
                receiptStoreId: inspection.target.receiptStoreId,
              },
              seq,
              appliedRevision: 0,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [],
            });
            expect(sync1.status, sync1.body).toBe(200);
            const desired = JSON.parse(sync1.body) as HostDesiredSet;
            lastDesired = desired;
            const entry = desired.objects.find(
              (item) => item.id === requestId && item.kind === 'storage'
            );
            expect(entry).toMatchObject({
              id: requestId,
              kind: 'storage',
              want: 'run',
              spec: {
                operation: 'inspect',
                ...request.input,
              },
            });
          });
          seq += 1;
          const reported: HostObjectStatus[] = [
            {
              id: requestId,
              kind: 'storage',
              phase: 'succeeded',
              attempt: 1,
              result: stockReleasedWriterInspection(request, binding),
            },
          ];
          for (const obj of lastDesired!.objects) {
            if (obj.want !== 'forget' && obj.id !== requestId) {
              reported.push({
                id: obj.id,
                kind: obj.kind,
                phase: 'queued',
                waitsFor: [],
              });
            }
          }
          const sync2 = await postStockNanoHost(connection, exchangePath, {
            schemaVersion: 1,
            session: {
              physicalEpoch: inspection.target.physicalEpoch,
              connectionGeneration: inspection.target.connectionGeneration,
              receiptStoreId: inspection.target.receiptStoreId,
            },
            seq,
            appliedRevision: lastDesired!.revision,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: reported,
          });
          expect(sync2.status, sync2.body).toBe(200);
          return await result;
        } finally {
          controller.abort();
          await result.catch(() => undefined);
        }
      });
    }
    if (request.kind === 'image.acquire') return { digest: request.input.imageReference };
    if (request.kind === 'image.inspect')
      return {
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        digest: request.input.imageDigest,
        environmentDefaults: {
          defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
          values: {},
        },
        platform: { architecture: 'amd64', os: 'linux' },
        storageLayout: {
          family: 'openkit-worker',
          gid: 1000,
          uid: 1000,
          version: '1',
          workingDirectory: '/tmp/openkit-bootstrap',
          targets: ['/openkit/threads', '/sandbox', '/workspace'].map((target) => ({ target })),
        },
      };
    if (request.kind === 'sandbox.create') {
      const target = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
        targetId: runtimeTarget.targetId,
      });
      if (!target?.physicalEpoch) throw new Error('Native Create fixture lacks readiness.');
      return stockCreateReceipt(request.input, target.physicalEpoch).consumer;
    }
    if (request.kind === 'bridge.open') {
      const ref = request.input.sandboxIntegrationBindingRef;
      if (typeof ref !== 'string' || !ref)
        throw new Error('Native bridge request lacks its actual Integration binding.');
      outside.integrationBindingRef = ref;
      return { accepted: true, integrationReady: true, state: 'open' };
    }
    if (request.kind === 'reference.import')
      return {
        state: 'imported',
        reference: `sandbox://${request.input.sandboxId}/${request.input.slot}/${request.input.relativePath}`,
        byteLength: request.input.byteLength,
        ...(request.input.slot === 'runtime-credential' ||
        request.input.slot === 'runtime-credential-replace'
          ? {
              credentialProtection: {
                ephemeral: true,
                outsideRetainedStorage: true,
                excludedFromCapture: true,
                excludedFromExport: true,
              },
            }
          : {}),
      };
    if (request.kind === 'workspace.collect')
      return request.input.mode === 'baseline'
        ? {
            requestId: request.requestId,
            outcome: 'baseline',
            head: {
              tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
              manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
            },
          }
        : { requestId: request.requestId, outcome: 'no_new_head', unstable: false };
    if (request.kind === 'file.export') {
      const transcript = [...transcripts.values()].find(
        (candidate) => candidate.lineage.packageSnapshotId === request.input.packageSnapshotId
      );
      if (!transcript) throw new Error('Native trial has no submitted Turn.');
      const { lineage: nativeLineage, events: nativeEvents, input: nativeInput } = transcript;
      if (peerFaults.failFileExport && (await readFinal(nativeLineage))?.status === 'failed') {
        peerFaults.failedExportPaths.push(String(request.input.relativePath));
        throw new Error('Controlled required native export loss.');
      }
      const relativePath = String(request.input.relativePath);
      const records = relativePath.endsWith('/events.jsonl')
        ? nativeEvents
        : relativePath.endsWith('/items.jsonl')
          ? [
              {
                schemaVersion: 1,
                kind: 'item',
                sequence: 1,
                lineage: nativeLineage,
                item: { type: 'assistant-message', status: 'completed', text: nativeInput },
              },
            ]
          : undefined;
      if (!records) throw new Error('Unexpected native trial export.');
      const bytes = Buffer.from(`${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
      const stagingPath = join(mkdtempSync(join(coreDb.dataRoot, 'peer-')), 'capture');
      fs.writeFileSync(stagingPath, bytes);
      return {
        stagingPath,
        byteLength: bytes.length,
        sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      };
    }
    if (request.kind === 'bridge.close' || request.kind === 'sandbox.delete') {
      if (request.kind === 'sandbox.delete' && peerFaults.failSandboxDelete)
        throw new Error('Controlled native Sandbox deletion result loss.');
      if (request.kind === 'sandbox.delete')
        for (const harness of bindings.values())
          for (const binding of harness.values()) binding.state = 'closed';
      const incarnationId = request.input.incarnationId;
      const writer =
        request.kind === 'sandbox.delete' && typeof incarnationId === 'string'
          ? await (async () => {
              const records = await readAdmittedNanoHostNamed(
                coreDb,
                'nanohost.sandbox-runtime-records',
                { targetId: runtimeTarget.targetId }
              );
              const row = records.find((item) => item.incarnationId === incarnationId);
              return row
                ? readAdmittedNanoHostNamed(coreDb, 'nanohost.sandbox-storage', [
                    row.sandboxBindingRef,
                  ])
                : undefined;
            })()
          : undefined;
      if (writer && typeof incarnationId === 'string') detachedWriters.set(incarnationId, writer);
      outside.integrationBindingRef = undefined;
      return request.kind === 'sandbox.delete'
        ? {
            state: 'deleted',
            sandboxId: request.input.sandboxId,
            incarnationId: request.input.incarnationId,
            proofKind: 'exact',
            originPhysicalEpoch: runtimeTarget.physicalEpoch,
            observingPhysicalEpoch: runtimeTarget.physicalEpoch,
            ...(writer
              ? {
                  writerObservation: {
                    state: 'detached',
                    storageRef: writer.storageRef,
                    scopeDigest: writer.scopeDigest,
                    attachmentGeneration: writer.attachmentGeneration,
                  },
                }
              : {}),
          }
        : { state: 'closed' };
    }
    throw new Error(`Unexpected native Mode trial effect: ${request.kind}`);
  };
  if (
    options.shareDesiredLifecycle &&
    (!runtimeTarget.physicalEpoch || !runtimeTarget.receiptStoreId)
  ) {
    throw new Error(
      'Shared NanoHost lifecycle requires the admitted target epoch and receipt store.'
    );
  }
  const useSharedDesiredLifecycle =
    options.shareDesiredLifecycle ??
    (!wireCreate && Boolean(runtimeTarget.physicalEpoch && runtimeTarget.receiptStoreId));
  const peerObjectExchange = createModeledNanoHostObjectExchange({
    effect: (request) => peerEffect(request),
    ...(useSharedDesiredLifecycle && runtimeTarget.physicalEpoch && runtimeTarget.receiptStoreId
      ? {
          sharedLifecycle: {
            ...(options.readIdlePeer
              ? { readConnectionId: () => options.readIdlePeer!().connectionId }
              : {}),
            coreDb,
            storage: admitted.value,
            targetId: runtimeTarget.targetId,
            identityId: runtimeTarget.identityId,
            deploymentId: runtimeTarget.deploymentId,
            physicalEpoch: runtimeTarget.physicalEpoch,
            connectionGeneration: runtimeTarget.connectionGeneration,
            receiptStoreId: runtimeTarget.receiptStoreId,
          },
        }
      : {}),
    ...(wireCreate && stockCreatePeer
      ? {
          startSandbox: async (request) => {
            if (stopped) throw new Error('Native peer is stopped.');
            effects.push({
              kind: 'sandbox.create',
              requestId: request.spec.createRequestId,
              input: request.spec.createInput ?? {
                incarnationId: request.spec.incarnationId,
                sandboxId: request.spec.sandboxId,
                leaseId: request.spec.leaseId,
                imageDigest: request.spec.imageDigest,
                policyIntent: request.spec.policyIntent,
                storage: request.spec.storage,
              },
              ...(request.signal ? { signal: request.signal } : {}),
            });
            const controller = new AbortController();
            const signal = request.signal
              ? AbortSignal.any([request.signal, controller.signal])
              : controller.signal;
            const calls = stockCreatePeer.providerCreateCalls();
            const draining = wireCreate.dispatch.objectExchange.startSandboxObject({
              ...request,
              signal,
            });
            void draining.catch(() => undefined);
            try {
              // The peer starts only once the real desired Run is visible.
              await vi.waitFor(async () => {
                if (
                  coreDb.sqlite
                    .prepare('SELECT want FROM host_desired_objects WHERE object_id = ?')
                    .pluck()
                    .get(request.spec.incarnationId) !== 'run'
                )
                  throw new Error('Desired sandbox Run not persisted yet.');
              });
              let reply = await stockCreatePeer.create();
              if (stockCreatePeer.providerCreateCalls() === calls) {
                await vi.waitFor(async () => {
                  reply = await stockCreatePeer.create();
                  if (stockCreatePeer.providerCreateCalls() !== calls + 1) {
                    throw new Error(
                      `Stock Create has not observed desired sandbox yet (${reply.status}).`
                    );
                  }
                });
              }
              if (reply.status !== 200 || stockCreatePeer.providerCreateCalls() !== calls + 1)
                throw new Error(
                  `Stock Create did not deliver and settle the fixture command (${reply.status}).`
                );
              return await draining;
            } finally {
              controller.abort();
              await draining.catch(() => undefined);
            }
          },
        }
      : {}),
  });
  // Only placement effects are modeled. Supplied private routing and physical checks remain real.
  const peerDispatch: NanoHostSessionDispatch = {
    objectExchange: peerObjectExchange,
    route: options.actualWorker?.route ?? unsupported,
  };
  const baseSessionDispatch: NanoHostSessionDispatch = wireCreate
    ? {
        ...wireCreate.dispatch,
        objectExchange: peerDispatch.objectExchange,
      }
    : peerDispatch;
  const wiredDispatch = withStockIdleDeleteReception(
    coreDb,
    baseSessionDispatch,
    options.readIdlePeer
  );
  const sessionDispatch: NanoHostSessionDispatch = options.wrapObjectExchange
    ? {
        ...wiredDispatch,
        objectExchange: options.wrapObjectExchange(wiredDispatch.objectExchange),
      }
    : wiredDispatch;
  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: options.releaseIdentity ?? TEST_WORKER_RELEASE_IDENTITY,
    coreDb,
    store,
    fileAdmission,
    workerControlGateway,
    ...(options.goalTaskPolicy ? { goalTaskPolicy: options.goalTaskPolicy } : {}),
    ...(options.policyInterception ? { policyInterception: options.policyInterception } : {}),
    ...(options.vaultBackend ? { vaultBackend: options.vaultBackend } : {}),
    env: {},
    readRuntimeConfig: readFixtureRuntimeConfig,
    nanoHostSessionDispatch: sessionDispatch,
    nanoHostRecovery: {
      owner: { state: 'ready', value: owner },
      admitSubmission: owner.firstSubmission,
      harnessTurnLifecycle: harnessWriter,
      // Same idle Sandbox join as the App (`app.ts`); without it the runtime posts the idle drain
      // to the retired Core writer.
      idleSandbox: {
        writeIdleHarnessDrain: (input, authority) => owner.writeIdleHarnessDrain(input, authority),
        releaseStorage: options.beforeIdleStorageRelease
          ? (input) => {
              options.beforeIdleStorageRelease!();
              return owner.releaseIdleSandboxStorage(input);
            }
          : owner.releaseIdleSandboxStorage,
      },
      releaseTerminalScopes: options.beforeTerminalScopeRelease
        ? async (attemptId, fenceRef, mode, releaseOptions) => {
            await options.beforeTerminalScopeRelease!(attemptId, fenceRef);
            await owner.releaseTerminalScopes(attemptId, fenceRef, mode, releaseOptions);
          }
        : owner.releaseTerminalScopes,
      writeStorageAttachment: options.afterStorageReservation
        ? async (command, authority) => {
            const result = await owner.writeStorageAttachment(command, authority);
            if (command.kind === 'create-and-reserve' || command.kind === 'reserve-existing') {
              options.afterStorageReservation!(command.sandboxAllocation.createRequestId);
            }
            return result;
          }
        : owner.writeStorageAttachment,
      commitCloseout: owner.classifyRecovery,
    },
  });
  const executionBackend = runtime.turnExecutor.executionBackend;
  if (!executionBackend) throw new Error('Native admission fixture requires its actual backend.');
  const release = executionBackend.release.bind(executionBackend);
  const executor = Object.assign(runtime.turnExecutor, {
    completion,
    launched,
    finished: { promise: observedExecution.promise.catch(() => undefined) },
    checkpointAtLaunch: null as ReturnType<typeof getWorkerCheckpoint>,
    execution: observedExecution.promise,
    failCloseout: false,
    nativeLineage: null as Lineage | null,
    releaseResults: [] as Awaited<ReturnType<typeof release>>[],
    launches: 0,
    capabilityToken: '',
    inputs: [] as string[],
  });
  const releaseSpy = vi.spyOn(executionBackend, 'release').mockImplementation(async (...args) => {
    const result = await release(...args);
    executor.releaseResults.push(result);
    if (executor.failCloseout && result.state === 'released' && result.fenceRef)
      throw new Error('Controlled release response loss.');
    return result;
  });
  const start = executor.startTurn.bind(executor);
  const startObservation = vi
    .spyOn(executor, 'startTurn')
    .mockImplementation(async (ownerStore, turnId, input, context) => {
      if (stopped || peerFailure) throw peerFailure ?? new Error('Native peer is stopped.');
      const turn = executionFor(turnId);
      const previous = turn.context?.attemptId;
      const refused =
        turn.settled &&
        !turn.lineage &&
        previous &&
        context?.attemptId &&
        previous !== context.attemptId &&
        attempts.isSchedulerExecutionBusyRefusal(
          attempts.requireSchedulerExecutionAttempt(coreDb, previous)
        );
      if (turn.started && !refused)
        throw new Error('Native peer already observed this Turn execution.');
      Object.assign(turn, { ownerStore, input, context, started: true, settled: false });
      executor.launches += 1;
      executor.inputs.push(input);
      const execution = start(ownerStore, turnId, input, context).finally(() => {
        turn.settled = true;
        turn.executionSettled.resolve();
      });
      void execution.catch((error: unknown) => {
        if (error instanceof WorkerGovernanceCapacityUnavailableError && !turn.lineage) return;
        turn.observed.resolve(joined);
        turn.launched.reject(error);
        turn.completion.resolve();
      });
      const joined = execution.finally(async () => {
        await turn.delivery;
        await turn.interrupt;
        if (turn.failure) throw turn.failure;
      });
      turn.execution = joined;
      await joined;
    });
  /** Retains the first peer fault and requests the existing interrupt owner after accepted launch. */
  const failTurn = (turn: ReturnType<typeof executionFor>, error: unknown) => {
    turn.failure ??= error;
    turn.launched.reject(turn.failure);
    if (stopped || turn.settled || !turn.acceptedStart || !turn.lineage) return;
    const lineage = turn.lineage;
    // A not-ready admitted read stays on `turn.failure`, which the turn join already throws.
    turn.interrupt ??= readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [lineage]).then(
      (recorded) => {
        if (recorded || stopped || turn.settled) return;
        return executor.interruptTurn(turn.ownerStore!, lineage.turnId).catch(() => undefined);
      },
      (readError: unknown) => {
        if (
          readError instanceof Error &&
          turn.failure !== undefined &&
          turn.failure !== readError &&
          readError.cause === undefined
        ) {
          readError.cause = turn.failure;
        }
        turn.failure = readError;
      }
    );
  };
  // Owner ACKs only wake the peer; native dispatch still selects and validates every command.
  let available = Promise.withResolvers<void>();
  const adoptionCarriages: {
    harnessInstanceId: string;
    operationId: string;
    sequence: number;
    firstStatus: number;
    repeatStatus?: number;
    resultStatus?: number;
  }[] = [];
  // Snapshot the callable, not a mutable spy object left by an overlapping peer.
  const queueOwner = harnessOwner.queueNanoHostHarnessOperation;
  const resultOwner = harnessOwner.acknowledgeNanoHostHarnessResult;
  const queueOperation: typeof queueOwner | undefined = vi.isMockFunction(queueOwner)
    ? queueOwner.getMockImplementation()
    : queueOwner;
  const acknowledgeResult: typeof resultOwner | undefined = vi.isMockFunction(resultOwner)
    ? resultOwner.getMockImplementation()
    : resultOwner;
  if (!queueOperation || !acknowledgeResult)
    throw new Error('Native peer observation requires the real owner pass-through.');
  const observeQueue = async (
    ...args: Parameters<typeof harnessOwner.queueNanoHostHarnessOperation>
  ) => {
    if (!stopped && args[0] === coreDb && args[1].operation === 'turn.interrupt')
      await options.beforeStaleInterruptPoll?.();
    const sequence = await queueOperation(...args);
    if (!stopped && args[0] === coreDb) await options.afterHarnessQueue?.(args[1].prepared.command);
    if (
      !stopped &&
      args[0] === coreDb &&
      options.adoptionPoll &&
      args[1].operation === 'session.inspect'
    ) {
      const command = args[1].prepared.command;
      const body = HarnessCommandBodySchemas['session.inspect'].parse(command.body);
      if (body.adoption) {
        const { roster } = body.adoption;
        const resident = bindings.get(command.harnessInstanceId)?.get(body.launchId);
        if (
          !resident ||
          !['open', 'completed'].includes(resident.state) ||
          !resident.nativeHandleReady
        )
          throw new Error('The original Harness peer has no live idle session to inspect.');
        const records = await readAdmittedNanoHostNamed(
          coreDb,
          'nanohost.sandbox-runtime-records',
          {
            targetId: runtimeTarget.targetId,
          }
        );
        let census: Awaited<
          ReturnType<typeof readAdmittedNanoHostNamed<`nanohost.prebind-census`>>
        > = null;
        for (const row of records) {
          const handles = await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [
            row.sandboxBindingRef,
          ]);
          const listed = handles.some(
            (handle) => handle.harnessInstanceId === command.harnessInstanceId
          );
          const candidate = await readAdmittedNanoHostNamed(coreDb, 'nanohost.prebind-census', [
            { sandboxBindingRef: row.sandboxBindingRef },
          ]);
          const inRoster =
            candidate?.rows.some(
              (entry) => entry.harnessInstanceId === command.harnessInstanceId
            ) ?? false;
          if (listed || inRoster) {
            census = candidate;
            break;
          }
        }
        if (!census?.target?.physicalEpoch || !census.binding)
          throw new Error('The original Harness peer has no current Host and writer.');
        const sandbox = {
          incarnationId: census.sandbox.sandboxRuntimeId,
          integrationRef: census.sandbox.sandboxIntegrationBindingRef,
          bindingRef: census.sandbox.sandboxBindingRef,
        };
        const target = census.target;
        const storage = census.binding;
        const releaseIdentity = options.releaseIdentity ?? TEST_WORKER_RELEASE_IDENTITY;
        const headers = {
          'x-openkit-integration-binding': sandbox.integrationRef,
          'x-openkit-sandbox-binding': sandbox.bindingRef,
        };
        const extra = { harnessInstanceId: 'unlisted-harness', nextSequence: 1 };
        const path = '/worker-control/harness/poll';
        await withStockNanoHostStopPeer(
          coreDb,
          { ...target, physicalEpoch: target.physicalEpoch },
          async (_dispatch, client) => {
            const firstMismatch = options.adoptionPoll === 'first-mismatch';
            const poll = { schemaVersion: 2, releaseIdentity, harnesses: roster };
            const first = await postStockNanoHost(
              client,
              path,
              {
                ...poll,
                harnesses: firstMismatch ? [...roster, extra] : roster,
              },
              headers
            );
            expect(first.status, first.body).toBe(firstMismatch ? 204 : 200);
            options.observeAdoptionFirstPoll?.(first);
            const proof = {
              harnessInstanceId: command.harnessInstanceId,
              operationId: command.operationId,
              sequence: command.sequence,
              firstStatus: first.status,
            };
            if (firstMismatch) {
              adoptionCarriages.push(proof);
              return;
            }
            expect(JSON.parse(first.body)).toEqual(command);
            let repeatStatus: number | undefined;
            if (options.adoptionPoll === 'repeat-mismatch') {
              const repeated = await postStockNanoHost(
                client,
                path,
                {
                  ...poll,
                  harnesses: [...roster, extra],
                },
                headers
              );
              expect(repeated).toEqual(first);
              repeatStatus = repeated.status;
            }
            const receipt = await postStockNanoHost(
              client,
              '/worker-control/harness/result',
              {
                schemaVersion: 2,
                harnessInstanceId: command.harnessInstanceId,
                operationId: command.operationId,
                sequence: command.sequence,
                disposition: 'succeeded',
                body: {
                  state: 'open',
                  cleanupState: 'clean',
                  childState: 'running',
                  nativeHandleState: 'ready',
                  nativeHandleDigest: 'a'.repeat(64),
                },
              },
              headers
            );
            expect(receipt.status, receipt.body).toBe(204);
            adoptionCarriages.push({
              ...proof,
              ...(repeatStatus ? { repeatStatus } : {}),
              resultStatus: receipt.status,
            });
            await options.afterAdoptionReceipt?.();
          },
          {
            releaseIdentity,
            sandboxId: sandbox.incarnationId,
            liveMounts: [storage.storageRef],
            slotCount: target.slotCount,
            nativeHarnessLifecycle: harnessWriter,
            harnessCommandDispatched: runtime.acceptNanoHostHarnessCommand,
            harnessResultSettled: runtime.acceptNanoHostHarnessResult,
            harnessCommandDeliveryFailed: runtime.failNanoHostHarnessDelivery,
          }
        );
        return sequence;
      }
    }
    if (!stopped && args[0] === coreDb) available.resolve();
    return sequence;
  };
  const observeConsumption = async (
    ...args: Parameters<typeof harnessOwner.acknowledgeNanoHostHarnessResult>
  ) => {
    const result = await acknowledgeResult(...args);
    if (!stopped && args[0] === coreDb) available.resolve();
    return result;
  };
  const queueObservation = vi
    .spyOn(harnessOwner, 'queueNanoHostHarnessOperation')
    .mockImplementation(observeQueue);
  const consumptionObservation = vi
    .spyOn(harnessOwner, 'acknowledgeNanoHostHarnessResult')
    .mockImplementation(observeConsumption);
  let wakeObservationsRestored = false;
  const restoreWakeObservations = () => {
    if (wakeObservationsRestored) return;
    wakeObservationsRestored = true;
    // A late predecessor must not uninstall a successor's wake observations.
    if (queueObservation.getMockImplementation() === observeQueue) queueObservation.mockRestore();
    if (consumptionObservation.getMockImplementation() === observeConsumption)
      consumptionObservation.mockRestore();
  };
  // Subscribe before the first drain, including eligible work committed by an earlier controller.
  available.resolve();
  const peer = (async () => {
    while (!stopped) {
      await available.promise;
      // A publication during this drain must remain latched for the next one.
      available = Promise.withResolvers<void>();
      for (const integrationRef of outside.integrationBindingRef
        ? [outside.integrationBindingRef]
        : []) {
        while (!stopped) {
          const command = await harnessWriter.dispatch({
            sandboxIntegrationBindingRef: integrationRef,
          });
          if (!command) break;
          let commandSettled = false;
          let turn: ReturnType<typeof executionFor> | undefined;
          try {
            const wire = await runtime.acceptNanoHostHarnessCommand(command);
            if (!wire) {
              commandSettled = true;
              continue;
            }
            const launchId = command.body.launchId;
            if (typeof launchId !== 'string') throw new Error('Native command lacks Session.');
            if (options.actualWorker) {
              turn = executions.get(String(command.body.turnId));
              const result = await options.actualWorker.handle(wire, integrationRef);
              const completedAt = new Date().toISOString();
              const settlement = await harnessWriter.settle({
                result,
                sandboxIntegrationBindingRef: integrationRef,
                timestamp: completedAt,
              });
              commandSettled = true;
              await runtime.acceptNanoHostHarnessResult(
                result,
                settlement === 'settled'
                  ? { disposition: 'settled', completedAt }
                  : { disposition: 'replayed' }
              );
              if (command.operation === 'turn.start' && result.disposition === 'succeeded') {
                if (!turn?.started || !turn.ownerStore || turn.acceptedStart)
                  throw new Error('Actual Worker start lacks its unique entered Core execution.');
                const product = turn.ownerStore.getTurnById(String(command.body.turnId));
                turn.lineage = {
                  launchId,
                  packageSnapshotId: String(command.body.packageSnapshotId),
                  requestId: turn.context?.requestId ?? null,
                  workspaceId: workspaceIdForOwner(product.owner),
                  threadId: product.threadId,
                  turnId: product.id,
                };
                turn.acceptedStart = true;
                executor.nativeLineage = turn.lineage;
                executor.capabilityToken = String(wire.body.capabilityToken);
                if (typeof wire.body.workerControlToken === 'string')
                  turn.workerControlToken = wire.body.workerControlToken;
                turn.observed.resolve(turn.execution!);
                turn.launched.resolve();
              }
              // Actual Worker control publishes its terminal. Do not synthesize
              // ready handles, success, final status, receipts or transcripts.
              continue;
            }
            let harness = bindings.get(command.harnessInstanceId);
            if (!harness) {
              harness = new Map();
              bindings.set(command.harnessInstanceId, harness);
            }
            let binding = harness.get(launchId);
            if (!binding && command.operation === 'session.open') {
              binding = { state: 'new', turnId: null, nativeHandleReady: false };
              harness.set(launchId, binding);
            }
            if (!binding) throw new Error('Native command lacks its opened Session.');
            turn = executions.get(String(command.body.turnId ?? binding.turnId));
            const ready = { nativeHandleState: 'ready', nativeHandleDigest: 'a'.repeat(64) };
            const pendingHandle = { nativeHandleState: 'pending', nativeHandleDigest: null };
            const resume = wire.body.resume;
            if (
              command.operation === 'session.open' &&
              resume != null &&
              (typeof resume !== 'object' ||
                !('digest' in resume) ||
                resume.digest !== ready.nativeHandleDigest)
            )
              throw new Error('Native peer does not have the requested conversation.');
            const operations: Record<string, [string[], string, Record<string, unknown>]> = {
              'session.open': [
                ['new'],
                'open',
                {
                  state: 'open',
                  maxActiveTurns: command.body.maxActiveTurns,
                  ...(resume == null || options.resumeEvidence === 'missing'
                    ? pendingHandle
                    : options.resumeEvidence === 'different'
                      ? { ...ready, nativeHandleDigest: 'e'.repeat(64) }
                      : ready),
                  ...(options.workspaceGitBaseline
                    ? { workspaceGitBaseline: options.workspaceGitBaseline }
                    : {}),
                },
              ],
              'turn.start': [
                ['open', 'completed'],
                'running',
                { state: 'started', ...(binding.nativeHandleReady ? ready : pendingHandle) },
              ],
              'turn.steer': [
                ['running'],
                'running',
                {
                  state: 'accepted',
                  turnId: command.body.turnId,
                  inputItemId: command.body.inputItemId,
                  inputDigest: command.body.inputDigest,
                },
              ],
              'session.inspect': [
                ['open', 'completed'],
                binding.state,
                {
                  state: options.requireTerminalSessionClose?.() ? 'failed' : 'open',
                  childState: options.adoptionPoll ? 'running' : 'absent',
                  cleanupState: 'clean',
                  ...ready,
                },
              ],
              'session.close': [
                ['open', 'completed'],
                'closed',
                { state: 'closed', privateState: 'absent', childState: 'absent' },
              ],
              'turn.interrupt': [['running'], 'running', { state: 'interrupted' }],
            };
            const [required, next, body] = operations[command.operation] ?? [];
            if (!body || !required!.includes(binding.state))
              throw new Error(`Native peer state does not admit ${command.operation}.`);
            if (command.operation === 'turn.steer') {
              if (
                !turn?.lineage ||
                binding.turnId !== command.body.turnId ||
                typeof wire.body.input !== 'string' ||
                createHash('sha256').update(wire.body.input).digest('hex') !==
                  command.body.inputDigest
              )
                throw new Error('Native steer lacks exact active work and original text.');
              steerCalls.push(wire);
            }
            if (command.operation === 'turn.start') {
              const turnId = command.body.turnId;
              if (turn?.acceptedStart || transcripts.has(String(turnId)))
                throw new Error('Native peer refuses Turn replay.');
              if (typeof turnId !== 'string' || !turn?.started || !turn.ownerStore)
                throw new Error('Native command lacks its actual Turn execution.');
              const product = turn.ownerStore.getTurnById(turnId);
              const nativeLineage: Lineage = {
                launchId,
                packageSnapshotId: String(command.body.packageSnapshotId),
                requestId: turn.context?.requestId ?? null,
                workspaceId: workspaceIdForOwner(product.owner),
                threadId: product.threadId,
                turnId,
              };
              turn.lineage = nativeLineage;
              binding.turnId = turnId;
              const db = openWorkspaceDb(coreDb.dataRoot, nativeLineage.workspaceId);
              let batchInput: string | undefined;
              const submissionId = sha256Hex(String(wire.body.leaseId));
              try {
                const pkg = requireAgentEnvironmentPackageSnapshot(
                  db,
                  db.workspaceId,
                  nativeLineage.packageSnapshotId
                ).snapshot;
                const extension = pkg.extensions?.openkit;
                const rendered = isRecord(extension) && extension.turnInput;
                if (
                  typeof rendered === 'string' &&
                  rendered.endsWith(`OpenKit submission ${submissionId}`)
                )
                  batchInput = rendered;
                const checkpoint = getWorkerCheckpoint(
                  db,
                  db.workspaceId,
                  product.threadId,
                  turnId
                );
                executor.checkpointAtLaunch = checkpoint;
                const ref = journalRefs.get(turnId);
                if (!ref) throw new Error('Native launch lacks its acknowledged journal.');
                const reader = createExecutionStepJournalReader(db, ref.owner);
                const root = await reader.readExecution(ref);
                if (stopped) return;
                expect(root).toMatchObject({ phase: 'open', workId: turnId });
                const open = await Promise.all(
                  root.openSteps.map((step) => reader.readInvocation(step))
                );
                if (stopped) return;
                const ended = await reader.readEndedSteps(ref);
                if (stopped) return;
                expect([...open, ...ended].map((step) => step.control.kind)).toEqual(
                  expect.arrayContaining(['materialize', 'terminal-publication', 'release'])
                );
              } finally {
                db.sqlite.close();
              }
              const original = turn;
              const originalBinding = binding;
              original.reportFinal = async (interrupted) => {
                if (stopped || original.settled || !original.acceptedStart || original.reported)
                  return;
                original.reported = true;
                const status = interrupted
                  ? 'interrupted'
                  : peerFaults.failedFinal
                    ? 'failed'
                    : 'completed';
                const stopReason = interrupted
                  ? 'aborted'
                  : peerFaults.failedFinal
                    ? 'error'
                    : 'completed';
                // Only the modeled peer's successful processing step consumes its active input.
                if (status === 'completed' && batchInput !== undefined) {
                  const record = {
                    schemaVersion: 1,
                    kind: 'event',
                    lineage: nativeLineage,
                    sequence: original.events.length + 1,
                    event: {
                      type: 'input.consumed',
                      data: { submissionId, inputDigest: sha256Hex(batchInput) },
                    },
                  } as const;
                  const consumed = await workerControlGateway.appendEvent({
                    authorization: `Bearer ${wire.body.workerControlToken}`,
                    lineage: nativeLineage,
                    record,
                  });
                  expect(consumed.accepted).toBe(true);
                  original.events.push(record);
                }
                const data = { status, stopReason, evidenceManifestDigests: {} } as const;
                const sequence = original.events.length + 1;
                original.events.push(terminalEvent({ lineage: nativeLineage, sequence, data }));
                const post = () =>
                  workerControlGateway.recordFinalStatus({
                    authorization: `Bearer ${wire.body.workerControlToken}`,
                    tokenFamily: 'worker-control',
                    lineage: nativeLineage,
                    sequence,
                    ...data,
                  });
                const reply = options.retryAmbiguousFinal
                  ? await post().catch(() => post())
                  : await post();
                expect(reply.accepted).toBe(true);
                originalBinding.state = 'completed';
              };
              original.delivery = original.completion.promise
                .then(() => original.reportFinal!(false))
                .catch((error: unknown) => failTurn(original, error));
            }
            const refusal =
              command.operation === 'turn.interrupt'
                ? options.interruptRefusal
                  ? await options.interruptRefusal(wire)
                  : options.beforeStaleInterruptPoll && 'stale'
                : command.operation === 'session.close'
                  ? peerFaults.closeRefusal
                  : undefined;
            if (!refusal) binding.state = next!;
            const result = {
              schemaVersion: 2 as const,
              harnessInstanceId: command.harnessInstanceId,
              operationId: command.operationId,
              sequence: command.sequence,
              disposition: refusal ? ('refused' as const) : ('succeeded' as const),
              body: refusal ? { reasonCode: refusal } : body,
            };
            const completedAt = new Date().toISOString();
            const settlement = await harnessWriter.settle({
              result,
              sandboxIntegrationBindingRef: integrationRef,
              timestamp: completedAt,
            });
            commandSettled = true;
            await runtime.acceptNanoHostHarnessResult(
              result,
              settlement === 'settled'
                ? { disposition: 'settled', completedAt }
                : { disposition: 'replayed' }
            );
            if (command.operation === 'session.open' || command.operation === 'session.inspect')
              binding.nativeHandleReady = body.nativeHandleState === 'ready';
            if (command.operation === 'turn.start') {
              turn!.acceptedStart = true;
              // Export history retains peer data, without the stopped controller's gates or callbacks.
              transcripts.set(turn!.lineage!.turnId, {
                input: turn!.input,
                events: turn!.events,
                lineage: turn!.lineage!,
              });
              turn!.observed.resolve(turn!.execution!);
              executor.nativeLineage = turn!.lineage!;
              executor.capabilityToken = String(wire.body.capabilityToken);
              if (turn && typeof wire.body.workerControlToken === 'string')
                turn.workerControlToken = wire.body.workerControlToken;
              turn!.launched.resolve();
            } else if (command.operation === 'turn.interrupt') {
              if (!turn?.lineage) throw new Error('Native interrupt lacks its original execution.');
              // Interrupt uses the original launch credential and lineage, never a new final identity.
              await turn.reportFinal!(true);
              turn.completion.resolve();
            }
          } catch (error) {
            if (stopped) return;
            if (turn) failTurn(turn, error);
            if (!commandSettled) {
              await harnessWriter.settle({
                sandboxIntegrationBindingRef: integrationRef,
                result: {
                  schemaVersion: 2,
                  harnessInstanceId: command.harnessInstanceId,
                  operationId: command.operationId,
                  sequence: command.sequence,
                  disposition: 'unknown',
                  body: { reasonCode: 'outcome_unknown' },
                },
                timestamp: new Date().toISOString(),
              });
              runtime.failNanoHostHarnessDelivery(command, error);
            }
          }
        }
      }
    }
  })();
  void peer.catch((error: unknown) => {
    peerFailure ??= error;
    stopped = true;
    restoreWakeObservations();
    for (const turn of executions.values()) {
      turn.failure ??= peerFailure;
      turn.launched.reject(peerFailure);
      turn.completion.resolve();
    }
  });
  return {
    /** Publishes the fixture's current runtime snapshot again, for example after a config change. */
    refreshPolicy: () => publishNativeTaskFixturePolicy(coreDb, readFixtureRuntimeConfig()),
    adoptionCarriages,
    stockCreatePeer,
    outside,
    steerCalls,
    executor,
    effects: effects as readonly NanoHostSessionEffectRequest[],
    fileAdmission,
    peerFaults,
    workerControlGateway,
    runtime,
    sessionDispatch,
    waitForStartup: startup.waitFor,
    executionFor(turnId: string) {
      const turn = executionFor(turnId);
      return {
        completion: turn.completion,
        launched: turn.launched,
        execution: turn.observed.promise,
        executionSettled: turn.executionSettled.promise,
        workerControlToken: turn.workerControlToken,
        launchContext: turn.context,
      };
    },
    /**
     * Joins real native admission after the caller publishes its pending Turn and receipt.
     * @param entry Actual scheduler entry already published through the canonical Store owner.
     * @param input Exact attempt, expected Session and offered Session identity.
     * @returns Acknowledged attempt/package, actual work and explicit completion/cleanup joins.
     */
    async admitTurn(
      entry: ReturnType<typeof createSchedulerAdmissionEntry>,
      input: { attemptId: string; launchId: string; candidateLaunchId: string }
    ) {
      const configuration = options.readRuntimeConfig?.();
      if (!configuration) throw new Error('Native admission requires its runtime configuration.');
      const { workspaceId, threadId, turnId } = entry;
      const turn = executionFor(turnId);
      let selected = entry.queueEntryId;
      const dispatch = runSchedulerDispatchLoop({
        coreDb,
        store,
        turnExecutor: executor,
        executionBackend,
        agentManifests: configuration.agentManifests,
        gatewayConfig: configuration.gatewayConfig,
        providerRegistry: configuration.providerRegistry,
        workspaceConfigs: configuration.workspaceConfigs,
        workspaceMcpServerCatalogs: configuration.workspaceMcpServerCatalogs,
        maxDispatches: 1,
        ...(options.adoptionPoll
          ? {
              onDispatchAttribution: (queueEntryId: string | null) => {
                selected = queueEntryId ?? entry.queueEntryId;
              },
            }
          : {}),
        createAttemptId: () =>
          selected === entry.queueEntryId ? input.attemptId : allocateEntityId('attempt'),
        createLaunchId: () => input.candidateLaunchId,
      });
      const cleanup = async () => {
        turn.completion.resolve();
        await dispatch.catch(() => undefined);
        // Native acceptance owns observed; a refused call still owns its invocation join.
        await turn.execution?.catch(() => undefined);
      };
      try {
        await Promise.race([
          turn.launched.promise,
          dispatch.then((result) => {
            if (!result.startedTurns.length) {
              throw new Error('Native admission returned without its Turn.');
            }
            return turn.launched.promise;
          }),
        ]);
        const attempt = await vi.waitFor(() => {
          const current = attempts.requireSchedulerExecutionAttempt(coreDb, input.attemptId);
          expect(current).toMatchObject({
            workspaceId,
            threadId,
            turnId,
            launchId: input.launchId,
            phase: 'open',
            disposition: 'accepted',
          });
          return current;
        });
        const db = openWorkspaceDb(coreDb.dataRoot, workspaceId);
        try {
          return {
            attempt,
            pkg: requireAgentEnvironmentPackageSnapshot(db, workspaceId, attempt.inputRef!)
              .snapshot,
            execution: turn.observed.promise,
            async complete() {
              turn.completion.resolve();
              await turn.observed.promise;
              return await dispatch;
            },
            cleanup,
          };
        } finally {
          db.sqlite.close();
        }
      } catch (error) {
        await cleanup();
        throw error;
      }
    },
    /** Wakes and joins the stopped peer; repeated old cleanup cannot restore a successor's observers. */
    restore() {
      stopped = true;
      available.resolve();
      if (restored) return peer;
      restored = true;
      restoreWakeObservations();
      startObservation.mockRestore();
      releaseSpy.mockRestore();
      journalObservation.mockRestore();
      startup.restore();
      return peer;
    },
  };
}

type StartupListener = (dataRoot: string, turnId: string) => void;
const startupListeners = new WeakMap<
  typeof workerDelivery.submitWorkerInput,
  Set<StartupListener>
>();

/**
 * Joins the original accepted submission independently of any Pending Request delivery.
 * @param store Store used by the real executor; install before starting its Turns.
 * @returns Exact per-Turn acknowledgement joins and the pass-through observer cleanup.
 */
export function observeNativeTaskStartup(store: FsStore) {
  const acknowledgements = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const acknowledgement = (turnId: string) => {
    let gate = acknowledgements.get(turnId);
    if (!gate) {
      gate = Promise.withResolvers<void>();
      void gate.promise.catch(() => undefined);
      acknowledgements.set(turnId, gate);
    }
    return gate;
  };
  // Vitest shares a single spy across overlapping peers. Only its last listener owns cleanup.
  const owner = workerDelivery.submitWorkerInput;
  const observation = vi.spyOn(workerDelivery, 'submitWorkerInput');
  let listeners = startupListeners.get(observation);
  if (!listeners) {
    const submit: typeof owner | undefined = vi.isMockFunction(owner)
      ? owner.getMockImplementation()
      : owner;
    if (!submit) throw new Error('Startup observation requires the original submission owner.');
    const active = new Set<StartupListener>();
    startupListeners.set(observation, active);
    listeners = active;
    observation.mockImplementation((...args) => {
      const [db, submission] = args;
      const waiting = [...active];
      const result = submit(...args);
      // A refused attempt may be followed by a distinct accepted attempt on this Turn.
      void result.then(
        () => {
          for (const notify of waiting)
            if (active.has(notify)) notify(db.dataRoot, submission.turnId);
        },
        () => undefined
      );
      return result;
    });
  }
  const notify: StartupListener = (dataRoot, turnId) => {
    if (dataRoot === store.getDataRoot()) acknowledgement(turnId).resolve();
  };
  listeners.add(notify);
  return {
    waitFor: (turnId: string) => acknowledgement(turnId).promise,
    restore: () => {
      if (!listeners.delete(notify) || listeners.size > 0) return;
      startupListeners.delete(observation);
      observation.mockRestore();
    },
  };
}

/** Publishes the original human-input command and Turn before fixture admission or AEP creation. This is Core creation evidence, not physical Worker execution proof. */
export async function createNativeCommandTurn(
  store: FsStore,
  source: { readonly requestId: string; readonly agentId: string },
  ...args: Parameters<FsStore['createTurn']>
) {
  const [workspaceId, threadId, input, actor, configVersion, options] = args;
  const triggerActor = ActorRefSchema.parse(actor);
  if (triggerActor.kind !== 'user')
    throw new Error('This fixture owner publishes human input only.');
  const { requestId, agentId } = source;
  const turnId = deriveEntityId('tu', [
    JSON.stringify(triggerActor),
    workspaceId,
    threadId,
    requestId,
    null,
  ]);
  if (options?.turnId && options.turnId !== turnId)
    throw new Error('The fixture Turn must retain its original native command identity.');
  if (options?.commandReceipt)
    throw new Error('The original command owner must create the fixture receipt.');
  const scope = { actorId: triggerActor.id, workspaceId, threadId };
  const turn = await runIdempotentCommand({
    store,
    inflightCommands: new WeakMap(),
    command: 'turn.start',
    requestId,
    scope,
    input: { workspaceId, threadId, requestId, input },
    responseKind: 'turn',
    replay: (record) => store.getTurn(workspaceId, threadId, record.response.id),
    responseId: (created) => created.id,
    execute: (commandReceipt) =>
      store.createTurn(workspaceId, threadId, input, triggerActor, configVersion, {
        ...options,
        turnId,
        agentId,
        triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
        commandReceipt,
      }),
  });
  return { turn, requestId };
}

/** Opens a real Core App + real createNativeTaskAdmissionFixture on a disposable root. */
export async function createS5LiveCoreFixture(
  registerCleanup: (fn: () => Promise<void>) => void,
  seed: string,
  ports: {
    registerMembership(core: ReturnType<typeof createTestCoreDb>): void;
    providerRegistry: NonNullable<NonNullable<Parameters<typeof createApp>[0]>['providerRegistry']>;
  },
  optionsOrFactory:
    | Parameters<typeof createNativeTaskAdmissionFixture>[2]
    | ((
        getPhysicalEpoch: () => Promise<string>
      ) => Parameters<typeof createNativeTaskAdmissionFixture>[2]) = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-s5-${seed}-`));
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  ensureLocalUser(coreDb);
  await seedDemoWorkspace(store, FIXTURE_LOCAL_USER_ID, []);
  ports.registerMembership(coreDb);
  const setup = createTestAgentSetup({ requiredCapabilities: [] });
  await openAdmittedTestNanoHost(coreDb);
  await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
  // Align identityId with targetId ('target_local') because registerNanoHostSessionSemanticRoutes
  // addresses the durable RuntimeTarget row by `nanoHostConfig.identityId`.
  await recordTestNativeRuntimeTarget(coreDb, 'target_local', { identityId: 'target_local' });

  const getPhysicalEpoch = async () => {
    const target = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
      targetId: 'target_local',
    });
    if (!target?.physicalEpoch) {
      throw new Error('Missing admitted RuntimeTarget physicalEpoch.');
    }
    return target.physicalEpoch;
  };
  const options =
    typeof optionsOrFactory === 'function' ? optionsOrFactory(getPhysicalEpoch) : optionsOrFactory;

  const native = await createNativeTaskAdmissionFixture(coreDb, store, options);
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const admittedStorage = currentAdmittedTestNanoHostStorage(coreDb);
  if (!admittedStorage) throw new Error('NanoHost admission unavailable: missing fixture owner.');
  const nanoHostStorage = { state: 'ready' as const, value: admittedStorage };
  const app = createApp({
    coreDb,
    dataRoot,
    store,
    turnExecutor: native.executor,
    fileAdmission,
    localUserId: FIXTURE_LOCAL_USER_ID,
    nanoHostStorage,
    agentManifests: [setup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: ports.providerRegistry,
    openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
  });

  let closed = false;
  registerCleanup(async () => {
    if (!closed) {
      closed = true;
      await native.restore();
      await disposeTestStore(dataRoot, coreDb);
    }
  });

  return {
    app,
    dataRoot,
    setup,
    get coreDb() {
      return coreDb;
    },
    get store() {
      return store;
    },
    get native() {
      return native;
    },
    async startTask(
      requestId: string,
      input: string,
      workspaceId = DEMO_WORKSPACE_ID,
      threadId = DEMO_THREAD_ID,
      workerStorageChoice?: WorkerEnvironmentStorageChoice
    ) {
      const response = await app.request(
        ...operationRequest(
          'task.start',
          { workspaceId, threadId },
          { body: JSON.stringify({ requestId, input, workerStorageChoice }) }
        )
      );
      if (response.status !== 202) {
        throw new Error(`task.start returned ${response.status}: ${await response.text()}`);
      }
      const json = (await response.json()) as { turn: { id: string } };
      return json.turn.id;
    },
    async interruptTurn(
      requestId: string,
      turnId: string,
      workspaceId = DEMO_WORKSPACE_ID,
      threadId = DEMO_THREAD_ID
    ) {
      return app.request(
        ...operationRequest(
          'turn.interrupt',
          { workspaceId, threadId, turnId },
          { body: JSON.stringify({ requestId }) }
        )
      );
    },
    readOpenAttempts() {
      return listOpenSchedulerExecutionAttempts(coreDb);
    },
    readStorageBindings(workspaceId = DEMO_WORKSPACE_ID) {
      return readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-storage-binding', { workspaceId });
    },
    /** Stops the live Core controller (simulating crash) without deleting the data root. */
    async crashCore() {
      await native.restore();
      await shutdownTestStoreWorker();
      closed = true;
    },
  };
}
