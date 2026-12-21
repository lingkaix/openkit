// Contract: docs/core/sandbox.md and docs/core/runtime-model.md: effect dispatch rechecks the
// anchored physical Epoch before contact, qualified replacement epochs re-read storage and honor
// watermark/stale/store/writer-state/replay/pre-witness guards, and exact storage authority
// survives Core restart while failing closed on deleted storage.
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  planSessionWorkspaceMaterialization,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { isRecord } from '@openkit/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  recordAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from '../runtime/aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { nanoHostIncarnationIdFromBackendSessionId } from '../runtime/nanohost-effect-identity.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { recordWorkerBackendSessionMaterializing } from '../runtime/worker-backend-sessions.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import type {
  WorkerGovernanceBackend,
  WorkerGovernanceBackendSessionIdentity,
} from '../runtime/worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from '../runtime/worker-governance-turn-executor.js';
import * as storageOwners from '../runtime/worker-storage-bindings.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-bindings.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  mutateStoppedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readTestEvidence,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironment,
  recordTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTargetFields,
} from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { fixtureSandboxIdentity as nanoHostBackendSessionId } from '../test-support/sandbox-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, openWorkspaceReadDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { readNanoHostPhysicalEpochHistory } from './nanohost-epoch-invalidation.js';
import { readPublishedTurnRun, readThreadResumeProof } from './work-turn-admission-read.js';

interface NanoHostEffectDispatcher extends WorkerGovernanceBackend {
  effect(
    identity: WorkerGovernanceBackendSessionIdentity,
    leaseId: string,
    operation: 'image.inspect',
    input: Readonly<Record<string, unknown>>
  ): Promise<Record<string, unknown>>;
}

function requireNanoHostEffectDispatcher(executionBackend: unknown): NanoHostEffectDispatcher {
  const backend = requireWorkerGovernanceBackend(executionBackend);
  const candidate = backend as Partial<NanoHostEffectDispatcher>;
  if (typeof candidate.effect !== 'function') {
    throw new Error('Expected NanoHost effect dispatcher on executionBackend.');
  }
  return backend as NanoHostEffectDispatcher;
}

type FactoryOutside = NonNullable<Parameters<typeof createNativeTaskAdmissionFixture>[3]>;

type OrdinaryProofTemplate = {
  root: string;
  first: {
    entry: Awaited<ReturnType<typeof createTestQueueEntry>>;
    attemptId: string;
    launchId: string;
  };
  packageSnapshotId: string;
  effects: NanoHostSessionEffectRequest[];
};

const extraCheckpointRoots: string[] = [];
let ordinaryProofTemplate: OrdinaryProofTemplate | undefined;

function requireOrdinaryProof(): OrdinaryProofTemplate {
  if (!ordinaryProofTemplate) throw new Error('Ordinary proof checkpoint is absent.');
  return ordinaryProofTemplate;
}

function cloneFactoryDataRoot(source: string): string {
  const dest = mkdtempSync(join(tmpdir(), 'openkit-epoch-recovery-'));
  rmSync(dest, { recursive: true, force: true });
  cpSync(source, dest, { recursive: true });
  return dest;
}

function captureFactoryRoot(
  coreDb: ReturnType<typeof openCoreDb>,
  workspaceIds: readonly string[]
): string {
  for (const workspaceId of workspaceIds) {
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
    workspaceDb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    workspaceDb.sqlite.close();
  }
  coreDb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
  const root = cloneFactoryDataRoot(coreDb.dataRoot);
  extraCheckpointRoots.push(root);
  return root;
}

function seedFactoryOutside(effects: NanoHostSessionEffectRequest[]): FactoryOutside {
  return {
    bindings: new Map(),
    integrationBindingRef: undefined,
    transcripts: new Map(),
    effects: JSON.parse(JSON.stringify(effects)) as NanoHostSessionEffectRequest[],
    peerFaults: {
      failedFinal: false,
      failFileExport: false,
      closeRefusal: undefined,
      failSandboxDelete: false,
      failedExportPaths: [],
    },
  };
}

async function readFactoryStorageBinding(
  coreDb: ReturnType<typeof openCoreDb>,
  storageRef: string
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', { storageRef });
}

async function readFactoryWorkspaceBindings(
  coreDb: ReturnType<typeof openCoreDb>,
  workspaceId: string
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-storage-binding', { workspaceId });
}

function originalLaunch(
  core: ReturnType<typeof openCoreDb>,
  scope: { workspaceId: string; threadId: string; turnId: string }
) {
  const db = openWorkspaceReadDb(core.dataRoot, scope.workspaceId);
  try {
    const run = readPublishedTurnRun(db.sqlite, scope);
    if (!run) throw new Error('Expected an original Worker T1.');
    return run.launch;
  } finally {
    db.sqlite.close();
  }
}

function threadProof(
  core: ReturnType<typeof openCoreDb>,
  scope: { workspaceId: string; threadId: string }
) {
  const db = openWorkspaceReadDb(core.dataRoot, scope.workspaceId);
  try {
    return readThreadResumeProof(db.sqlite, scope.workspaceId, scope.threadId);
  } finally {
    db.sqlite.close();
  }
}

async function buildOrdinaryProofTemplate(): Promise<OrdinaryProofTemplate> {
  const coreDb = await createNativeFactoryCoreDb('openkit-epoch-template-');
  const dataRoot = coreDb.dataRoot;
  const ownerUserId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  const workspaceId = DEMO_WORKSPACE_ID;
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const threadIds = ['a', 'b'].map((label) => testEntityId('th', `proof_base_${label}`));
  for (const threadId of threadIds) {
    await store.createThread(workspaceId, 'Native continuity', threadId);
  }
  const manifests = ['codex', 'pi'].map(
    (adapter, index) =>
      createTestAgentSetup({
        adapter,
        agentId: `agent_proof_${index}`,
        imageRef: `sha256:${(index ? 'b' : 'a').repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest
  );
  for (const manifest of manifests) await admitFactoryNativeEnvironment(coreDb, manifest);
  const readRuntimeConfig = () =>
    createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: manifests,
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Proof fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
  const attemptId = testEntityId('attempt', 'proof_base_1');
  const launchId = testEntityId('launch', 'proof_base_1');
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:${attemptId}`,
    requestId: testEntityId('tu', 'request_proof_base_1').slice(3),
    requestedAgentId: manifests[0]!.id,
    workspaceId,
    threadId: threadIds[0]!,
    turnId: testEntityId('tu', 'proof_base_1'),
    text: 'Native proof 1',
    triggerActor: { kind: 'user', id: ownerUserId },
  });
  await publishFactoryAdmission(store, entry);
  const admitted = await native.admitTurn(entry, {
    attemptId,
    launchId,
    candidateLaunchId: launchId,
  });
  await admitted.complete();
  await admitted.cleanup();
  await native.restore();
  await shutdownControlStoreWorkerClient();
  const effects = JSON.parse(
    JSON.stringify(native.outside.effects)
  ) as NanoHostSessionEffectRequest[];
  const root = captureFactoryRoot(coreDb, [workspaceId]);
  closeTestCoreDb(coreDb);
  rmSync(dataRoot, { recursive: true, force: true });
  return {
    root,
    first: { entry, attemptId, launchId },
    packageSnapshotId: admitted.pkg.snapshotId,
    effects,
  };
}

beforeEach(() => {
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
  });
});

afterAll(() => {
  for (const root of extraCheckpointRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('worker Epoch dispatch recheck, restart recovery, and storage authority', () => {
  beforeAll(async () => {
    ordinaryProofTemplate = await buildOrdinaryProofTemplate();
  }, 180_000);

  it('rechecks the anchored physical Epoch immediately before effect dispatch', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-epoch-dispatch-recheck-');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });

    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    // A production placement carries the Data Root layout marker's deployment (the Epoch fence reserves it).
    const deploymentId = readDataRootLayoutMarker(coreDb.dataRoot).deploymentId;
    const imageDigest = `sha256:${'d'.repeat(64)}`;
    const inspection = {
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      digest: imageDigest,
      environmentDefaults: {
        defaultsDigest: 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
        values: {},
      },
      platform: { architecture: 'amd64', os: 'linux' },
      storageLayout: {
        family: 'openkit-worker',
        gid: 1000,
        targets: [{ target: '/openkit/threads' }, { target: '/sandbox' }, { target: '/workspace' }],
        uid: 1000,
        version: '1',
        workingDirectory: '/tmp/openkit-bootstrap',
      },
    };
    const effect = vi.fn(async (_request: NanoHostSessionEffectRequest) => inspection);
    const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> =>
      effect(request);
    const sessionDispatch: NanoHostSessionDispatch = {
      effect: async (requestOrConnection, carried) =>
        peerEffect(carried ?? (requestOrConnection as NanoHostSessionEffectRequest)),
      objectExchange: createModeledNanoHostObjectExchange({ effect: peerEffect }),
      async poll() {
        return null;
      },
      async result() {},
      async route() {
        throw new Error('Unexpected semantic route.');
      },
    };

    const first = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
      deploymentId,
      identityId: 'identity_epoch_race',
      observedAt: '2026-08-21T00:00:00.000Z',
      targetId: 'target_epoch_race',
    });
    await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
      ...first,
      freshEmpty: true,
      observedAt: '2026-08-21T00:00:01.000Z',
      physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      predecessorFenced: true,
      ready: true,
    });

    const setup = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const launchId = testEntityId('launch', 'as_epoch_race');
    const turnId = testEntityId('tu', 'turn_epoch_race');
    const attemptId = testEntityId('attempt', 'lease_epoch_race');
    const triggerActor = { kind: 'user', id: ownerUserId } as const;
    const turn = await store.createTurn(
      workspaceId,
      DEMO_THREAD_ID,
      'Epoch dispatch recheck fixture',
      triggerActor,
      null,
      {
        turnId,
        status: 'pending',
        agentId: setup.manifest.id,
        executorKind: 'worker',
        captureCoverage: { scope: 'server', value: 'off' },
        agentAdmission: {
          threadId: DEMO_THREAD_ID,
          scopeKind: 'chat',
          scopeRef: DEMO_THREAD_ID,
          originalKey: `chat:${turnId}`,
        },
      }
    );
    const resolved = await resolveAgentEnvironmentPackage({
      coreDb,
      agentSetup: setup,
      backend: { kind: 'openshell' },
      captureCoverage: { scope: 'server', value: 'off' },
      createdAt: '2026-08-21T00:00:01.000Z',
      launchId,
      requestId: null,
      triggerActor,
      turn,
      turnInput: 'Epoch dispatch recheck fixture',
      workspaceCwd: '/workspace',
      workspaceRoots: [],
    });
    const basePackage = {
      ...resolved,
      snapshotId: 'aepsnap_epoch_race',
      extensions: {
        ...resolved.extensions,
        openkit: {
          ...(resolved.extensions.openkit as Record<string, unknown>),
          workerStorage: {
            workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, DEMO_THREAD_ID),
          },
        },
      },
    };
    const sessionWorkspace = planSessionWorkspaceMaterialization({
      environmentPackage: basePackage,
    });
    const epochPackage: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
      ...basePackage,
      extensions: {
        ...basePackage.extensions,
        openkit: {
          ...(basePackage.extensions.openkit as Record<string, unknown>),
          sessionWorkspace,
        },
      },
    });
    const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
    try {
      await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        environmentPackage: epochPackage,
        createdAt: epochPackage.createdAt,
      });
    } finally {
      workspaceDb.sqlite.close();
    }

    const identity: WorkerGovernanceBackendSessionIdentity = {
      launchId,
      backendKind: 'openshell',
      backendSessionId: nanoHostBackendSessionId(
        testEntityId('sbxi', 'epoch-race'),
        'aepsnap_epoch_race'
      ),
      deploymentId,
      packageSnapshotId: 'aepsnap_epoch_race',
      runtimeTargetId: 'target_epoch_race',
      stagingDirectoryRef: 'runtime-staging/epoch-race',
      transientProviderInstanceId: null,
    };
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${attemptId}`,
      requestId: null,
      requestedAgentId: setup.manifest.id,
      workspaceId,
      threadId: DEMO_THREAD_ID,
      turnId,
      text: 'Epoch dispatch recheck fixture',
      triggerActor,
    });
    await withWorkerWorkspaceMembership(coreDb, { mode: 'workspace', workspaceId }, () =>
      recordTestExecutionAttempt(coreDb, {
        entry,
        attemptId,
        launchId,
        inputRef: epochPackage.snapshotId,
        bindingRef: 'sandbox-binding-epoch-race',
        sessionCompatibilityKey: (
          epochPackage.extensions.openkit as {
            sessionWorkspace: SessionWorkspaceMaterializationPlan;
          }
        ).sessionWorkspace.compatibilityKey.digest,
        now: () => '2026-08-21T00:00:01.000Z',
      })
    );
    await recordWorkerBackendSessionMaterializing(coreDb, {
      identity,
      backendVersion: '0.0.99',
      backendLineage: { kind: 'reference', imageRef: 'openkit/worker:test' },
      lineage: { workspaceId, threadId: DEMO_THREAD_ID, turnId },
      sandboxBindingRef: 'sandbox-binding-epoch-race',
      now: () => '2026-08-21T00:00:01.000Z',
    });

    const journalWorkspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
    try {
      const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
      const journalIntents = await prepareWorkerTurnJournalIntents(
        journalWorkspaceDb,
        epochPackage,
        attempt,
        {
          backendKind: identity.backendKind,
          targetId: identity.runtimeTargetId,
          allocationRef: attempt.bindingRef,
        }
      );
      await store.updateTurn(turnId, { agentId: setup.manifest.id }, { journalIntents });
    } finally {
      journalWorkspaceDb.sqlite.close();
    }

    const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      store,
      nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }),
      readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
      env: {},
      nanoHostSessionDispatch: sessionDispatch,
      workerControlGateway: new WorkerControlGateway(),
    });
    const backend = requireNanoHostEffectDispatcher(runtime.turnExecutor.executionBackend);

    await expect(
      backend.effect(identity, attemptId, 'image.inspect', { imageDigest })
    ).resolves.toEqual(inspection);

    const replacement = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
      deploymentId: identity.deploymentId,
      identityId: 'identity_epoch_race',
      observedAt: '2026-08-21T00:00:02.000Z',
      targetId: identity.runtimeTargetId,
    });
    await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
      ...replacement,
      freshEmpty: true,
      observedAt: '2026-08-21T00:00:03.000Z',
      physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
      predecessorFenced: true,
      ready: true,
    });

    await expect(
      backend.effect(identity, attemptId, 'image.inspect', { imageDigest })
    ).rejects.toThrow(/physical Epoch changed/i);
    expect(effect).toHaveBeenCalledTimes(1);
  });

  // Fault tolerance, release by proof, and original cleanup readback: a qualified replacement
  // proves physical absence; only the current Host can attest writer availability.
  it.each([
    { name: 'same Thread resumes after both owners restart' },
    { name: 'missing native resume evidence fails explicitly', resume: 'missing' },
    { name: 'mismatched native resume evidence fails explicitly', resume: 'different' },
    { name: 'Host-only restart retires the resident despite live Core entries', live: true },
    {
      name: 'C covers A after B died before readiness ACK while C detaches',
      secondHost: 'unready',
    },
    {
      name: 'C covers A after B became ready and detached before Core read',
      secondHost: 'ready',
    },
    { name: 'an insufficient closure watermark keeps the claim', guard: 'watermark' },
    { name: 'stale connection readiness keeps the claim', guard: 'stale' },
    { name: 'a different receipt store cannot release the claim', guard: 'store' },
    { name: 'an attached writer cannot be reused', writer: 'attached' },
    { name: 'a quarantined writer cannot be reused', writer: 'quarantined' },
    { name: 'an unknown writer cannot be reused', writer: 'unknown' },
    { name: 'a different generation cannot be reused', writer: 'conflicted' },
    {
      name: 'duplicate readiness and Core restart do not release the current Sandbox',
      replay: true,
    },
    { name: 'a pre-witness resident remains visibly held', guard: 'legacy' },
  ] satisfies Array<{
    name: string;
    live?: boolean;
    secondHost?: 'unready' | 'ready';
    guard?: 'watermark' | 'stale' | 'store' | 'legacy';
    writer?: 'attached' | 'quarantined' | 'unknown' | 'conflicted';
    resume?: 'missing' | 'different';
    replay?: boolean;
  }>)(
    '$name',
    async ({ live, secondHost, guard, writer, resume, replay }) => {
      const proof = requireOrdinaryProof();
      let coreDb = live
        ? await createNativeFactoryCoreDb('openkit-epoch-live-')
        : openCoreDb(cloneFactoryDataRoot(proof.root));
      const { dataRoot } = coreDb;
      let store = live ? await createDemoStore({ dataRoot }) : new FsStore({ dataRoot });
      const ownerUserId = ensureLocalUser(coreDb);
      const { workspaceId, threadId } = proof.first.entry;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const manifest = createTestAgentSetup({
        adapter: 'codex',
        agentId: 'agent_proof_0',
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      if (live) {
        await store.createThread(workspaceId, 'Native continuity', threadId);
        await admitFactoryNativeEnvironment(coreDb, manifest);
      }
      const readRuntimeConfig = () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(dataRoot),
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Proof fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
      const queue = async (label: string) => {
        const attemptId = testEntityId('attempt', `r0_${label}`);
        const launchId = testEntityId('launch', `r0_${label}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `r0_request_${label}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId,
          turnId: testEntityId('tu', `r0_turn_${label}`),
          text: `Continue the native conversation: ${label}`,
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        return { entry, attemptId, launchId, candidateLaunchId: launchId };
      };
      const former = await recordTestNativeRuntimeTarget(coreDb);
      const epochB = 'hepoch_019af584-fffe-7abc-8123-456789abcdef';
      const epochC = 'hepoch_019af584-ffff-7abc-8123-456789abcdef';
      const close = (target: typeof former) =>
        transitionTestNativeRuntimeTargetFields('close', coreDb, {
          targetId: target.targetId,
          closedGeneration: target.connectionGeneration,
          authoritativeGeneration: null,
          observedAt: new Date().toISOString(),
        });
      const allocate = (target: typeof former) =>
        transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
          targetId: target.targetId,
          identityId: target.identityId,
          deploymentId: target.deploymentId,
          observedAt: new Date().toISOString(),
        });
      const readiness = (target: typeof former, physicalEpoch: string) => ({
        ...target,
        physicalEpoch,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        receiptStoreId: former.receiptStoreId!,
        observedAt: new Date().toISOString(),
      });
      const readBackend = (attemptId: string) => readAdmittedBackendSession(coreDb, attemptId);
      const readResident = (incarnationId: string) =>
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
            .get(incarnationId)
        );
      const readHarness = (incarnationId: string) =>
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT * FROM harness_instance_records WHERE sandbox_runtime_id = ?')
            .all(incarnationId)
        );
      let writerReleasedBy: string | null = null;
      let inspectWriter: NonNullable<
        Parameters<typeof createNativeTaskAdmissionFixture>[2]
      >['inspectStorage'];
      const openNative = (outside?: FactoryOutside) =>
        createNativeTaskAdmissionFixture(
          coreDb,
          store,
          {
            readRuntimeConfig,
            resumeEvidence: resume,
            inspectStorage: (request) => {
              if (!inspectWriter)
                throw new Error('Writer inspected before the original attachment exists.');
              return inspectWriter(request);
            },
          },
          outside
        );
      let native = await openNative(live ? undefined : seedFactoryOutside(proof.effects));
      let joined: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
      let reopened: ReturnType<typeof openCoreDb> | undefined;
      let reopenedNative: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
      try {
        let first: Pick<typeof proof.first, 'entry' | 'attemptId' | 'launchId'> = proof.first;
        if (live) {
          first = await queue('one');
          const turn = await native.admitTurn(first.entry, {
            ...first,
            candidateLaunchId: first.launchId,
          });
          try {
            await turn.complete();
          } finally {
            await turn.cleanup();
          }
        }
        expect(store.getTurnById(first.entry.turnId).status).toBe('completed');
        const history = store.getTurnEvents(first.entry.turnId);
        const prior = threadProof(coreDb, first.entry)!;
        expect(prior.launchId).toBe(first.launchId);
        const original = (await readBackend(first.attemptId))!;
        const incarnation = nanoHostIncarnationIdFromBackendSessionId(original.backendSessionId);
        const readStorage = async () =>
          await readFactoryStorageBinding(coreDb, prior.retainedStorage.storageRef);
        const storage = (await readStorage())!;
        expect(original.originPhysicalEpoch).toBe(former.physicalEpoch);
        expect(readResident(incarnation)).toBeDefined();
        expect(readHarness(incarnation)).not.toEqual([]);
        expect(storage.currentSandboxBindingRef).not.toBeNull();
        const legacyBackend =
          guard === 'legacy'
            ? requireWorkerGovernanceBackend(native.executor.executionBackend)
            : undefined;
        const legacyPlan =
          legacyBackend &&
          (await (async () => {
            const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
            try {
              return await legacyBackend.planSession(
                requireAgentEnvironmentPackageSnapshot(
                  workspaceDb,
                  workspaceId,
                  original.packageSnapshotId
                ).snapshot
              );
            } finally {
              workspaceDb.sqlite.close();
            }
          })());
        if (guard === 'legacy') {
          // Model retained pre-witness rows, not a data migration by the runtime under test.
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
            sqlite
              .prepare(`UPDATE sandbox_runtime_records SET origin_physical_epoch = 'pre-witness',
            lifecycle_state = 'lost', health_state = 'unknown', drain_state = 'draining',
            cleanup_state = 'unknown' WHERE sandbox_runtime_id = ?`)
              .run(incarnation);
            // A pre-witness session cannot have an original placement that names a physical Epoch.
            sqlite
              .prepare(
                `UPDATE worker_backend_sessions
                 SET origin_physical_epoch = 'pre-witness', original_placement_json = NULL
                 WHERE attempt_id = ?`
              )
              .run(first.attemptId);
          });
        }
        const resident = readResident(incarnation);
        const harness = readHarness(incarnation);
        inspectWriter = async ({ input, requestId }) => {
          const observing = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
            targetId: former.targetId,
          });
          expect(observing).toMatchObject({ ready: true, physicalEpoch: epochC });
          // NanoHost reports quarantine as unknown with metadata. An unreadable association
          // returns unknown without metadata; a generation mismatch can show a later writer.
          const state =
            writer === 'quarantined'
              ? 'unknown'
              : (writer ?? (writerReleasedBy ? 'available' : 'attached'));
          const attachment =
            writer === 'conflicted'
              ? { generation: storage.attachmentGeneration + 1, sandboxId: 'nh-later-writer' }
              : writer === 'attached' || !writerReleasedBy
                ? {
                    generation: storage.attachmentGeneration,
                    sandboxId: nanoHostBackendSessionId(incarnation),
                  }
                : null;
          return {
            requestId,
            storageRef: input.storageRef,
            state,
            attachment,
            capacity: { availableBytes: 100, totalBytes: 200 },
            scopeDigest: writer === 'unknown' ? null : storage.scopeDigest,
            layoutDigest: writer === 'unknown' ? null : storage.layoutDigest,
            targets:
              writer === 'unknown'
                ? []
                : storage.targets.map(({ initialized, target, volumeRef }) => ({
                    initialized,
                    target,
                    volumeRef,
                  })),
          };
        };
        const { outside } = native;
        const effectsBefore = outside.effects.length;
        const commands: Array<{
          operation: string;
          harness: string;
          attempt: unknown;
          session: unknown;
          resume: unknown;
        }> = [];
        const observeCommands = () => {
          const accept = native.runtime.acceptNanoHostHarnessCommand;
          const commandsObserver = vi
            .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
            .mockImplementation(async (request) => {
              const wire = await accept(request);
              commands.push({
                operation: wire.operation,
                harness: wire.harnessInstanceId,
                attempt: wire.body.leaseId,
                session: wire.body.launchId,
                resume: wire.body.resume,
              });
              return wire;
            });
          onTestFinished(() => {
            commandsObserver.mockRestore();
          });
        };
        observeCommands();
        // This is Host process loss, not Core adoption of the outside peer's old bindings.
        outside.bindings.clear();
        outside.integrationBindingRef = undefined;
        // The successor's allocation can fence Vault holders without an admitted Host close.
        // In that cut, the origin's Native closure watermark must not advance.
        if (guard !== 'watermark') await close(former);
        let successor = await allocate(former);
        if (secondHost === 'ready') {
          const b = await transitionTestNativeRuntimeTargetFields(
            'ready',
            coreDb,
            readiness(successor, epochB)
          );
          writerReleasedBy = epochB; // B dies after detaching, before Core reads the writer.
          await close(b);
          successor = await allocate(former);
        } else if (secondHost === 'unready') {
          // B's connection ends before any readiness ACK, so B never detaches the writer.
          await close(successor);
          successor = await allocate(former);
        }
        const ready = readiness(successor, epochC);
        if (guard === 'stale') {
          await expect(
            transitionTestNativeRuntimeTargetFields('ready', coreDb, {
              ...ready,
              connectionGeneration: former.connectionGeneration,
            })
          ).rejects.toThrow();
        } else if (guard === 'store') {
          await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
            ...ready,
            receiptStoreId: 'd'.repeat(64),
          }).catch((error: unknown) => {
            // Refusal at readiness or at replacement both preserve A.
            expect(error).toMatchObject({
              message: 'NanoHost fixture transition: recovery-required',
            });
          });
        } else {
          await transitionTestNativeRuntimeTargetFields('ready', coreDb, ready);
          writerReleasedBy ??= epochC;
        }
        if (guard === 'watermark') {
          const originHistory = readTestEvidence(coreDb, (sqlite) =>
            readNanoHostPhysicalEpochHistory(sqlite, {
              deploymentId: former.deploymentId,
              runtimeTargetId: former.targetId,
              physicalEpoch: former.physicalEpoch!,
            })
          );
          expect(originHistory).not.toBeNull();
          expect(originHistory!.closedUpToGeneration).toBeLessThan(former.connectionGeneration);
          expect(originHistory!.fenceProofRef).toBeNull();
        }
        let reconnectedReady: ReturnType<typeof readiness> | undefined;
        if (replay) {
          // Cut after Host readiness and detachment, before Core asks to use the old Volume.
          await native.restore();
          await shutdownControlStoreWorkerClient();
          coreDb.sqlite.close();
          coreDb = openCoreDb(dataRoot);
          store = new FsStore({ dataRoot });
          native = await openNative(outside);
          observeCommands();
          const reconnected = await allocate(former);
          reconnectedReady = readiness(reconnected, epochC);
          await transitionTestNativeRuntimeTargetFields('ready', coreDb, reconnectedReady);
        }
        const queued = await queue('two');
        const admission = native.admitTurn(queued.entry, queued);
        const [result] = await Promise.allSettled([admission]);
        if (result!.status === 'fulfilled') joined = result!.value;
        const effects = outside.effects.slice(effectsBefore);
        const noHistoricalDelete = () =>
          expect(
            effects.some(
              ({ kind, input, ...request }) =>
                kind === 'sandbox.delete' &&
                ('stopObservation' in request || input.incarnationId === incarnation)
            )
          ).toBe(false);
        if (guard) {
          expect(result!.status).toBe('rejected');
          expect(store.getTurnById(queued.entry.turnId).status).toBe('pending');
          expect(
            attempts.isSchedulerExecutionBusyRefusal(
              attempts.requireSchedulerExecutionAttempt(coreDb, queued.attemptId)
            ),
            'the original capacity remains visibly occupied'
          ).toBe(true);
          expect(effects.filter(({ kind }) => kind === 'sandbox.create')).toEqual([]);
          if (guard === 'watermark' || guard === 'store') {
            expect(readResident(incarnation)).toMatchObject({
              ...(resident as Record<string, unknown>),
              lifecycle_state: 'lost',
              health_state: 'unknown',
              drain_state: 'draining',
              cleanup_state: 'unknown',
              membership_revision:
                (resident as { membership_revision: number }).membership_revision + 1,
              updated_at: expect.any(String),
            });
          } else {
            expect(readResident(incarnation)).toEqual(resident);
          }
          expect(readHarness(incarnation)).toEqual(harness);
          expect(await readStorage()).toEqual(storage);
          expect(
            effects.some(
              ({ kind, input }) =>
                kind === 'storage.inspect' && input.storageRef === storage.storageRef
            )
          ).toBe(false);
          expect(outside.effects).toHaveLength(effectsBefore);
          noHistoricalDelete();
          if (legacyBackend && legacyPlan) {
            await expect(
              legacyBackend.cleanupSession(legacyPlan),
              'legacy hold must give a governed exit'
            ).rejects.toThrow(/cold backup.*release maintainer/);
            expect(outside.effects).toHaveLength(effectsBefore);
          }
          return;
        }
        if (!writer && !resume) {
          expect(result!.status, 'Turn 2 must start after the qualified replacement').toBe(
            'fulfilled'
          );
        }
        const writerRead = effects.find(
          ({ kind, input }) =>
            kind === 'storage.inspect' &&
            input.storageRef === storage.storageRef &&
            input.attachmentGeneration === storage.attachmentGeneration
        );
        expect(
          writerRead,
          'must re-read the original writer through storage.inspect'
        ).toBeDefined();
        const creates = effects.filter(({ kind }) => kind === 'sandbox.create');
        noHistoricalDelete();
        expect(effects.some(({ kind }) => kind === 'storage.purge')).toBe(false);
        if (writer) {
          expect(
            creates.some(
              ({ input }) =>
                isRecord(input.storage) && input.storage.storageRef === storage.storageRef
            )
          ).toBe(false);
          const retained = await readStorage();
          expect(retained).toMatchObject({
            storageRef: storage.storageRef,
            targets: storage.targets,
          });
          const incomingBinding = (await readBackend(queued.attemptId))?.sandboxBindingRef;
          if (incomingBinding) expect(retained!.currentSandboxBindingRef).not.toBe(incomingBinding);
          return;
        }
        expect(creates).toHaveLength(1);
        expect(effects.indexOf(writerRead!)).toBeLessThan(effects.indexOf(creates[0]!));
        expect(creates[0]!.input.incarnationId).not.toBe(incarnation);
        expect(creates[0]!.input.storage).toMatchObject({
          storageRef: storage.storageRef,
          attachmentGeneration: storage.attachmentGeneration + 1,
        });
        expect(commands).toContainEqual(
          expect.objectContaining({
            operation: 'session.open',
            resume: { locator: prior.launchId, digest: prior.nativeHandleDigest },
          })
        );
        const oldHarnesses = harness.map(
          (row) => (row as { harness_instance_id: string }).harness_instance_id
        );
        expect(
          commands.every(
            ({ attempt, session, harness }) =>
              attempt !== first.attemptId &&
              session !== first.launchId &&
              !oldHarnesses.includes(harness)
          )
        ).toBe(true);
        if (resume) {
          expect(result!.status).toBe('rejected');
          expect(commands.filter(({ operation }) => operation === 'turn.start')).toEqual([]);
          expect(store.getTurnById(queued.entry.turnId)).toMatchObject({
            status: 'failed',
            error: { code: expect.any(String) },
          });
        } else {
          expect(
            (await joined!.complete()).startedTurns.map(({ handle }) => handle.turn.id)
          ).toEqual([queued.entry.turnId]);
          expect(store.getTurnById(queued.entry.turnId).status).toBe('completed');
          expect((await readBackend(queued.attemptId))?.originPhysicalEpoch).toBe(epochC);
          expect(readResident(incarnation)).toMatchObject({ lifecycle_state: 'stopped' });
          expect(readHarness(incarnation)).toMatchObject([
            { drain_state: 'draining', operation_state: 'settled' },
          ]);
          expect(
            readTestEvidence(coreDb, (sqlite) =>
              sqlite
                .prepare('SELECT state FROM participant_launches WHERE sandbox_incarnation = ?')
                .all(incarnation)
            )
          ).toEqual([{ state: 'disposed' }]);
        }
        expect(store.getTurnEvents(first.entry.turnId)).toEqual(history);
        expect(store.getTurnById(first.entry.turnId).status).toBe('completed');
        if (replay) {
          const newIncarnation = String(creates[0]!.input.incarnationId);
          const current = readResident(newIncarnation);
          const currentHarness = readHarness(newIncarnation);
          const currentStorage = await readStorage();
          expect(current).toBeDefined();
          expect(currentHarness).not.toEqual([]);
          expect(currentStorage?.state).toBe('attached');
          const effectCount = outside.effects.length;
          await joined!.cleanup();
          await native.restore();
          await shutdownControlStoreWorkerClient();
          reopened = openCoreDb(dataRoot);
          reopenedNative = await createNativeTaskAdmissionFixture(
            reopened,
            new FsStore({ dataRoot }),
            { readRuntimeConfig },
            outside
          );
          await transitionTestNativeRuntimeTargetFields(
            'ready',
            reopened,
            reconnectedReady ?? ready
          );
          expect(readResident(newIncarnation)).toEqual(current);
          expect(
            readTestEvidence(reopened, (sqlite) =>
              sqlite
                .prepare('SELECT * FROM harness_instance_records WHERE sandbox_runtime_id = ?')
                .all(newIncarnation)
            )
          ).toEqual(currentHarness);
          expect(await readFactoryStorageBinding(reopened, storage.storageRef)).toEqual(
            currentStorage
          );
          expect(outside.effects).toHaveLength(effectCount);
        }
      } finally {
        await joined?.cleanup();
        await reopenedNative?.restore();
        reopened?.sqlite.close();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      }
    },
    60_000
  );

  // Accepted native proof survives Core restart and refuses deleted storage before effects.
  it('preserves exact storage authority through native restart when retained storage is missing', async () => {
    let coreDb = await createNativeFactoryCoreDb('openkit-restart-missing-storage-');
    const dataRoot = coreDb.dataRoot;
    let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
    const joins: Array<() => Promise<void>> = [];
    let restoreRelease: (() => void) | undefined;
    let restoreOpenObservation: (() => void) | undefined;
    try {
      const ownerUserId = ensureLocalUser(coreDb);
      const workspaceId = DEMO_WORKSPACE_ID;
      let store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
      const threadId = DEMO_THREAD_ID;
      const launchId = testEntityId('launch', 'as_restart_selected_idle');
      const turnId = testEntityId('tu', 'turn_restart_selected_previous');
      const triggerActor = { kind: 'user', id: ownerUserId } as const;
      let setup = createTestAgentSetup({
        imageRef: `sha256:${'4'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const readRuntimeConfig = () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(dataRoot),
          agentManifests: [setup.manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Restart-selected fixture provider',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
      native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
      const outside = native.outside;
      const preOpen: Readonly<{
        retainedStorage?: unknown;
        generation?: number;
        readFailed?: boolean;
      }>[] = [];
      const acceptOpen = native.runtime.acceptNanoHostHarnessCommand;
      const openObservation = vi
        .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
        .mockImplementation(async (request) => {
          const command = await acceptOpen(request);
          if (command.operation === 'session.open') {
            try {
              const session = originalLaunch(coreDb, { workspaceId, threadId, turnId });
              expect(session.launchId).toBe(command.body.launchId);
              const attachment = await readFactoryStorageBinding(
                coreDb,
                session.retainedStorage.storageRef
              );
              preOpen.push(
                Object.freeze({
                  retainedStorage: session.retainedStorage
                    ? Object.freeze({ ...session.retainedStorage })
                    : session.retainedStorage,
                  generation: attachment?.attachmentGeneration,
                })
              );
            } catch {
              preOpen.push(Object.freeze({ readFailed: true }));
            }
          }
          return command;
        });
      restoreOpenObservation = () => openObservation.mockRestore();
      native.peerFaults.failedFinal = false;
      const previous = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue_restart_selected_previous',
        requestId: '00000000-0000-4000-8000-00000000e500',
        requestedAgentId: setup.manifest.id,
        threadId,
        turnId,
        text: 'Establish retained native work before restart.',
        triggerActor,
        workspaceId,
      });
      await publishFactoryAdmission(store, previous);
      const original = await native.admitTurn(previous, {
        attemptId: testEntityId('attempt', 'attempt_restart_selected_previous'),
        launchId,
        candidateLaunchId: launchId,
      });
      joins.push(original.cleanup);
      await original.complete();
      await joins.pop()!();
      // Continuity Decision: observe pre-open facts without throwing into native dispatch.
      expect(preOpen.length).toBeGreaterThan(0);
      for (const fact of preOpen) {
        expect(fact.readFailed).not.toBe(true);
        expect(fact.generation).toBeGreaterThan(0);
        expect(fact.retainedStorage).toMatchObject({ attachmentGeneration: fact.generation });
      }
      const predecessor = threadProof(coreDb, previous)!;
      expect(predecessor).toMatchObject({
        launchId,
        turnId: previous.turnId,
        nativeHandleDigest: expect.any(String),
      });
      const previousTurn = store.getTurnById(previous.turnId);
      expect(previousTurn.status).toBe('completed');
      await expect(
        native.executor.recordNativeHandleDigest(
          store,
          predecessor.launchId,
          predecessor.nativeHandleDigest,
          {
            ...predecessor.retainedStorage,
            attachmentGeneration: predecessor.retainedStorage.attachmentGeneration + 1,
          },
          predecessor.packageSnapshotId,
          previous.turnId
        )
      ).rejects.toThrow('Worker report conflicts with its launch.');
      expect(threadProof(coreDb, previous)).toEqual(predecessor);
      const closed = attempts.requireSchedulerExecutionAttempt(coreDb, original.attempt.attemptId);
      expect(closed).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
      expect(native.executor.releaseResults).toContainEqual(
        expect.objectContaining({
          attemptId: closed.attemptId,
          state: 'released',
          fenceRef: closed.fenceRef,
        })
      );
      if (!predecessor.retainedStorage) throw new Error('Native predecessor storage is absent.');
      const retained = (await readFactoryStorageBinding(
        coreDb,
        predecessor.retainedStorage.storageRef
      ))!;
      expect(retained).toMatchObject({
        state: 'attached',
        attachmentGeneration: expect.any(Number),
      });
      expect(
        await Promise.all(
          openObservation.mock.results.flatMap((result) =>
            result.type === 'return' ? [result.value] : []
          )
        )
      ).toContainEqual(expect.objectContaining({ operation: 'session.open' }));
      restoreOpenObservation();
      restoreOpenObservation = undefined;
      await native.restore();
      native = undefined;
      await shutdownControlStoreWorkerClient();
      // Deliberate stopped-owner fault: preserve the accepted pair and historical attachment.
      await mutateStoppedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare('DELETE FROM worker_storage_contributors WHERE storage_ref = ?')
          .run(retained.storageRef)
      );
      await mutateStoppedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare('DELETE FROM worker_storage_bindings WHERE storage_ref = ?')
          .run(retained.storageRef)
      );
      coreDb.sqlite.close();
      coreDb = openCoreDb(dataRoot);
      store = new FsStore({ dataRoot });
      // Continuity Decision: reopen preserves the original attachment fact.
      expect(threadProof(coreDb, previous)).toEqual(predecessor);
      expect(originalLaunch(coreDb, previous).retainedStorage).toEqual({
        ...predecessor.retainedStorage,
        attachmentGeneration: retained.attachmentGeneration,
      });
      // A real environment change requires replacement; it does not erase the predecessor proof.
      setup = createTestAgentSetup({
        imageRef: `sha256:${'5'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      // The owner is stopped here; seed the new image evidence in its NanoHost file as Core was seeded before K8.
      await mutateStoppedTestNanoHost(coreDb, (sqlite) =>
        admitTestNativeEnvironment({ sqlite }, setup.manifest)
      );
      const release = vi.spyOn(storageOwners, 'releaseWorkerStorageAttachment');
      restoreRelease = () => release.mockRestore();
      native = await createNativeTaskAdmissionFixture(
        coreDb,
        store,
        { readRuntimeConfig },
        outside
      );
      native.peerFaults.failedFinal = false;
      const beforeEffects = outside.effects.length;
      const successor = await createTestQueueEntry(coreDb, {
        ...previous,
        queueEntryId: 'queue_restart_selected',
        requestId: '00000000-0000-4000-8000-00000000e501',
        turnId: testEntityId('tu', 'turn_restart_selected_next'),
        text: 'Continue from the exact retained native attachment.',
        workerStorageChoice: {
          kind: 'selected',
          expectedRevision: retained.revision,
          storageRef: retained.storageRef,
          reuseWorkSlotRef: predecessor.retainedStorage.workSlotRef,
          purpose: 'work',
          goalId: null,
          taskId: null,
        },
      });
      await publishFactoryAdmission(store, successor);
      const incoming = native.admitTurn(successor, {
        attemptId: testEntityId('attempt', 'lease_restart_selected_next'),
        launchId: testEntityId('launch', 'as_restart_selected_next'),
        candidateLaunchId: testEntityId('launch', 'as_restart_selected_next'),
      });
      await expect(incoming).rejects.toMatchObject({ code: 'recovery_required' });
      const effects = outside.effects.slice(beforeEffects);
      expect(effects).toEqual([]);
      expect(release).not.toHaveBeenCalled();
      expect(await readFactoryStorageBinding(coreDb, retained.storageRef)).toBeNull();
      expect(await readFactoryWorkspaceBindings(coreDb, workspaceId)).toEqual([]);
      expect(threadProof(coreDb, previous)).toEqual(predecessor);
      expect(originalLaunch(coreDb, previous)).toEqual({
        launchId: predecessor.launchId,
        packageSnapshotId: predecessor.packageSnapshotId,
        retainedStorage: predecessor.retainedStorage,
      });
      expect(store.getTurnById(previous.turnId)).toEqual(previousTurn);
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, closed.attemptId)).toEqual(closed);
    } finally {
      for (const join of joins) await join();
      restoreOpenObservation?.();
      await native?.restore();
      restoreRelease?.();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
