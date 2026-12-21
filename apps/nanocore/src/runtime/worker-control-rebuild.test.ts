import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  redactAgentEnvironmentPackageSnapshot,
} from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import { canonicalNativeEnvironment } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { refuseScope } from '../bootstrap/readiness.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  type CoreWriteReadQueryMap,
  type NanoHostSnapshotRead,
  pairedQueries,
} from '../storage/core-write-reads.js';
import { type CoreDb, openBootVerifiedWorkspaceDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { readWorkerControlRebuildEvidence } from '../storage/test-support/worker-control-rebuild.fixture.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedResidentWorker,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import {
  closeSchedulerExecutionAttemptWithFence,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import { ExecutionReconciler } from './execution-reconciler.js';
import { commandInputHash } from './idempotent-command.js';
import { runSchedulerDispatchLoop } from './scheduler-dispatch-loop.js';
import {
  hashWorkerRouteToken,
  projectWorkerBinding,
  WorkerControlGateway,
  type WorkerControlLineage,
} from './worker-control-gateway.js';
import { rebuildWorkerControlGatewaySessions } from './worker-control-rebuild.js';
import { writeWorkerControlAcceptedRecord } from './worker-control-records.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import {
  admitWorkerImageEnvironment,
  insertWorkerImageSettlementInTransaction,
} from './worker-image-settlements-records.js';

interface RestorableWorkerControlFixture {
  /** Migrated Core database containing the live execution attempt. */
  readonly coreDb: CoreDb;
  readonly nanoHost: ReturnType<typeof openNanoHostTestOwner>;
  /** Durable package expected to hydrate into the gateway. */
  readonly environmentPackage: AgentEnvironmentPackage;
  /** Non-secret sandbox binding restored independently from route credentials. */
  readonly sandboxBindingRef: string;
  /** Raw worker-control token retained by the restarted client. */
  readonly workerControlToken: string;
  /** Raw worker-inference token retained by the restarted client. */
  readonly workerInferenceToken: string;
  /** Raw worker-capability token retained by the restarted client. */
  readonly workerCapabilityToken: string;
}

/** Answers the Core-backed NanoHost queries of the independent fixture through the product query owner. */
function fixtureNanoHostSnapshotRead(
  coreDb: CoreDb,
  nanoHost: ReturnType<typeof openNanoHostTestOwner>
): NanoHostSnapshotRead {
  return (queryName, params, signal) => {
    const pair = { core: coreDb, sqlite: nanoHost.sqlite };
    if (queryName === 'nanohost.core-control-restore')
      return Promise.resolve({
        state: 'ready' as const,
        value: pairedQueries['nanohost.core-control-restore'](pair),
      });
    if (queryName === 'nanohost.core-control-token') {
      const [input] = params as CoreWriteReadQueryMap['nanohost.core-control-token']['params'];
      return Promise.resolve({
        state: 'ready' as const,
        value: pairedQueries['nanohost.core-control-token'](pair, input),
      });
    }
    if (queryName === 'nanohost.core-final-token') {
      const [input] = params as CoreWriteReadQueryMap['nanohost.core-final-token']['params'];
      return Promise.resolve({
        state: 'ready' as const,
        value: pairedQueries['nanohost.core-final-token'](pair, input),
      });
    }
    return nanoHost.storage.owner.readSnapshot(queryName, params, signal);
  };
}

/**
 * Creates one durable AEP plus submitted Native attempt for restart hydration tests.
 *
 * @param options Optional lineage mismatch and snapshot omission controls.
 * @returns Restorable gateway fixture.
 */
async function createRestorableWorkerControlFixture(
  options: {
    /** Request id stored on the originating admission. */
    readonly admissionRequestId?: string | null;
    /** Exact trigger actor stored on the originating admission. */
    readonly admissionTriggerActor?: ActorRef;
    /** AgentSession stored on the attempt instead of the AEP lineage. */
    readonly attemptLaunchId?: string;
    /** Whether to persist the owning AEP snapshot. */
    readonly recordSnapshot?: boolean;
  } = {}
): Promise<RestorableWorkerControlFixture> {
  const now = vi.getRealSystemTime();
  const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(now));
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-control-rebuild-'));
  const coreDb = openCoreDb(dataRoot);
  const nanoHost = openNanoHostTestOwner();
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    disposeTestStore(dataRoot, coreDb);
  });

  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
  });
  const turn = await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    'th_00000000-0000-7000-8000-000000000001',
    'Restore worker inference identity',
    {
      kind: 'user',
      id: 'usr_00000000-0000-7000-8000-000000000001',
    }
  );
  const agentSetup = createTestAgentSetup();
  const imageDigest = `sha256:${'a'.repeat(64)}`;
  const inputDigest = commandInputHash(materializeRuntimeImage(agentSetup.manifest.runtime.image));
  const values = { REBUILD_FROM_NATIVE_DEFAULT: 'retained' };
  const defaultsDigest = `sha256:${createHash('sha256').update(canonicalNativeEnvironment(values)).digest('hex')}`;
  const imageIdentity = {
    authoredArtifactId: testEntityId('ar', 'restore-image'),
    authoredArtifactVersion: 1 as const,
    authoredContentDigest: inputDigest,
    inputDigest,
  };
  nanoHost.setup((sqlite) => {
    insertWorkerImageSettlementInTransaction(
      { sqlite },
      {
        ...imageIdentity,
        requestId: 'a'.repeat(64),
        operation: 'image.acquire',
        outcome: { kind: 'success', imageDigest },
      }
    );
    admitWorkerImageEnvironment({ sqlite }, imageIdentity, { imageDigest, defaultsDigest, values });
  });
  const environmentPackage = AgentEnvironmentPackageSchema.parse(
    await resolveAgentEnvironmentPackage({
      captureCoverage: (await store.getTurnCaptureCoverage(turn.id))!,
      agentSetup,
      coreDb,
      readNanoHostEnvironment: nanoHost.storage.owner.readSnapshot,
      launchId: 'launch_00000000-0000-71b5-9df2-90c10d27f16c',
      backend: {
        kind: 'openshell',
      },
      createdAt: at(-6_000),
      requestId: 'req_restore_1',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      turn,
      workspaceCwd: '/workspace/openkit',
      workspaceRoots: [],
    })
  );
  expect(environmentPackage.runtime.environment).toMatchObject({
    imageDigest,
    defaultsDigest,
    values,
  });
  const workspaceDb = openBootVerifiedWorkspaceDb(dataRoot, environmentPackage.scope.workspaceId);
  try {
    if (options.recordSnapshot !== false) {
      await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: at(-5_000),
        environmentPackage,
      });
    }
  } finally {
    workspaceDb.sqlite.close();
  }

  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: options.admissionTriggerActor ?? environmentPackage.scope.triggerActor,
    now: () => at(-4_000),
    profileRef: 'default',
    queueEntryId: 'queue_restore_1',
    requestId:
      options.admissionRequestId === undefined
        ? environmentPackage.scope.requestId!
        : options.admissionRequestId,
    requestedAgentId: environmentPackage.agent.agentId,
    threadId: environmentPackage.scope.threadId,
    turnId: environmentPackage.scope.turnId,
    text: 'Restore worker inference identity',
    workspaceId: environmentPackage.scope.workspaceId,
  });
  const sandboxBindingRef = 'lease-binding:restore_1';
  const workerControlToken = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const workerInferenceToken = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
  const workerCapabilityToken = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

  await submitTestNanoHostWorkerLease(
    coreDb,
    entry,
    sandboxBindingRef,
    {
      launchId: options.attemptLaunchId ?? environmentPackage.scope.launchId,
      packageSnapshotId: environmentPackage.snapshotId,
      workerCapabilityTokenHash: hashWorkerRouteToken(workerCapabilityToken),
      workerControlTokenHash: hashWorkerRouteToken(workerControlToken),
      workerInferenceTokenHash: hashWorkerRouteToken(workerInferenceToken),
    },
    { attemptId: testEntityId('attempt', 'lease_restore_1'), nativePath: nanoHost.sqlite.name }
  );

  return {
    coreDb,
    nanoHost,
    environmentPackage,
    sandboxBindingRef,
    workerCapabilityToken,
    workerControlToken,
    workerInferenceToken,
  };
}

describe('worker control gateway restart hydration', () => {
  afterEach(() => vi.useRealTimers());
  it('skips restart hydration before the scheduler schema exists', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-worker-control-empty-rebuild-')));
    onTestFinished(() => disposeTestStore(coreDb.dataRoot, coreDb));
    const gateway = new WorkerControlGateway();

    const missing = { state: 'unavailable', owner: 'nanohost', reason: 'missing' } as const;
    try {
      expect(await rebuildWorkerControlGatewaySessions(coreDb, gateway, async () => missing)).toBe(
        missing
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('restores the owning AEP for token-only package authentication', async () => {
    const fixture = await createRestorableWorkerControlFixture();
    const read = fixtureNanoHostSnapshotRead(fixture.coreDb, fixture.nanoHost);
    const gateway = new WorkerControlGateway({
      resolveTokenBinding: async (input) => {
        const binding = await read('nanohost.core-control-token', [projectWorkerBinding(input)]);
        if (binding.state !== 'ready') throw new Error('The admitted fixture is unavailable.');
        return binding.value;
      },
    });

    try {
      expect(await rebuildWorkerControlGatewaySessions(fixture.coreDb, gateway, read)).toEqual({
        state: 'ready',
        value: undefined,
      });

      expect(
        await gateway.authenticatePackageToken(`Bearer ${fixture.workerControlToken}`)
      ).toEqual(redactAgentEnvironmentPackageSnapshot(fixture.environmentPackage));
      await expect(
        gateway.authenticatePackageToken(`Bearer ${fixture.workerInferenceToken}`)
      ).rejects.toThrow();
      await expect(
        gateway.authenticatePackageToken(`Bearer ${fixture.sandboxBindingRef}`)
      ).rejects.toThrow();
    } finally {
      fixture.coreDb.sqlite.close();
    }
  });

  it('ignores damaged historical heartbeat snapshots without changing their retained bytes', async () => {
    const fixture = await createRestorableWorkerControlFixture();
    const lineage = {
      launchId: fixture.environmentPackage.scope.launchId,
      packageSnapshotId: fixture.environmentPackage.snapshotId,
      requestId: fixture.environmentPackage.scope.requestId,
      threadId: fixture.environmentPackage.scope.threadId,
      turnId: fixture.environmentPackage.scope.turnId,
      workspaceId: fixture.environmentPackage.scope.workspaceId,
    };
    // This historical descriptive row grants no sequence or attempt acceptance.
    fixture.nanoHost.setup((sqlite) => {
      writeWorkerControlAcceptedRecord(
        { sqlite },
        {
          acceptedAt: new Date(Date.now() - 1_000).toISOString(),
          lineage,
          operation: 'heartbeat',
          record: {
            lastHeartbeatAt: new Date(Date.now() - 1_000).toISOString(),
            message: null,
            sequence: 0,
            status: 'starting',
          },
          recordKey: '0',
          sequence: 0,
        }
      );
      sqlite
        .prepare(
          "UPDATE worker_control_records SET record_json = '{' WHERE operation = 'heartbeat'"
        )
        .run();
    });
    const rows = () =>
      fixture.nanoHost.sqlite
        .prepare("SELECT * FROM worker_control_records WHERE operation = 'heartbeat'")
        .all();
    const historicalRows = rows();
    expect(historicalRows).toHaveLength(1);
    const gateway = new WorkerControlGateway({
      resolveTokenBinding: () => ({ status: 'accepted' }),
    });
    expect(
      await rebuildWorkerControlGatewaySessions(
        fixture.coreDb,
        gateway,
        fixtureNanoHostSnapshotRead(fixture.coreDb, fixture.nanoHost)
      )
    ).toEqual({ state: 'ready', value: undefined });
    expect(await gateway.authenticatePackageToken(`Bearer ${fixture.workerControlToken}`)).toEqual(
      redactAgentEnvironmentPackageSnapshot(fixture.environmentPackage)
    );
    expect(gateway.getSessionSnapshot(lineage.packageSnapshotId)?.heartbeat).toBeNull();
    expect(rows()).toEqual(historicalRows);
  });

  it('restores closed exact final replay only when NanoHost has the original accepted record', async () => {
    const fixture = await createRestorableWorkerControlFixture();
    const { snapshotId, scope } = fixture.environmentPackage;
    const lineage = {
      launchId: scope.launchId,
      packageSnapshotId: snapshotId,
      requestId: scope.requestId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      workspaceId: scope.workspaceId,
    };
    const closing = markSchedulerExecutionAttemptClosing(fixture.coreDb, {
      attemptId: testEntityId('attempt', 'lease_restore_1'),
      cause: 'turn-completed',
    });
    closeSchedulerExecutionAttemptWithFence(fixture.coreDb, {
      correlation: schedulerExecutionCorrelation(closing),
      fenceRef: 'fixture-original-fence',
      proof: {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      },
    });
    const gateway = new WorkerControlGateway();
    const read = fixtureNanoHostSnapshotRead(fixture.coreDb, fixture.nanoHost);
    expect((await rebuildWorkerControlGatewaySessions(fixture.coreDb, gateway, read)).state).toBe(
      'ready'
    );
    expect(gateway.getSessionSnapshot(snapshotId)).toBeNull();

    fixture.nanoHost.setup((sqlite) => {
      writeWorkerControlAcceptedRecord(
        { sqlite },
        {
          acceptedAt: new Date(Date.now() - 1_000).toISOString(),
          lineage,
          operation: 'final_status',
          record: { status: 'completed', stopReason: 'completed' },
          recordKey: '0',
          sequence: 0,
        }
      );
    });
    await fixture.nanoHost.reopen();
    const missing = { state: 'unavailable', owner: 'nanohost', reason: 'missing' } as const;
    expect(
      await rebuildWorkerControlGatewaySessions(fixture.coreDb, gateway, async () => missing)
    ).toBe(missing);
    expect(gateway.getSessionSnapshot(snapshotId)).toBeNull();
    expect((await rebuildWorkerControlGatewaySessions(fixture.coreDb, gateway, read)).state).toBe(
      'ready'
    );
    expect(gateway.getSessionSnapshot(snapshotId)).toMatchObject({ packageSnapshotId: snapshotId });
  });

  it('fails closed when the durable AEP snapshot is missing or mismatched', async () => {
    for (const options of [
      { recordSnapshot: false },
      { attemptLaunchId: 'launch_00000000-0000-7862-ab63-7b3f305baefa' },
      { admissionRequestId: 'req_wrong_owner' },
      {
        admissionTriggerActor: {
          kind: 'automation' as const,
          id: 'auto_00000000-0000-7c0a-84d1-ecc00dfd92fa',
          responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        },
      },
    ]) {
      const fixture = await createRestorableWorkerControlFixture(options);
      const gateway = new WorkerControlGateway();

      try {
        expect(
          await rebuildWorkerControlGatewaySessions(
            fixture.coreDb,
            gateway,
            fixtureNanoHostSnapshotRead(fixture.coreDb, fixture.nanoHost)
          )
        ).toEqual({ state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' });
        await expect(
          gateway.authenticatePackageToken(`Bearer ${fixture.workerControlToken}`)
        ).rejects.toThrow();
      } finally {
        fixture.coreDb.sqlite.close();
      }
    }
  });
});

type ClosedPredecessorFault =
  | 'none'
  | 'retired'
  | 'quarantined'
  | 'malformed-package'
  | 'package-unreadable'
  | 'shared-final-record'
  | 'retired+shared-event-record'
  | 'package-unreadable+shared-event-record';

const ISOLATION_USER_ID = 'usr_00000000-0000-7000-8000-000000000001';

/** The predecessor's original cancellation final on its own control route. */
function predecessorFinal(controlToken: string, lineage: WorkerControlLineage) {
  return {
    authorization: `Bearer ${controlToken}`,
    lineage,
    sequence: 8,
    status: 'cancelled' as const,
    stopReason: 'aborted',
    evidenceManifestDigests: { transcript: `sha256:${'c'.repeat(64)}` },
  };
}

/**
 * A predecessor in Workspace A and a live Turn in a healthy Workspace B, hydrated through the App's
 * own gateway factory on the admitted NanoHost owner. The predecessor appends one event and is
 * cancelled through the admitted gateway. By default its cancellation final is then accepted
 * through that gateway and Core closes it with its fence: a closed exact-replay predecessor.
 *
 * @param fault Deliberate fault applied after the predecessor's real history.
 * @param stage `closing` stops before the final: a closing first-final candidate.
 * @returns Both owners, the new healthy Session's package and the predecessor's retained AEP path.
 */
async function createClosedPredecessorFixture(
  fault: ClosedPredecessorFault,
  stage: 'closed' | 'closing' | 'open' = 'closed'
) {
  // Native storage keeps its real clock; align Core's clock with it, as the cancellation tests do.
  const now = vi.getRealSystemTime();
  const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(now));
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-control-isolation-'));
  const coreDb = openCoreDb(dataRoot);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    disposeTestStore(dataRoot, coreDb);
  });
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const storage = await openAdmittedTestNanoHost(coreDb);
  const store = await createDemoStore({ dataRoot });
  const healthyWorkspace = await store.createWorkspace('Healthy restore isolation');
  // Each Turn runs on its own Thread; one Thread admits only one nonterminal Turn.
  const predecessorThread = await store.createThread(DEMO_WORKSPACE_ID, 'Predecessor Thread');
  const healthyThread = await store.createThread(healthyWorkspace.id, 'Healthy Thread');
  const newSessionThread = await store.createThread(healthyWorkspace.id, 'New Session Thread');
  const agentSetup = createTestAgentSetup();
  const imageDigest = `sha256:${'a'.repeat(64)}`;
  const inputDigest = commandInputHash(materializeRuntimeImage(agentSetup.manifest.runtime.image));
  const values = { REBUILD_FROM_NATIVE_DEFAULT: 'retained' };
  const defaultsDigest = `sha256:${createHash('sha256').update(canonicalNativeEnvironment(values)).digest('hex')}`;
  const imageIdentity = {
    authoredArtifactId: testEntityId('ar', 'restore-isolation-image'),
    authoredArtifactVersion: 1 as const,
    authoredContentDigest: inputDigest,
    inputDigest,
  };
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    insertWorkerImageSettlementInTransaction(
      { sqlite },
      {
        ...imageIdentity,
        requestId: 'b'.repeat(64),
        operation: 'image.acquire',
        outcome: { kind: 'success', imageDigest },
      }
    );
    admitWorkerImageEnvironment({ sqlite }, imageIdentity, { imageDigest, defaultsDigest, values });
  });
  const resolvePackage = async (
    workspaceId: string,
    threadId: string,
    launchId: string,
    requestId: string
  ) => {
    const turn = await store.createTurn(workspaceId, threadId, 'Isolate closed replay', {
      kind: 'user',
      id: ISOLATION_USER_ID,
    });
    return AgentEnvironmentPackageSchema.parse(
      await resolveAgentEnvironmentPackage({
        captureCoverage: (await store.getTurnCaptureCoverage(turn.id))!,
        agentSetup,
        coreDb,
        readNanoHostEnvironment: storage.value.owner.readSnapshot,
        launchId,
        backend: { kind: 'openshell' },
        createdAt: at(-6_000),
        requestId,
        triggerActor: { kind: 'user', id: ISOLATION_USER_ID },
        turn,
        workspaceCwd: '/workspace/openkit',
        workspaceRoots: [],
      })
    );
  };
  for (const workspaceId of [DEMO_WORKSPACE_ID, healthyWorkspace.id]) {
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: ISOLATION_USER_ID });
  }
  const owners = [
    {
      name: 'predecessor',
      environmentPackage: await resolvePackage(
        DEMO_WORKSPACE_ID,
        predecessorThread.id,
        testEntityId('launch', 'restore-isolation-predecessor'),
        'req_isolation_predecessor'
      ),
      tokens: ['D', 'E', 'F'].map((letter) => letter.repeat(43)),
    },
    {
      name: 'healthy',
      environmentPackage: await resolvePackage(
        healthyWorkspace.id,
        healthyThread.id,
        testEntityId('launch', 'restore-isolation-healthy'),
        'req_isolation_healthy'
      ),
      tokens: ['G', 'H', 'I'].map((letter) => letter.repeat(43)),
    },
  ].map((owner) => ({
    ...owner,
    attemptId: testEntityId('attempt', `restore-isolation-${owner.name}`),
    lineage: {
      launchId: owner.environmentPackage.scope.launchId,
      packageSnapshotId: owner.environmentPackage.snapshotId,
      requestId: owner.environmentPackage.scope.requestId,
      threadId: owner.environmentPackage.scope.threadId,
      turnId: owner.environmentPackage.scope.turnId,
      workspaceId: owner.environmentPackage.scope.workspaceId,
    },
  }));
  for (const owner of owners) {
    const { environmentPackage } = owner;
    const workspaceDb = openBootVerifiedWorkspaceDb(dataRoot, environmentPackage.scope.workspaceId);
    try {
      await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: at(-5_000),
        environmentPackage,
      });
    } finally {
      workspaceDb.sqlite.close();
    }
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: environmentPackage.scope.triggerActor,
      now: () => at(-4_000),
      profileRef: 'default',
      queueEntryId: `queue_restore_isolation_${owner.name}`,
      requestId: environmentPackage.scope.requestId!,
      requestedAgentId: environmentPackage.agent.agentId,
      threadId: environmentPackage.scope.threadId,
      turnId: environmentPackage.scope.turnId,
      text: 'Isolate closed replay',
      workspaceId: environmentPackage.scope.workspaceId,
    });
    const [control, inference, capability] = owner.tokens as [string, string, string];
    await submitTestNanoHostWorkerLease(
      coreDb,
      entry,
      `lease-binding:restore-isolation-${owner.name}`,
      {
        launchId: environmentPackage.scope.launchId,
        packageSnapshotId: environmentPackage.snapshotId,
        workerCapabilityTokenHash: hashWorkerRouteToken(capability),
        workerControlTokenHash: hashWorkerRouteToken(control),
        workerInferenceTokenHash: hashWorkerRouteToken(inference),
      },
      { attemptId: owner.attemptId }
    );
  }
  const [predecessor, healthy] = owners as [(typeof owners)[0], (typeof owners)[0]];
  // The predecessor's real history, through the admitted gateway: one event, then cancellation.
  const live = createDefaultWorkerControlGateway(coreDb, undefined, storage);
  await live.appendEvent({
    authorization: `Bearer ${predecessor.tokens[0]}`,
    lineage: predecessor.lineage,
    record: {
      schemaVersion: 1,
      kind: 'event',
      lineage: predecessor.lineage,
      sequence: 7,
      event: {
        type: 'item.delta',
        data: { itemId: testEntityId('it', 'restore-isolation'), delta: 'predecessor output' },
      },
    },
  });
  if (stage !== 'open')
    markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: predecessor.attemptId,
      cause: 'turn-cancelled',
    });
  if (stage === 'closed') {
    // Its first final is accepted, then only Core's release proof closes the attempt.
    expect(
      await live.recordFinalStatus(predecessorFinal(predecessor.tokens[0]!, predecessor.lineage))
    ).toMatchObject({ accepted: true });
    closeSchedulerExecutionAttemptWithFence(coreDb, {
      correlation: schedulerExecutionCorrelation(
        requireSchedulerExecutionAttempt(coreDb, predecessor.attemptId)
      ),
      fenceRef: 'restore-isolation-original-fence',
      proof: {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      },
    });
  }
  const predecessorPackagePath = join(
    dataRoot,
    'workspaces',
    DEMO_WORKSPACE_ID,
    'runtime/launches',
    predecessor.lineage.launchId,
    'aep-snapshots',
    `${predecessor.lineage.packageSnapshotId}.json`
  );
  const acceptedPackageBytes = readFileSync(predecessorPackagePath, 'utf8');
  const durableReceipts = () => ({
    attempts: coreDb.sqlite
      .prepare('SELECT * FROM scheduler_execution_attempts ORDER BY rowid')
      .all(),
    steps: coreDb.sqlite.prepare('SELECT * FROM control_execution_steps ORDER BY rowid').all(),
    ...readWorkerControlRebuildEvidence(coreDb),
  });
  const acceptedReceipts = durableReceipts();
  // Faults follow the real history. None of them can be produced by the replay path itself.
  if (fault.startsWith('retired'))
    refuseScope(dataRoot, { scope: 'workspace', id: DEMO_WORKSPACE_ID, check: 'retired' });
  if (fault === 'quarantined')
    refuseScope(dataRoot, { scope: 'workspace', id: DEMO_WORKSPACE_ID, check: 'database' });
  if (fault === 'malformed-package') writeFileSync(predecessorPackagePath, '{');
  if (fault.startsWith('package-unreadable'))
    // A historical retained format this build cannot decode; the record is otherwise intact.
    writeFileSync(
      predecessorPackagePath,
      JSON.stringify({ ...JSON.parse(acceptedPackageBytes), schemaVersion: 2 })
    );
  if (fault === 'shared-final-record')
    await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
      sqlite
        .prepare(
          "UPDATE worker_control_records SET record_json = '{' WHERE operation = 'final_status'"
        )
        .run()
    );
  if (fault.endsWith('+shared-event-record'))
    // The final row stays valid; only the shared accepted event becomes undecodable.
    await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
      sqlite
        .prepare(
          "UPDATE worker_control_records SET record_json = '{' WHERE operation = 'event_append'"
        )
        .run()
    );
  const newSession = await resolvePackage(
    healthyWorkspace.id,
    newSessionThread.id,
    testEntityId('launch', 'restore-isolation-new-session'),
    'req_isolation_new_session'
  );
  return {
    coreDb,
    storage,
    predecessor,
    healthy,
    newSession,
    predecessorPackagePath,
    acceptedPackageBytes,
    acceptedReceipts,
    durableReceipts,
    hydrate: async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const gateway = createDefaultWorkerControlGateway(coreDb, undefined, storage);
        await gateway.waitForRestore();
        const holds = log.mock.calls.flatMap(([line]) => {
          try {
            const event = JSON.parse(String(line)) as { event?: unknown };
            return event.event === 'worker.control.restore-held' ? [event] : [];
          } catch {
            return [];
          }
        });
        return { gateway, holds };
      } finally {
        log.mockRestore();
      }
    },
  };
}

describe('closed predecessor restore isolation', () => {
  afterEach(() => vi.useRealTimers());

  type Fixture = Awaited<ReturnType<typeof createClosedPredecessorFixture>>;

  /** The predecessor's own old route: its original final with its original control token. */
  const predecessorFinalFor = (f: Fixture) =>
    predecessorFinal(f.predecessor.tokens[0]!, f.predecessor.lineage);

  /** Exact replay is acknowledged with unchanged durable receipts; a changed replay is refused. */
  const expectExactReplay = async (f: Fixture, gateway: WorkerControlGateway) => {
    expect(await gateway.recordFinalStatus(predecessorFinalFor(f))).toMatchObject({
      accepted: true,
    });
    expect(f.durableReceipts()).toEqual(f.acceptedReceipts);
    await expect(
      gateway.recordFinalStatus({ ...predecessorFinalFor(f), stopReason: 'error' })
    ).rejects.toThrow();
    await expect(
      gateway.recordFinalStatus({ ...predecessorFinalFor(f), sequence: 9 })
    ).rejects.toThrow();
    expect(f.durableReceipts()).toEqual(f.acceptedReceipts);
  };

  /** Every owner is held: no new Session registers and no live Turn authenticates. */
  const expectSharedHold = async (
    f: Fixture,
    hydrated: Awaited<ReturnType<Fixture['hydrate']>>
  ) => {
    expect(hydrated.holds).toEqual([]);
    expect(hydrated.gateway.restoreHeld()).toBe(true);
    expect(() => hydrated.gateway.registerSession(f.newSession)).toThrow(
      expect.objectContaining({ code: 'worker_observation_storage_unavailable', status: 503 })
    );
    for (const token of [f.healthy.tokens[0], f.predecessor.tokens[0]])
      await expect(hydrated.gateway.authenticatePackageToken(`Bearer ${token}`)).rejects.toThrow(
        expect.objectContaining({ code: 'worker_control_unauthorized', status: 401 })
      );
    expect(hydrated.gateway.getSessionSnapshot(f.predecessor.lineage.packageSnapshotId)).toBeNull();
  };

  it('restores the closed predecessor with the healthy owner when its own evidence qualifies', async () => {
    const f = await createClosedPredecessorFixture('none');
    const { gateway, holds } = await f.hydrate();

    expect(holds).toEqual([]);
    expect(gateway.restoreHeld()).toBe(false);
    expect(gateway.getSessionSnapshot(f.predecessor.lineage.packageSnapshotId)).toMatchObject({
      packageSnapshotId: f.predecessor.lineage.packageSnapshotId,
    });
    await expectExactReplay(f, gateway);
    expect(await gateway.authenticatePackageToken(`Bearer ${f.healthy.tokens[0]}`)).toEqual(
      redactAgentEnvironmentPackageSnapshot(f.healthy.environmentPackage)
    );
    // The closed token can replay its exact final; ordinary package requests still require a live lease.
    await expect(
      gateway.authenticatePackageToken(`Bearer ${f.predecessor.tokens[0]}`)
    ).rejects.toThrow(
      expect.objectContaining({ code: 'worker_control_lease_not_live', status: 403 })
    );
    expect(gateway.registerSession(f.newSession)).toMatchObject({
      packageSnapshotId: f.newSession.snapshotId,
    });
  });

  it.each([
    ['retired', 'workspace-not-admitted'],
    ['quarantined', 'workspace-not-admitted'],
    ['malformed-package', 'package-unreadable'],
    ['package-unreadable', 'package-unreadable'],
  ] as const)(
    'holds only the closed predecessor whose own Workspace cannot prove its replay: %s',
    async (fault, causeCode) => {
      const f = await createClosedPredecessorFixture(fault);
      const { gateway, holds } = await f.hydrate();

      // The old route is not restored, so its exact replay stays refused.
      await expect(
        gateway.authenticatePackageToken(`Bearer ${f.predecessor.tokens[0]}`)
      ).rejects.toThrow(
        expect.objectContaining({ code: 'worker_control_unauthorized', status: 401 })
      );
      expect(gateway.getSessionSnapshot(f.predecessor.lineage.packageSnapshotId)).toBeNull();
      await expect(gateway.recordFinalStatus(predecessorFinalFor(f))).rejects.toMatchObject({
        code: 'worker_control_unauthorized',
        status: 401,
      });
      // The healthy Workspace keeps serving: its live Turn restores and a new Session registers.
      const siblingPackage = await gateway.authenticatePackageToken(
        `Bearer ${f.healthy.tokens[0]}`
      );
      expect(siblingPackage).toEqual(
        redactAgentEnvironmentPackageSnapshot(f.healthy.environmentPackage)
      );
      expect(gateway.registerSession(f.newSession)).toMatchObject({
        packageSnapshotId: f.newSession.snapshotId,
      });
      // Inspectable, per owner, with finite fields only.
      expect(holds).toEqual([
        {
          event: 'worker.control.restore-held',
          errorCode: 'recovery_required',
          causeCode,
          attemptId: f.predecessor.attemptId,
          workspaceId: DEMO_WORKSPACE_ID,
        },
      ]);
      if (fault === 'package-unreadable' || fault === 'malformed-package') {
        // Hydration never rewrites the retained record. Its exit is same-owner repair: the next
        // hydration of the repaired record serves the exact replay again.
        const retained = readFileSync(f.predecessorPackagePath, 'utf8');
        if (fault === 'malformed-package') expect(retained).toBe('{');
        else expect(JSON.parse(retained).schemaVersion).toBe(2);
        writeFileSync(f.predecessorPackagePath, f.acceptedPackageBytes);
        const repaired = await f.hydrate();
        expect(repaired.holds).toEqual([]);
        expect(
          repaired.gateway.getSessionSnapshot(f.predecessor.lineage.packageSnapshotId)
        ).toMatchObject({ packageSnapshotId: f.predecessor.lineage.packageSnapshotId });
        await expectExactReplay(f, repaired.gateway);
      }
    }
  );

  it('restores a closing first-final candidate and serves its first final when its evidence qualifies', async () => {
    const f = await createClosedPredecessorFixture('none', 'closing');
    const { gateway, holds } = await f.hydrate();

    expect(holds).toEqual([]);
    expect(await gateway.recordFinalStatus(predecessorFinalFor(f))).toMatchObject({
      accepted: true,
    });
    expect(gateway.registerSession(f.newSession)).toMatchObject({
      packageSnapshotId: f.newSession.snapshotId,
    });
  });

  it.each(['retired', 'package-unreadable'] as const)(
    'keeps the shared hold for a closing first-final candidate under its own Workspace fault: %s',
    async (fault) => {
      const f = await createClosedPredecessorFixture(fault, 'closing');

      // Its still-eligible first final must not become a terminal 401.
      await expectSharedHold(f, await f.hydrate());
    }
  );

  it.each(['retired+shared-event-record', 'package-unreadable+shared-event-record'] as const)(
    'still holds every owner when a shared accepted record is unreadable beside an owner fault: %s',
    async (fault) => {
      const f = await createClosedPredecessorFixture(fault);

      // The valid final qualifies the replay; the shared Native read must still decide first.
      await expectSharedHold(f, await f.hydrate());
    }
  );

  it.each([
    ['retired', 'artifact_notice', '{'],
    ['malformed-package', 'artifact_notice', '{'],
    ['retired', 'event_append', '{"event":{"type":"turn.completed"}}'],
    ['malformed-package', 'event_append', '{"event":{"type":"turn.completed"}}'],
    ['retired', 'capability_summary', '{}'],
    ['retired', 'supply_refresh_ack', '{}'],
  ] as const)(
    'holds every owner for a malformed shared receipt beside a closed replay fault: %s %s (#987)',
    async (fault, operation, recordJson) => {
      const f = await createClosedPredecessorFixture(fault);
      await mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
        writeWorkerControlAcceptedRecord(
          { sqlite },
          {
            acceptedAt: new Date().toISOString(),
            lineage: f.predecessor.lineage,
            operation: 'artifact_notice',
            record: { artifactId: 'artifact_predecessor' },
            recordKey: 'artifact_predecessor',
            sequence: null,
          }
        );
        sqlite
          .prepare(
            `UPDATE worker_control_records SET operation = ?, record_json = ?
             WHERE package_snapshot_id = ? AND operation = 'artifact_notice' AND record_key = ?`
          )
          .run(
            operation,
            recordJson,
            f.predecessor.lineage.packageSnapshotId,
            'artifact_predecessor'
          );
      });
      await expectSharedHold(f, await f.hydrate());
    }
  );

  it.each(['retired', 'malformed-package'] as const)(
    'holds boot Worker Control for an open lease with a Workspace fault: %s (#987)',
    async (fault) => {
      const f = await createClosedPredecessorFixture(fault, 'open');
      const advanceIdleCleanup = vi.fn(async () => {});
      await expectSharedHold(f, await f.hydrate());
      await expect(
        new ExecutionReconciler({
          coreDb: f.coreDb,
          nanoHost: f.storage.value.owner.readSnapshot,
          advanceIdleCleanup,
        }).runOnce()
      ).resolves.toBeUndefined();
      expect(advanceIdleCleanup).not.toHaveBeenCalled();
      expect(f.durableReceipts()).toEqual(f.acceptedReceipts);

      if (fault === 'malformed-package') {
        writeFileSync(f.predecessorPackagePath, f.acceptedPackageBytes);
        const { gateway, holds } = await f.hydrate();
        expect(gateway.restoreHeld()).toBe(false);
        expect(holds).toEqual([]);
        expect(
          await gateway.authenticatePackageToken(`Bearer ${f.predecessor.tokens[0]}`)
        ).toBeTruthy();
        expect(f.durableReceipts()).toEqual(f.acceptedReceipts);
      }
    }
  );

  it('still holds every owner when the shared replay authority itself is untrustworthy', async () => {
    const f = await createClosedPredecessorFixture('shared-final-record');

    await expectSharedHold(f, await f.hydrate());
  });

  describe.each([
    { held: false, label: 'unheld control proceeds' },
    { held: true, label: 'held Worker Control requeues without effects' },
  ])('scheduler admission of a queued Worker ($label)', ({ held }) => {
    it('goes through the normal pre-submit attempt on a ready RuntimeTarget', async () => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-control-restore-hold-${held}-`));
      const coreDb = createTestCoreDb(dataRoot);
      onTestFinished(() => disposeTestStore(dataRoot, coreDb));
      const store = await createDemoStore({ dataRoot });
      const ownerUserId = ensureLocalUser(coreDb);
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const threadId = testEntityId('th', `held-restore-${held}`);
      await store.createThread(workspaceId, 'Held restore admission', threadId);
      const agentSetup = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const manifest = agentSetup.manifest;
      await admitTestNativeEnvironmentForRoot(coreDb, manifest);
      const config = loadRuntimeConfig(dataRoot);
      const configuration = createInMemoryRuntimeConfigSnapshot({
        ...config,
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Held restore admission',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });

      let bootHeld: ReturnType<typeof createDefaultWorkerControlGateway> | undefined;
      if (held) {
        const probeThread = await store.createThread(
          workspaceId,
          'Pre-restore control probe thread'
        );
        const priorTurn = await store.createTurn(
          workspaceId,
          probeThread.id,
          'Pre-restore control probe',
          { kind: 'user', id: ownerUserId },
          null,
          { status: 'pending', executorKind: 'worker' }
        );
        const storage = await reopenAdmittedTestNanoHost(coreDb);
        const packageBeforeRestore = await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'server', value: 'off' },
          agentSetup,
          coreDb,
          readNanoHostEnvironment: storage.value.owner.readSnapshot,
          launchId: testEntityId('launch', 'before-held-restore'),
          backend: { kind: 'openshell' },
          requestId: '00000000-0000-4000-8000-000000000291',
          triggerActor: { kind: 'user', id: ownerUserId },
          turn: priorTurn,
          workspaceRoots: [],
        });
        const { token } = new WorkerControlGateway().registerSession(packageBeforeRestore);
        const read = vi
          .spyOn(storage.value.owner, 'readSnapshot')
          .mockImplementationOnce(() =>
            Promise.reject(new Error('Fixture cannot read its original restore plan.'))
          );
        try {
          expect(() => {
            bootHeld = createDefaultWorkerControlGateway(coreDb, undefined, storage);
          }, 'boot returns a Worker Control gateway after the admitted read throws').not.toThrow();
          await bootHeld!.waitForRestore();
        } finally {
          read.mockRestore();
        }
        expect(bootHeld?.restoreHeld()).toBe(true);
        expect(() => bootHeld!.registerSession(packageBeforeRestore)).toThrow(
          expect.objectContaining({ code: 'worker_observation_storage_unavailable', status: 503 })
        );
        await expect(bootHeld!.authenticatePackageToken(`Bearer ${token}`)).rejects.toThrow(
          expect.objectContaining({ code: 'worker_control_unauthorized', status: 401 })
        );
      }

      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => configuration,
        ...(bootHeld ? { workerControlGateway: bootHeld } : {}),
      });
      const registration = vi.spyOn(native.workerControlGateway, 'registerSession');
      const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
      const requestId = testEntityId('tu', `held-restore-request-${held}`).slice(3);
      const attemptId = testEntityId('attempt', `held-restore-${held}`);
      const sessionId = testEntityId('launch', `held-restore-${held}`);
      let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
      try {
        const { turn } = await createNativeCommandTurn(
          store,
          { requestId, agentId: manifest.id },
          workspaceId,
          threadId,
          'Admit a new Worker.',
          { kind: 'user', id: ownerUserId },
          null,
          { status: 'pending', executorKind: 'worker' }
        );
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:held-restore-${held}`,
          requestId,
          requestedAgentId: manifest.id,
          workspaceId,
          threadId,
          turnId: turn.id,
          text: 'Admit a new Worker.',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        const backend = native.executor.executionBackend as WorkerGovernanceBackend;
        if (!held) {
          admitted = await native.admitTurn(entry, {
            attemptId,
            launchId: sessionId,
            candidateLaunchId: sessionId,
          });
          expect(native.effects.length).toBeGreaterThan(0);
          expect(registration).toHaveBeenCalled();
          expect(store.getTurnById(turn.id).status).toBe('running');
          expect(await backend.inspectMaterializationCapacity?.(admitted.pkg)).toBe(
            'capacity-saturated'
          );
          await admitted.complete();
          expect(requireSchedulerExecutionAttempt(coreDb, attemptId).phase).toBe('closed');
          expect(await backend.inspectMaterializationCapacity?.(admitted.pkg)).toBe('available');
          const hold = vi.spyOn(native.workerControlGateway, 'restoreHeld').mockReturnValue(true);
          try {
            expect(await backend.inspectMaterializationCapacity?.(admitted.pkg)).toBe(
              'capacity-saturated'
            );
          } finally {
            hold.mockRestore();
          }
          return;
        }

        const before = requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId);
        const dispatch = await runSchedulerDispatchLoop({
          coreDb,
          store,
          turnExecutor: native.executor,
          executionBackend: backend,
          agentManifests: configuration.agentManifests,
          gatewayConfig: configuration.gatewayConfig,
          providerRegistry: configuration.providerRegistry,
          workspaceConfigs: configuration.workspaceConfigs,
          workspaceMcpServerCatalogs: configuration.workspaceMcpServerCatalogs,
          maxDispatches: 1,
          createAttemptId: () => attemptId,
          createLaunchId: () => sessionId,
        }).catch((error: unknown) => error);
        expect(native.effects).toHaveLength(0);
        expect(commands).not.toHaveBeenCalled();
        expect(registration).not.toHaveBeenCalled();
        expect(await readAdmittedResidentWorker(coreDb, { workspaceId, threadId })).toBeNull();
        expect(await readAdmittedBackendSession(coreDb, attemptId)).toBeNull();
        expect(dispatch).toMatchObject({
          startedTurns: [],
          terminalResult: { status: 'queued', reason: 'backend-busy' },
        });
        expect(store.getTurnById(turn.id)).toMatchObject({ id: turn.id, status: 'pending' });
        expect(store.getTurnLineage(store.getTurnById(turn.id))?.launchId).toBeNull();
        expect(requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId)).toEqual(before);
        expect(requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
          phase: 'closed',
          terminalCause: 'backend-busy',
        });
      } finally {
        await admitted?.cleanup();
        const peer = native.restore();
        await (held ? Promise.resolve(peer).catch(() => undefined) : peer);
      }
    });
  });
});
