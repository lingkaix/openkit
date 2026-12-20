import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { expect, onTestFinished } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
  type RuntimeConfigSnapshot,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import type { PolicyInterception } from '../policy/interception.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import type { ResolveAgentEnvironmentPackageInput } from '../runtime/agent-environment.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import {
  buildSchedulerRetirementSelection,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithFence,
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
  markSchedulerExecutionAttemptClosing,
} from '../runtime/execution-attempts.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { requireNanoHostExecutionAttempt } from '../runtime/nanohost-attempt-records.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
import { recordWorkerBackendTeardownEvidence } from '../runtime/runtime-evidence.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import {
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from '../runtime/worker-backend-sessions.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import {
  type WorkerGovernanceBackend,
  workerCredentialFileBinding,
} from '../runtime/worker-governance-backend.js';
import {
  beginWorkerTurnJournalStep,
  endWorkerTurnJournalRelease,
  endWorkerTurnJournalStep,
  endWorkerTurnMaterialization,
  prepareWorkerTurnJournalIntents,
} from '../runtime/worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-bindings.js';
import { workerTurnTerminalPublication } from '../runtime/worker-turn-failure.js';
import { recordWorkspaceBackendHandoff } from '../runtime/workspace-backend-handoff.js';
import {
  buildWorkspaceInputSnapshots,
  buildWorkspaceMaterializationRecords,
} from '../runtime/workspace-materializer.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import type { CoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker, workspaceDbPath } from '../storage/fs-layout.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { nanoHostWorkerLineage } from '../storage/nanohost-worker-binding.js';
import { readPublishedTurnRun } from '../storage/work-turn-admission-read.js';
import type { VaultBackend } from '../vault/vault-backend.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  testNanoHostRecoveryJoins,
} from './admitted-nanohost.js';
import { createTestAgentSetup } from './agent-environment.js';
import { createDemoWorkspaceForUser } from './demo-store.js';
import { testEntityId } from './entity-ids.js';
import { ensureLocalUser } from './local-user.js';
import {
  dispatchNanoHostHarnessOperation,
  settleNanoHostHarnessOperation,
} from './nanohost-harness.js';
import { retainPreparedTestNanoHostSubmission } from './nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from './native-environment.js';
import { publishNativeTaskFixturePolicy } from './native-task-admission.js';
import { notebookImportFixture } from './notebook-import.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './release-identity.js';
import { createTestQueueEntry } from './scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  createStockDetachedWriterHost,
  stockCreateReceipt,
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
  withStockIdleDeleteReception,
} from './stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
  openTestNativeCore,
  shutdownControlStoreWorkerClient,
} from './store.js';
import { admitTestWorkerTurn } from './thread-session-report.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

export const SUPPLY_RESIDENT_EPOCH = TEST_NANOHOST_PHYSICAL_EPOCH;
export const STANDARD_IMAGE_DEFAULTS_DIGEST =
  'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';

/** Standard NanoHost image inspection result matching TEST_WORKER_RELEASE_IDENTITY. */
export function standardNanoHostImageInspection(request: NanoHostSessionEffectRequest) {
  return {
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    digest:
      typeof request.input.imageDigest === 'string'
        ? request.input.imageDigest
        : `sha256:${'a'.repeat(64)}`,
    environmentDefaults: {
      defaultsDigest: STANDARD_IMAGE_DEFAULTS_DIGEST,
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
}

/** Publishes the Worker's final status through the admitted Native owner, as the Worker Control route does. */
export async function publishResidentWorkerFinal(
  coreDb: CoreDb,
  attemptId: string,
  terminalData: Parameters<
    NonNullable<ReturnType<typeof currentAdmittedTestNanoHostOwner>>['workerControlFinalStatus']
  >[0]['payload']['terminalData'] = {
    status: 'completed',
    stopReason: 'completed',
    evidenceManifestDigests: {},
  },
  acceptedAt = '2026-09-06T00:00:01.000Z',
  sequence = 1
) {
  const original = readRetainedNanoHostSubmission(coreDb, attemptId);
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!original || !owner) {
    throw new Error('Fixture final has no original Core grant or admitted owner.');
  }
  const submitted = await requireNanoHostExecutionAttempt(coreDb, attemptId);
  const tokenHash = submitted.workerControlTokenHash;
  if (!tokenHash) throw new Error('Fixture final has no issued Worker control token.');
  await owner.workerControlFinalStatus({
    lineage: nanoHostWorkerLineage(original),
    sandboxBindingRef: original.lease.grant.bindingRef!,
    tokenHash,
    payload: { terminalData, acceptedAt, eventAcceptedAt: acceptedAt, sequence },
  });
}

/** Records the Workspace owner's original materialization evidence before NanoHost acknowledges handoff. */
export async function publishResidentWorkspaceHandoff(
  coreDb: CoreDb,
  environmentPackage: AgentEnvironmentPackage,
  materialization: Parameters<WorkerGovernanceBackend['prepareLaunch']>[0]
) {
  const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
  try {
    const createdAt = environmentPackage.createdAt;
    const backendKind = 'openshell';
    const inputSnapshots = buildWorkspaceInputSnapshots({
      backendKind,
      backendCapabilities: materialization.requiredCapabilities,
      createdAt,
      environmentPackage,
    }).map((snapshot) => {
      const commit = materialization.workspaceBaseCommits?.[snapshot.resourceId];
      return commit ? { ...snapshot, base: { ...snapshot.base, commit } } : snapshot;
    });
    await recordWorkspaceBackendHandoff(
      workspaceDb,
      inputSnapshots,
      buildWorkspaceMaterializationRecords({
        createdAt,
        inputSnapshots,
        materialization: { ...materialization, backendKind },
      })
    );
  } finally {
    closeTestCoreDb(workspaceDb);
  }
}

/**
 * Closes one submitted admitted NanoHost attempt in the executor's order:
 * Core closing tuple -> Native closeout stages -> release -> closeWithFence.
 */
export async function closeAdmittedResidentAttempt(
  coreDb: CoreDb,
  attemptId: string,
  options: {
    outcomeRef?: string | null;
    releaseOwner: Pick<WorkerGovernanceBackend, 'release'>;
    cleanup?: () => Promise<void>;
  }
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  const current = requireSchedulerExecutionAttempt(coreDb, attemptId);
  if (current.phase === 'closed') return current;
  if (!current.operationId) {
    await options.cleanup?.();
    return closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
      attemptId,
      cause: 'worker-final-phase',
      noOutstandingEffects: true,
    });
  }
  const closing =
    current.phase === 'closing'
      ? current
      : await markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId,
          cause: 'worker-final-phase',
          outcomeRef: options.outcomeRef ?? null,
        });
  if (owner) {
    const advance = async (
      stage: 'cleanup-pending' | 'physical-cleaned' | 'workspace-handoff' | 'cleaned',
      cleanupResult?: Extract<
        Parameters<typeof owner.classifyRecovery>[0],
        { kind: 'transition' }
      >['cleanupResult']
    ) => {
      const closeout = await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-closeout', [
        attemptId,
      ]);
      if (!closeout) throw new Error(`Fixture closeout ${stage}: core-closeout is unavailable.`);
      const expected = {
        lease: closeout.lease,
        expectedSession: closeout.session,
        expectedRecovery: closeout.proof,
        observedAt: new Date().toISOString(),
      };
      const result = await owner.classifyRecovery(
        stage === 'workspace-handoff'
          ? { ...expected, kind: stage }
          : stage === 'cleaned'
            ? { ...expected, kind: 'finish-cleanup' }
            : {
                ...expected,
                kind: 'transition',
                toState: stage,
                target: closeout.target,
                ...(cleanupResult ? { cleanupResult } : {}),
              }
      );
      if (result.state !== 'ready') throw new Error(`Fixture closeout ${stage}: ${result.reason}`);
      return result.value;
    };
    let session = await readAdmittedBackendSession(coreDb, attemptId);
    if (session && session.state !== 'cleaned') {
      if (!['cleanup-pending', 'cleanup-failed', 'physical-cleaned'].includes(session.state)) {
        session = await advance('cleanup-pending');
      }
      if (session.state !== 'physical-cleaned') {
        if (!options.cleanup) throw new Error('Fixture closeout has no original cleanup owner.');
        const store = new FsStore({ dataRoot: coreDb.dataRoot });
        const workspace = { dataRoot: coreDb.dataRoot, workspaceId: session.workspaceId };
        const original = await beginWorkerTurnJournalStep(
          store,
          workspace,
          session.turnId,
          'inspect-cleanup',
          undefined,
          closing
        );
        await options.cleanup();
        await endWorkerTurnJournalStep(store, workspace, original, 'completed', [
          session.backendSessionId,
        ]);
        session = await advance('physical-cleaned', {
          kind: 'workspace-cleaned',
          step: {
            execution: original.execution.ref as {
              owner: { kind: 'workspace'; workspaceId: string };
              executionId: string;
            },
            stepId: original.stepId,
          },
          invocationId: original.control.invocationId,
        });
      }
      if (session.workspaceHandoffState !== 'complete')
        session = await advance('workspace-handoff');
      await advance('cleaned');
    }
  }
  const proof = {
    terminalHandoff: true,
    output: true,
    evidence: true,
    outsideWorkspaceCollection: true,
    integrationDrain: true,
    routesRevoked: true,
  } as const;
  const correlation = schedulerExecutionCorrelation(closing);
  const released = await options.releaseOwner.release({ ...correlation, proof });
  expect(released.state).toBe('released');
  const closed = await closeSchedulerExecutionAttemptWithFence(coreDb, {
    correlation,
    fenceRef: released.fenceRef!,
    proof,
  });
  const finalSession = await readAdmittedBackendSession(coreDb, attemptId);
  if (owner && options.cleanup && finalSession) {
    const workspace = createTestWorkspaceDb(coreDb.dataRoot, finalSession.workspaceId);
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    try {
      await endWorkerTurnMaterialization(
        store,
        workspace,
        finalSession.turnId,
        'completed',
        [],
        finalSession.attemptId
      );
      for (const operation of [
        'worker.collect.transcript',
        'worker.collect.capture',
        'worker.collect.publication',
      ]) {
        const intent = await beginWorkerTurnJournalStep(
          store,
          workspace,
          finalSession.turnId,
          'collect',
          {
            operation,
            requestId: finalSession.turnId,
            sequence: null,
            bindingRef: finalSession.sandboxBindingRef,
          },
          closed
        );
        await endWorkerTurnJournalStep(store, workspace, intent, 'completed');
      }
      const completedAt = new Date().toISOString();
      recordWorkerBackendTeardownEvidence(workspace, {
        ...finalSession,
        backendType: finalSession.backendKind,
        completedAt,
        placement: 'local',
        workerImage: null,
        outcome: 'succeeded',
      });
      if (store.getTurnById(finalSession.turnId).status !== 'completed') {
        await store.completeTurn(
          finalSession.turnId,
          {
            completedAt,
            error: null,
            status: 'completed',
          },
          {
            ...(await workerTurnTerminalPublication(
              workspace,
              finalSession.turnId,
              'completed',
              finalSession.attemptId
            )),
            stopReason: 'completed',
          }
        );
      }
      await endWorkerTurnJournalRelease(store, workspace, finalSession.turnId, released.fenceRef!, {
        attemptId: finalSession.attemptId,
      });
      await owner.releaseTerminalScopes(finalSession.attemptId, released.fenceRef!);
    } finally {
      closeTestCoreDb(workspace);
    }
  }
  return closed;
}

export interface AdmitSupplyResidentOptions {
  scope?: Partial<
    Pick<AgentEnvironmentPackage['scope'], 'workspaceId' | 'threadId' | 'launchId' | 'turnId'>
  >;
  additionalWorkspaces?: ReadonlyArray<{ readonly workspaceId: string; readonly threadId: string }>;
  attemptId?: string;
  agentSetup?: ReturnType<typeof createTestAgentSetup>;
  capacity?: number;
  providerAccessShapes?: NonNullable<
    ReturnType<typeof loadRuntimeConfig>['gatewayConfig']['providerAccessShapes']
  >;
  workspaceDataSourceCatalog?: ResolveAgentEnvironmentPackageInput['workspaceDataSourceCatalog'];
  onSourceAuthorityRead?: () => void;
  gitBaseline?: { commit: string; tree: string };
  admittedHarnessPeer?: boolean;
  nativeValues?: Record<string, string>;
  inspection?: 'unavailable' | 'stale';
  effects?: NanoHostSessionEffectRequest[];
  vaultBackend?: () => VaultBackend;
  policyInterception?: PolicyInterception;
  onImport?: (request: NanoHostSessionEffectRequest) => Promise<Record<string, unknown>>;
  materializationContext?: (input: {
    coreDb: CoreDb;
    environmentPackage: AgentEnvironmentPackage;
  }) => Promise<Parameters<WorkerGovernanceBackend['materialize']>[1]>;
  beforeSubmit?: (input: {
    coreDb: CoreDb;
    environmentPackage: AgentEnvironmentPackage;
    backend: WorkerGovernanceBackend;
    runtime: ReturnType<typeof createConfiguredWorkerLifecycleRuntime>;
    materialization: Awaited<ReturnType<WorkerGovernanceBackend['materialize']>>;
  }) => Promise<void>;
  configurePackage?: (
    environmentPackage: AgentEnvironmentPackage,
    coreDb: CoreDb
  ) => void | Promise<void>;
  onCollection?: (request: NanoHostSessionEffectRequest) => Promise<Record<string, unknown>>;
  onExport?: (request: NanoHostSessionEffectRequest) => Promise<Record<string, unknown>>;
  finishAfterLiveCheck?: boolean;
  finalSequence?: number;
  beforeResidentRelease?: (input: {
    backend: WorkerGovernanceBackend;
    coreDb: CoreDb;
    attemptId: string;
    integrationRef: string;
    sandboxBindingRef: string;
    environmentPackage: AgentEnvironmentPackage;
    session: unknown;
    effects: NanoHostSessionEffectRequest[];
  }) => Promise<void>;
  wholeSandboxCleanup?: boolean;
  oneShotExposedStop?: boolean;
  beforeFinalStatus?: (input: {
    backend: WorkerGovernanceBackend;
    turnExecutor: ReturnType<typeof createConfiguredWorkerLifecycleRuntime>['turnExecutor'];
    coreDb: CoreDb;
    environmentPackage: AgentEnvironmentPackage;
    session: unknown;
  }) => Promise<void>;
  beforeFirstTurn?: (input: {
    coreDb: CoreDb;
    environmentPackage: AgentEnvironmentPackage;
    integrationRef: string;
    effects: NanoHostSessionEffectRequest[];
  }) => Promise<void>;
}

/**
 * Admits one clean, zero-SQLite NanoHost resident through real Core, Policy, Workspace,
 * and NanoHost owner interfaces.
 */
export async function admitSupplyResident(label: string, options: AdmitSupplyResidentOptions = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-supply-resident-${label}-`));
  const coreDb = createTestCoreDb(dataRoot);
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    await disposeTestStore(dataRoot);
    closeTestCoreDb(coreDb);
  };
  onTestFinished(cleanup);

  await openTestNativeCore(coreDb);
  const userId = ensureLocalUser(coreDb);
  const workspaceId = options.scope?.workspaceId ?? testEntityId('ws', `workspace_${label}`);
  const threadId = options.scope?.threadId ?? testEntityId('th', `thread_${label}`);
  const launchId = options.scope?.launchId ?? testEntityId('launch', `as_${label}`);
  const turnId = options.scope?.turnId ?? testEntityId('tu', `turn_${label}`);
  const attemptId = options.attemptId ?? testEntityId('attempt', `lease_${label}`);
  const sandboxBindingRef = `sandbox-binding:${label}`;
  const snapshotId = `snapshot_${label}`;

  const store = new FsStore({ dataRoot });
  const fixture = createDemoWorkspaceForUser(userId);
  await store.importWorkspaceSnapshot({
    workspace: {
      ...fixture.workspace,
      id: workspaceId,
      counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
    },
    threads: [{ ...fixture.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
    turns: [],
    knowledge: [],
    itemRevisions: [],
    artifacts: [],
    turnEvents: [],
    ...notebookImportFixture({
      workspaceId,
      knowledge: [],
      userId,
    }),
  });
  for (const extra of options.additionalWorkspaces ?? []) {
    await store.importWorkspaceSnapshot({
      workspace: {
        ...fixture.workspace,
        id: extra.workspaceId,
        counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
      },
      threads: [
        {
          ...fixture.thread,
          id: extra.threadId,
          owner: { kind: 'workspace', workspaceId: extra.workspaceId },
        },
      ],
      turns: [],
      knowledge: [],
      itemRevisions: [],
      artifacts: [],
      turnEvents: [],
      ...notebookImportFixture({
        workspaceId: extra.workspaceId,
        knowledge: [],
        userId,
      }),
    });
  }
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
  for (const extra of options.additionalWorkspaces ?? []) {
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: userId,
      workspaceId: extra.workspaceId,
    });
  }
  await shutdownControlStoreWorkerClient();
  await openTestNativeCore(coreDb);

  const agentSetup = options.agentSetup ?? createTestAgentSetup();
  const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const target = await recordTestNativeRuntimeTarget(coreDb, `target_${label}`, {
    identityId: `identity_${label}`,
    deploymentId,
    physicalEpoch: SUPPLY_RESIDENT_EPOCH,
  });

  const buildRuntimeConfig = (): RuntimeConfigSnapshot => {
    const base = loadRuntimeConfig(dataRoot);
    if (options.workspaceDataSourceCatalog) {
      options.onSourceAuthorityRead?.();
    }
    return createInMemoryRuntimeConfigSnapshot({
      ...base,
      dataRoot,
      ...(options.capacity !== undefined
        ? {
            openKitConfig: {
              ...base.openKitConfig,
              nanohost: {
                ...(base.openKitConfig.nanohost as NonNullable<typeof base.openKitConfig.nanohost>),
                maxActiveTurnsPerSandbox: options.capacity,
              },
            },
          }
        : {}),
      ...(options.providerAccessShapes !== undefined
        ? {
            gatewayConfig: {
              ...base.gatewayConfig,
              providerAccessShapes: options.providerAccessShapes,
            },
          }
        : {}),
      ...(options.workspaceDataSourceCatalog
        ? {
            workspaceDataSourceCatalogs: [
              {
                workspaceId,
                path: 'data-sources.jsonc',
                catalog: options.workspaceDataSourceCatalog,
              },
            ],
          }
        : {}),
    });
  };
  await publishNativeTaskFixturePolicy(coreDb, buildRuntimeConfig());

  const detachedWriterHost = createStockDetachedWriterHost(coreDb);
  const effects: NanoHostSessionEffectRequest[] = options.effects ?? [];
  let integrationRef = '';
  const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
    effects.push(request);
    if (request.kind === 'image.acquire') {
      return {
        digest:
          typeof request.input.imageReference === 'string' &&
          request.input.imageReference.startsWith('sha256:')
            ? request.input.imageReference
            : `sha256:${'a'.repeat(64)}`,
      };
    }
    if (request.kind === 'image.inspect') {
      const inspection = standardNanoHostImageInspection(request);
      if (options.inspection === 'unavailable') {
        const { environmentDefaults: _defaults, ...rest } = inspection;
        return rest;
      }
      if (options.inspection === 'stale') {
        const values = { CHANGED: 'literal' };
        return {
          ...inspection,
          environmentDefaults: {
            values,
            defaultsDigest: `sha256:${createHash('sha256').update(JSON.stringify(values)).digest('hex')}`,
          },
        };
      }
      return inspection;
    }
    if (request.kind === 'sandbox.create') {
      return stockCreateReceipt(request.input, SUPPLY_RESIDENT_EPOCH).consumer;
    }
    if (request.kind === 'bridge.open') {
      const incarnationId = String(request.input.incarnationId);
      const sandboxIdentity = createHash('sha256')
        .update(`${incarnationId}\0${attemptId}`)
        .digest('hex')
        .slice(0, 24);
      integrationRef = `integration-binding-${sandboxIdentity}`;
      return { accepted: true, integrationReady: true, state: 'open' };
    }
    if (request.kind === 'bridge.close') {
      return { state: 'closed' };
    }
    if (request.kind === 'sandbox.delete') {
      return detachedWriterHost.deleted(request, SUPPLY_RESIDENT_EPOCH);
    }
    if (request.kind === 'storage.inspect') {
      return detachedWriterHost.inspect(request);
    }
    if (request.kind === 'workspace.collect') {
      if (options.onCollection) {
        const custom = await options.onCollection(request);
        return { requestId: request.requestId, ...custom };
      }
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
    }
    if (request.kind === 'reference.import') {
      if (options.onImport) return options.onImport(request);
      return { state: 'imported' };
    }
    if (request.kind === 'workspace.export' || request.kind === 'file.export') {
      if (options.onExport) return options.onExport(request);
      throw new Error(`Unexpected ${request.kind} without onExport handler.`);
    }
    throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
  };

  const baseSessionDispatch = withStockIdleDeleteReception(coreDb, {
    effect: async (requestOrConnection, carriedRequest) =>
      peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
    objectExchange: createModeledNanoHostObjectExchange({
      effect: peerEffect,
      sharedLifecycle: {
        coreDb,
        storage: nativeEnv.value,
        targetId: target.targetId,
        identityId: target.identityId,
        deploymentId,
        physicalEpoch: SUPPLY_RESIDENT_EPOCH,
        connectionGeneration: target.connectionGeneration,
        receiptStoreId: target.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID,
        reportCleanupStatus: true,
      },
    }),
    async route() {
      throw new Error('Unexpected semantic route.');
    },
  });
  const sessionDispatch: NanoHostSessionDispatch = {
    ...baseSessionDispatch,
    objectExchange: {
      ...baseSessionDispatch.objectExchange,
      async runStorageObject(request) {
        if (request.operation === 'storage.inspect' && request.retirementInspection) {
          const { operation: _operation, ...specInput } = request.spec as unknown as Record<
            string,
            unknown
          >;
          const effectRequest = {
            kind: 'storage.inspect' as const,
            requestId: request.objectId,
            input: specInput,
            retirementInspection: request.retirementInspection,
          };
          effects.push(effectRequest as unknown as NanoHostSessionEffectRequest);
          return (await detachedWriterHost.inspect(
            effectRequest as Parameters<typeof detachedWriterHost.inspect>[0]
          )) as Record<string, unknown>;
        }
        return baseSessionDispatch.objectExchange.runStorageObject(request);
      },
    },
  };

  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    coreDb,
    store,
    fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
    nanoHostRecovery: testNanoHostRecoveryJoins(nativeEnv),
    readRuntimeConfig: buildRuntimeConfig,
    ...(options.vaultBackend ? { vaultBackend: options.vaultBackend } : {}),
    ...(options.policyInterception
      ? { policyInterception: () => options.policyInterception! }
      : {}),
    env: {},
    nanoHostSessionDispatch: sessionDispatch,
    workerControlGateway: new WorkerControlGateway(),
  });
  const internalBackend = (
    runtime.turnExecutor as unknown as {
      readonly backend: WorkerGovernanceBackend & {
        bindNativeHandleRecorder(
          snapshotId: string,
          recorder: (digest: string) => void | Promise<void>
        ): Promise<void>;
        inspectTerminalHarnessSession(session: unknown): Promise<void>;
        readonly sessions: Map<string, unknown>;
      };
    }
  ).backend;
  const backend: WorkerGovernanceBackend & {
    bindNativeHandleRecorder(
      snapshotId: string,
      recorder: (digest: string) => void | Promise<void>
    ): Promise<void>;
    inspectTerminalHarnessSession(session: unknown): Promise<void>;
  } = internalBackend;

  const requestId = testEntityId('tu', `req_${label}`).slice(3);
  const basePackage = await resolveAgentEnvironmentPackage({
    coreDb,
    agentSetup,
    backend: { kind: 'openshell' },
    captureCoverage: { scope: 'server', value: 'off' },
    createdAt: '2026-08-21T00:00:00.000Z',
    launchId,
    requestId,
    triggerActor: { kind: 'user', id: userId },
    turn: {
      completedAt: null,
      configVersion: null,
      durationMs: null,
      error: null,
      id: turnId,
      items: [],
      startedAt: '2026-08-21T00:00:00.000Z',
      status: 'running',
      threadId,
      triggerActor: { kind: 'user', id: userId },
      owner: { kind: 'workspace', workspaceId },
    },
    turnInput: 'Supply resident fixture turn',
    workspaceCwd: '/workspace',
    workspaceRoots: [],
    ...(options.workspaceDataSourceCatalog
      ? { workspaceDataSourceCatalog: options.workspaceDataSourceCatalog }
      : {}),
  });
  delete basePackage.runtime.environment;
  const environmentPackage: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
    ...basePackage,
    snapshotId,
    extensions: {
      ...basePackage.extensions,
      openkit: {
        ...(basePackage.extensions.openkit as Record<string, unknown>),
        workerStorage: {
          workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
        },
      },
    },
  });
  if (options.nativeValues) {
    environmentPackage.runtime = {
      ...environmentPackage.runtime,
      image: {
        kind: 'build',
        arguments: {},
        argumentsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
        contextRef: 'build-context://empty/v1',
        contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        input: {
          kind: 'dockerfile',
          content: 'FROM scratch\n',
          digest: `sha256:${createHash('sha256').update('FROM scratch\n').digest('hex')}`,
        },
        egress: [{ host: 'example.com', port: 443 }],
        layerLimit: 128,
        outputLimitBytes: 1024 * 1024,
        timeLimitSeconds: 60,
      },
      environment: {
        imageDigest: `sha256:${'a'.repeat(64)}`,
        defaultsDigest: STANDARD_IMAGE_DEFAULTS_DIGEST,
        values: options.nativeValues,
      },
    };
  }

  await options.configurePackage?.(environmentPackage, coreDb);
  const effectiveSnapshotId = environmentPackage.snapshotId;

  // Re-publish Policy if configurePackage created workspace.jsonc or changed config.
  await publishNativeTaskFixturePolicy(coreDb, buildRuntimeConfig());

  // Ensure the product Turn exists before staging journal intents.
  let existingTurn: ReturnType<FsStore['getTurnById']> | undefined;
  try {
    existingTurn = store.getTurnById(turnId);
  } catch {
    existingTurn = undefined;
  }
  if (!existingTurn) {
    await store.createTurn(
      workspaceId,
      threadId,
      'Supply resident fixture turn',
      environmentPackage.scope.triggerActor,
      null,
      {
        turnId,
        status: 'pending',
        agentId: environmentPackage.agent.agentId,
        executorKind: 'worker',
        captureCoverage: { scope: 'server', value: 'off' },
        agentAdmission: {
          threadId,
          scopeKind: 'chat',
          scopeRef: threadId,
          originalKey: `chat:${turnId}`,
        },
      }
    );
  }

  const queueEntryId = `queue:${attemptId}`;
  let entry: Awaited<ReturnType<typeof createTestQueueEntry>>;
  try {
    entry = requireSchedulerAdmissionEntry(coreDb, queueEntryId);
  } catch {
    entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId,
      requestId: environmentPackage.scope.requestId ?? null,
      requestedAgentId: environmentPackage.agent.agentId,
      workspaceId,
      threadId,
      turnId,
      text: 'Supply resident fixture turn',
      triggerActor: environmentPackage.scope.triggerActor,
    });
  }

  await withWorkerWorkspaceMembership(
    coreDb,
    { mode: 'workspace', workspaceId, listMembers: true },
    async () => {
      const created = await createSchedulerExecutionAttemptAsync(coreDb, {
        attemptId,
        entry,
        preparationInput: { admission: entry },
        now: () => new Date().toISOString(),
      });
      await bindSchedulerExecutionAttemptSession(coreDb, {
        attemptId: created.attemptId,
        launchId,
        now: () => new Date().toISOString(),
      });
      const retirementSelection = buildSchedulerRetirementSelection(
        entry,
        environmentPackage,
        null,
        null
      );
      await finalizeSchedulerExecutionAttemptInput(coreDb, {
        attemptId: created.attemptId,
        inputRef: effectiveSnapshotId,
        bindingRef: sandboxBindingRef,
        ...(retirementSelection ? { retirementSelection } : {}),
        now: () => new Date().toISOString(),
      });
    }
  );

  const planned = await backend.planSession(environmentPackage);
  const wsDb = createTestWorkspaceDb(dataRoot, workspaceId);
  try {
    await recordAgentEnvironmentPackageSnapshot(wsDb, {
      environmentPackage,
      createdAt: environmentPackage.createdAt,
    });
    const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
    const journalIntents = await prepareWorkerTurnJournalIntents(
      wsDb,
      environmentPackage,
      attempt,
      {
        backendKind: planned.backendKind,
        targetId: planned.runtimeTargetId,
        allocationRef: attempt.bindingRef,
      }
    );
    await store.updateTurn(
      turnId,
      { agentId: environmentPackage.agent.agentId },
      { journalIntents }
    );
  } finally {
    closeTestCoreDb(wsDb);
  }

  const backendLineage =
    environmentPackage.runtime.image.kind === 'build'
      ? {
          kind: 'build' as const,
          buildArgumentsDigest: environmentPackage.runtime.image.argumentsDigest,
          buildContextDigest: environmentPackage.runtime.image.contextDigest,
          buildInputDigest: environmentPackage.runtime.image.input.digest,
          resultingImageDigest:
            environmentPackage.runtime.environment?.imageDigest ?? `sha256:${'a'.repeat(64)}`,
        }
      : { kind: 'reference' as const, imageRef: environmentPackage.runtime.image.ref };
  await recordWorkerBackendSessionMaterializing(coreDb, {
    identity: planned,
    backendVersion: '0.0.99',
    backendLineage,
    lineage: { workspaceId, threadId, turnId },
    sandboxBindingRef,
  });

  const privateContext = await options.materializationContext?.({ coreDb, environmentPackage });
  const materialization = await backend
    .materialize(environmentPackage, {
      ...privateContext,
      dataRoot,
      workspaceRoots: [],
      sandboxBindingRef,
    })
    .catch(async (error) => {
      await cleanup();
      throw error;
    });

  const readyDigest = 'a'.repeat(64);
  const recordedDigests: string[] = [];
  await backend.bindNativeHandleRecorder(effectiveSnapshotId, (digest) => {
    recordedDigests.push(digest);
  });

  const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
  const settleNext = async (
    operation:
      | 'session.open'
      | 'turn.start'
      | 'session.inspect'
      | 'session.close'
      | 'harness.drain'
      | 'turn.interrupt',
    body: Readonly<Record<string, unknown>>,
    disposition: 'succeeded' | 'refused' = 'succeeded'
  ) => {
    const writer = options.admittedHarnessPeer ? owner.harnessTurnLifecycle : undefined;
    const dispatch = (input: Parameters<typeof dispatchNanoHostHarnessOperation>[1]) =>
      writer ? writer.dispatch(input) : dispatchNanoHostHarnessOperation(coreDb, input);
    let command = integrationRef
      ? await dispatch({ sandboxIntegrationBindingRef: integrationRef })
      : null;
    for (let i = 0; !command && i < 160; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (integrationRef) {
        command = await dispatch({ sandboxIntegrationBindingRef: integrationRef });
      }
    }
    if (!command || command.operation !== operation) {
      throw new Error(
        `Expected queued ${operation} Harness command, received ${command?.operation ?? 'none'}.`
      );
    }
    await runtime.acceptNanoHostHarnessCommand(command);
    const result = {
      body,
      disposition,
      harnessInstanceId: command.harnessInstanceId,
      operationId: command.operationId,
      schemaVersion: 2 as const,
      sequence: command.sequence,
    };
    const timestamp = writer ? new Date().toISOString() : '2026-09-06T00:00:01.000Z';
    const settlement = writer
      ? await writer.settle({
          result,
          sandboxIntegrationBindingRef: integrationRef,
          timestamp,
        })
      : await settleNanoHostHarnessOperation(coreDb, {
          result,
          sandboxIntegrationBindingRef: integrationRef,
          timestamp,
        });
    if (writer) {
      expect(settlement).toBe('settled');
      await runtime.acceptNanoHostHarnessResult(result, {
        disposition: 'settled',
        completedAt: timestamp,
      });
    } else {
      await runtime.acceptNanoHostHarnessResult(result);
    }
    return command;
  };

  await options.beforeSubmit?.({
    coreDb,
    environmentPackage,
    backend,
    runtime,
    materialization,
  });
  if (options.admittedHarnessPeer) {
    await publishResidentWorkspaceHandoff(coreDb, environmentPackage, materialization);
  }

  const credentialBindings = privateContext?.runtimeFileCredentials?.map(
    workerCredentialFileBinding
  );
  const currentSession = await readAdmittedBackendSession(coreDb, attemptId);
  if (currentSession?.state === 'materializing') {
    await transitionWorkerBackendSessionState(coreDb, {
      attemptId,
      fromState: 'materializing',
      toState: 'materialized',
    });
  }
  if (currentSession && currentSession.workspaceHandoffState !== 'complete') {
    await owner.backendSession({ kind: 'handoff', attemptId });
  }

  const launch = (async () => {
    const wsPrepare = createTestWorkspaceDb(dataRoot, workspaceId);
    try {
      await backend.prepareLaunch(materialization, wsPrepare);
    } finally {
      closeTestCoreDb(wsPrepare);
    }
    retainPreparedTestNanoHostSubmission(coreDb, {
      admission: entry,
      attemptId,
      targetId: target.targetId,
      generation: String(target.connectionGeneration),
      observedAt: new Date().toISOString(),
      authorityRefs: [
        entry.queueEntryId,
        commandInputHash({
          runtimeTargetId: target.targetId,
          identityId: target.identityId,
          deploymentId,
          physicalEpoch: SUPPLY_RESIDENT_EPOCH,
          connectionGeneration: target.connectionGeneration,
          workspaceId,
          threadId,
          launchId,
        }),
      ],
    });
    const submissionAttempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
    return backend.submit({
      ...schedulerExecutionCorrelation(submissionAttempt),
      deadline: submissionAttempt.deadline!,
      ...(credentialBindings ? { credentialBindings } : {}),
    });
  })();
  void launch.catch(() => undefined);

  const opening = settleNext('session.open', {
    ...(options.gitBaseline ? { workspaceGitBaseline: options.gitBaseline } : {}),
    maxActiveTurns: options.capacity ?? 20,
    nativeHandleDigest: null,
    nativeHandleState: 'pending',
    state: 'open',
  });
  const initialOpen = await (options.admittedHarnessPeer
    ? Promise.race([opening, launch.then(() => opening)])
    : opening);
  if (options.nativeValues) {
    expect(initialOpen.body.nativeEnvironment).toEqual(options.nativeValues);
  }
  await options.beforeFirstTurn?.({
    coreDb,
    environmentPackage,
    integrationRef,
    effects,
  });
  await Promise.race([
    settleNext('turn.start', {
      nativeHandleDigest: null,
      nativeHandleState: 'pending',
      state: 'started',
    }),
    launch,
  ]);
  await launch;

  await options.beforeFinalStatus?.({
    coreDb,
    environmentPackage,
    backend,
    turnExecutor: runtime.turnExecutor,
    session: internalBackend.sessions.get(effectiveSnapshotId),
  });

  const recordResidentT1IfMissing = async (reportDigest?: string) => {
    const residentTurn = store.getTurnById(turnId);
    if (residentTurn.status !== 'pending') return;
    const retainedStorage = materialization.retainedStorage;
    if (!retainedStorage) return;
    const alreadyAdmitted =
      readPublishedTurnRun(workspaceDbPath(dataRoot, workspaceId), {
        workspaceId,
        threadId,
        turnId,
      }) !== null;
    if (!alreadyAdmitted) {
      admitTestWorkerTurn(store, residentTurn, launchId, {
        attemptId,
        environmentPackageSnapshotId: effectiveSnapshotId,
        retainedStorage: {
          storageRef: retainedStorage.storageRef,
          workSlotRef:
            retainedStorage.workSlotRef ?? workerStorageDefaultWorkSlotRef(workspaceId, threadId),
          attachmentGeneration: retainedStorage.attachmentGeneration,
        },
        ...(reportDigest ? { reportDigest } : {}),
      });
    }
  };

  if (options.finishAfterLiveCheck) {
    await recordResidentT1IfMissing();
    return {
      runtime,
      backend,
      coreDb,
      dataRoot,
      store,
      userId,
      attemptId,
      launchId,
      sandboxBindingRef,
      integrationRef,
      environmentPackage,
      readyDigest,
      settleNext,
      sessionDispatch,
      session: internalBackend.sessions.get(effectiveSnapshotId),
      effects,
      cleanup,
    };
  }

  await publishResidentWorkerFinal(coreDb, attemptId, undefined, undefined, options.finalSequence);
  const inspection = backend.inspectTerminalHarnessSession(
    internalBackend.sessions.get(effectiveSnapshotId)
  );
  await settleNext('session.inspect', {
    childState: 'running',
    cleanupState: 'clean',
    nativeHandleDigest: readyDigest,
    nativeHandleState: 'ready',
    state: 'open',
  });
  await inspection;
  expect(recordedDigests).toEqual([readyDigest]);
  await recordResidentT1IfMissing(readyDigest);
  if (options.beforeResidentRelease) {
    await options.beforeResidentRelease({
      backend,
      coreDb,
      attemptId,
      integrationRef,
      sandboxBindingRef,
      environmentPackage,
      session: internalBackend.sessions.get(effectiveSnapshotId),
      effects,
    });
  }
  await closeAdmittedResidentAttempt(coreDb, attemptId, {
    outcomeRef: null,
    releaseOwner: backend,
    cleanup: async () =>
      backend.cleanupSession(
        await backend.planSession(environmentPackage),
        options.wholeSandboxCleanup ? { failedCloseout: false, wholeSandbox: true } : undefined
      ),
  });
  const readyHandles = await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [
    sandboxBindingRef,
  ]);
  expect(
    readyHandles.map((handle) => ({
      launchId: handle.launchId,
      digest: handle.nativeHandleDigest,
    }))
  ).toEqual(
    options.wholeSandboxCleanup || options.oneShotExposedStop
      ? []
      : [{ launchId, digest: readyDigest }]
  );
  return {
    runtime,
    backend,
    coreDb,
    dataRoot,
    store,
    userId,
    attemptId,
    launchId,
    sandboxBindingRef,
    integrationRef,
    environmentPackage,
    readyDigest,
    settleNext,
    sessionDispatch,
    effects,
    cleanup,
  };
}
