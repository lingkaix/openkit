// Contract: docs/core/runtime-model.md and docs/core/workspace-authority.md: worker storage
// admission honors nonmember server-admin leases, post-load Workspace membership and deletion
// mutations, Knowledge-free shared Thread admission, named Thread Policy revocation, and
// post-reservation-ACK contributor rechecks.
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  planSessionWorkspaceMaterialization,
  type SessionWorkspaceMaterializationPlan,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attemptActionOwners from '../scheduler-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { coreDbPath } from '../storage/fs-layout.js';
import { archiveWorkspace } from '../storage/workspace-lifecycle.js';
import {
  currentAdmittedTestNanoHostOwner,
  currentAdmittedTestNanoHostStorage,
  readAdmittedNanoHostNamed,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import {
  createDemoStore,
  createDemoWorkspaceForUser,
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
  readFactoryStorageBinding,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import {
  createNativeTaskAdmissionFixture,
  publishNativeTaskFixturePolicy,
} from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { operationRequest } from '../test-support/operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { managedThreadPolicy } from '../test-support/resource-policy.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  stockCreateReceipt,
  stockExactStopProof,
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
  withStockIdleDeleteReception,
} from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { standardNanoHostImageInspection } from '../test-support/worker-supply-resident.js';
import {
  readPublishedWorkspaceRevision,
  recordWorkspaceOwnerMembership,
} from '../test-support/workspace-membership.js';
import {
  createPlacementTestAccount,
  readOwnerMembershipRow,
} from '../test-support/workspace-membership-location.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { recordWorkerBackendSessionMaterializing } from './worker-backend-sessions.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';
import * as storageOwners from './worker-storage-bindings.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';

async function prepareNonmemberAdminWorkerStorage(label: string) {
  const coreDb = await createNativeFactoryCoreDb(`openkit-storage-contributor-${label}-`);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    closeTestCoreDb(coreDb);
    rmSync(coreDb.dataRoot, { recursive: true, force: true });
  });

  const effects: NanoHostSessionEffectRequest[] = [];
  const hooks: { onInspect?: () => void } = {};
  const adminUserId = 'usr_00000000-0000-7608-82c1-24d471dc8ebe';
  const ownerUserId = 'usr_00000000-0000-7616-b399-55d24068709b';
  const tokenId = `token_${label}`;
  const workspaceId = testEntityId('ws', `workspace_${label}`);
  const threadId = testEntityId('th', `thread_${label}`);
  const turnId = testEntityId('tu', `turn_${label}`);
  const launchId = testEntityId('launch', `as_${label}`);
  const snapshotId = `aepsnap_${label}`;
  const attemptId = testEntityId('attempt', `lease-fixture:${snapshotId}`);
  const sandboxBindingRef = `lease-binding:${label}`;

  createPlacementTestAccount(coreDb, ownerUserId);
  createPlacementTestAccount(coreDb, adminUserId);

  const store = new FsStore({ dataRoot: coreDb.dataRoot });
  const demo = createDemoWorkspaceForUser(ownerUserId);
  await store.importWorkspaceSnapshot({
    workspace: {
      ...demo.workspace,
      id: workspaceId,
      counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
    },
    threads: [{ ...demo.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
    turns: [],
    knowledge: [],
    itemRevisions: [],
    artifacts: [],
    turnEvents: [],
    ...notebookImportFixture({
      knowledge: [],
      userId: ownerUserId,
      instructionReference: `storage-contributor:${label}`,
    }),
  });
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
  expect(readOwnerMembershipRow(coreDb, workspaceId, adminUserId)).toBeUndefined();

  await recordTestNativeRuntimeTarget(coreDb, `target_${label}`, {
    identityId: `identity_${label}`,
    deploymentId: `deployment_${label}`,
    physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
  });

  const setup = createTestAgentSetup({ adapter: 'codex' });
  await admitFactoryNativeEnvironment(coreDb, setup.manifest);
  const triggerActor = { kind: 'user' as const, id: adminUserId };
  const turn = await store.createTurn(
    workspaceId,
    threadId,
    'Nonmember admin worker storage fixture',
    triggerActor,
    null,
    {
      turnId,
      status: 'pending',
      agentId: setup.manifest.id,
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
  const resolved = await resolveAgentEnvironmentPackage({
    coreDb,
    agentSetup: setup,
    backend: { kind: 'openshell' },
    captureCoverage: { scope: 'server', value: 'off' },
    createdAt: '2026-08-21T00:00:00.000Z',
    launchId,
    requestId: null,
    triggerActor,
    turn,
    turnInput: 'Nonmember admin worker storage fixture',
    workspaceCwd: '/workspace',
    workspaceRoots: [],
  });
  const workSlotRef = workerStorageDefaultWorkSlotRef(workspaceId, threadId);
  const basePackage: AgentEnvironmentPackage = {
    ...resolved,
    snapshotId,
    extensions: {
      ...resolved.extensions,
      openkit: {
        ...(resolved.extensions.openkit as Record<string, unknown>),
        workerStorage: { workSlotRef },
      },
    },
  };
  const sessionWorkspace = planSessionWorkspaceMaterialization({ environmentPackage: basePackage });
  const environmentPackage = AgentEnvironmentPackageSchema.parse({
    ...basePackage,
    extensions: {
      ...basePackage.extensions,
      openkit: {
        ...(basePackage.extensions.openkit as Record<string, unknown>),
        sessionWorkspace,
      },
    },
  });

  createOpenKitAccessTokenRecord(coreDb, {
    expiresAt: '2099-01-01T00:00:00.000Z',
    ownerUserId: adminUserId,
    scope: 'server-admin',
    tokenId,
    workspaceIds: [],
  });
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:${attemptId}`,
    requestId: null,
    requestedAgentId: environmentPackage.agent.agentId,
    serverAdminTokenId: tokenId,
    workspaceId,
    threadId,
    turnId,
    text: 'Nonmember admin worker storage fixture',
    triggerActor,
  });
  await withWorkerWorkspaceMembership(coreDb, { mode: 'workspace', workspaceId }, () =>
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId,
      launchId,
      inputRef: environmentPackage.snapshotId,
      bindingRef: sandboxBindingRef,
      sessionCompatibilityKey: (sessionWorkspace as SessionWorkspaceMaterializationPlan)
        .compatibilityKey.digest,
      now: () => new Date().toISOString(),
    })
  );

  const currentConfiguration = createInMemoryRuntimeConfigSnapshot({
    dataRoot: coreDb.dataRoot,
    workspaceConfigs: loadRuntimeConfig(coreDb.dataRoot).workspaceConfigs,
  });
  await publishNativeTaskFixturePolicy(coreDb, currentConfiguration);

  const nanoHostStorage = currentAdmittedTestNanoHostStorage(coreDb);
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!nanoHostStorage || !owner) throw new Error('Fixture has no admitted NanoHost storage.');

  const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
    effects.push(request);
    if (request.kind === 'image.acquire') {
      return {
        digest: String(request.input.imageReference).startsWith('sha256:')
          ? request.input.imageReference
          : `sha256:${'a'.repeat(64)}`,
      };
    }
    if (request.kind === 'image.inspect') {
      hooks.onInspect?.();
      return standardNanoHostImageInspection(request);
    }
    if (request.kind === 'sandbox.create') {
      return stockCreateReceipt(request.input, TEST_NANOHOST_PHYSICAL_EPOCH).consumer;
    }
    if (request.kind === 'bridge.open') {
      return { accepted: true, integrationReady: true, state: 'open' };
    }
    if (request.kind === 'bridge.close') return { state: 'closed' };
    if (request.kind === 'sandbox.delete') {
      return stockExactStopProof(request.input, TEST_NANOHOST_PHYSICAL_EPOCH);
    }
    if (request.kind === 'workspace.collect') {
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
    if (request.kind === 'reference.import') return { state: 'imported' };
    throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
  };
  const baseDispatch: NanoHostSessionDispatch = {
    effect: async (requestOrConnection, carried) =>
      peerEffect(carried ?? (requestOrConnection as NanoHostSessionEffectRequest)),
    objectExchange: createModeledNanoHostObjectExchange({
      effect: peerEffect,
      sharedLifecycle: {
        coreDb,
        storage: nanoHostStorage,
        targetId: `target_${label}`,
        identityId: `identity_${label}`,
        deploymentId: `deployment_${label}`,
        physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
        connectionGeneration: 1,
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      },
    }),
    async poll() {
      return null;
    },
    async result() {},
    async route() {
      throw new Error('Unexpected semantic route.');
    },
  };

  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    readRuntimeConfig: () => currentConfiguration,
    coreDb,
    store,
    nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }),
    env: {},
    nanoHostSessionDispatch: withStockIdleDeleteReception(coreDb, baseDispatch),
    workerControlGateway: new WorkerControlGateway(),
  });
  const backend = requireWorkerGovernanceBackend(runtime.turnExecutor.executionBackend);
  const planned = await backend.planSession(environmentPackage);
  const wsDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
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
    await store.updateTurn(turnId, { agentId: setup.manifest.id }, { journalIntents });
  } finally {
    closeTestCoreDb(wsDb);
  }
  await recordWorkerBackendSessionMaterializing(coreDb, {
    identity: planned,
    backendVersion: '0.0.99',
    backendLineage: {
      kind: 'reference',
      imageRef:
        environmentPackage.runtime.image.kind === 'reference'
          ? environmentPackage.runtime.image.ref
          : `sha256:${'a'.repeat(64)}`,
    },
    lineage: { workspaceId, threadId, turnId },
    sandboxBindingRef,
    now: () => environmentPackage.createdAt,
  });

  return {
    currentConfiguration,
    adminUserId,
    backend,
    coreDb,
    effects,
    environmentPackage,
    hooks,
    ownerUserId,
    planned,
    runtime,
    sandboxBindingRef,
    tokenId,
    workspaceId,
  };
}

describe('worker storage contributor authority and live rechecks', () => {
  it('materializes a nonmember server-admin Task through exact admission lease lineage', async () => {
    const fixture = await prepareNonmemberAdminWorkerStorage('admin_success');
    expect(
      readOwnerMembershipRow(fixture.coreDb, fixture.workspaceId, fixture.adminUserId)
    ).toBeUndefined();
    await fixture.backend.materialize(fixture.environmentPackage, {
      sandboxBindingRef: fixture.sandboxBindingRef,
      workspaceRoots: [],
    });
    expect(fixture.effects.map((effect) => effect.kind)).toEqual([
      'image.acquire',
      'image.inspect',
      'sandbox.create',
    ]);
    const sandboxEffect = fixture.effects.find((effect) => effect.kind === 'sandbox.create');
    if (!sandboxEffect) throw new Error('Expected Sandbox creation effect.');
    const storage = sandboxEffect.input.storage as { storageRef: string };
    expect(
      (await readFactoryStorageBinding(fixture.coreDb, storage.storageRef))?.contributors.map(
        (contributor) => contributor.responsibleUserId
      )
    ).toEqual([fixture.adminUserId]);
  });

  it.each(['owner', 'new member', 'removed member', 'deleting'] as const)(
    'checks the first Worker Turn against post-load Workspace mutations: %s',
    async (member) => {
      const coreDb = await createNativeFactoryCoreDb(
        `openkit-post-load-${member.replace(' ', '-')}-`
      );
      const ownerUserId = ensureLocalUser(coreDb);
      const inviteeId = testEntityId('usr', 'fresh_workspace_member');
      if (member === 'new member' || member === 'removed member') {
        createPlacementTestAccount(coreDb, inviteeId);
      }
      const store = new FsStore({ dataRoot: coreDb.dataRoot });
      const previousWorkspace =
        member === 'removed member' || member === 'deleting'
          ? await store.createWorkspace('Loaded before revocation')
          : undefined;
      if (previousWorkspace) {
        recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: previousWorkspace.id });
      }
      const manifest = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      await admitFactoryNativeEnvironment(coreDb, manifest);
      const manager = createRuntimeConfigManager({
        dataRoot: coreDb.dataRoot,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(coreDb.dataRoot),
          openKitConfig: { defaults: { defaultAgentId: manifest.id } },
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Fresh Workspace admission',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
      });
      await manager.bindNativePolicyPublication(coreDb);
      let viewerUserId = ownerUserId;
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => manager.current(),
      });
      const app = createAppWithWorkspaceAuthority({
        coreDb,
        store,
        mode: 'server',
        auth: {
          api: { getSession: async () => ({ user: { id: viewerUserId } }) },
          handler: async () => new Response(null, { status: 404 }),
        },
        runtimeConfigManager: manager,
        turnExecutor: native.executor,
        fileAdmission: native.fileAdmission,
        workerControlGateway: native.workerControlGateway,
      });
      let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
      try {
        const created = previousWorkspace
          ? undefined
          : await app.request(
              ...operationRequest(
                'workspace.create',
                { name: 'Created after load' },
                {
                  headers: { 'x-openkit-request-id': randomUUID() },
                }
              )
            );
        if (created) expect(created.status, await created.clone().text()).toBe(201);
        const workspace = previousWorkspace ?? ((await created!.json()) as { id: string });
        const threadResponse = await app.request(
          ...operationRequest(
            'thread.create',
            {
              workspaceId: workspace.id,
              name: 'First Worker Turn',
              visibility: 'workspace',
            },
            { headers: { 'x-openkit-request-id': randomUUID() } }
          )
        );
        expect(threadResponse.status, await threadResponse.clone().text()).toBe(200);
        const thread = (await threadResponse.json()) as { id: string };
        if (member === 'new member' || member === 'removed member') {
          const invitationResponse = await app.request(
            ...operationRequest(
              'workspace.invitation-create',
              {
                workspaceId: workspace.id,
                inviteeEmail: `${inviteeId}@example.invalid`,
              },
              { headers: { 'x-openkit-request-id': randomUUID() } }
            )
          );
          expect(invitationResponse.status, await invitationResponse.clone().text()).toBe(201);
          const { invitation } = (await invitationResponse.json()) as {
            invitation: { invitationId: string; revision: number };
          };
          viewerUserId = inviteeId;
          const accepted = await app.request(
            ...operationRequest(
              'workspace.my-invitation-accept',
              {
                invitationId: invitation.invitationId,
                expectedRevision: invitation.revision,
              },
              { headers: { 'x-openkit-request-id': randomUUID() } }
            )
          );
          expect(accepted.status, await accepted.clone().text()).toBe(200);
          if (member === 'removed member') {
            viewerUserId = ownerUserId;
            const removed = await app.request(
              ...operationRequest(
                'workspace.member-remove',
                {
                  workspaceId: workspace.id,
                  targetUserId: inviteeId,
                  expectedRevision: 1,
                },
                { headers: { 'x-openkit-request-id': randomUUID() } }
              )
            );
            expect(removed.status, await removed.clone().text()).toBe(200);
            viewerUserId = inviteeId;
          }
        }
        if (member === 'deleting') {
          await archiveWorkspace(
            { coreDb, store, workspaceId: workspace.id },
            { kind: 'session', userId: ownerUserId },
            false
          );
          const revision = readPublishedWorkspaceRevision(coreDb, workspace.id);
          const client = getControlStoreWorkerClient();
          const freeze = await client.tryFreezeWorkspace(coreDb.dataRoot, workspace.id, () => []);
          if (freeze.status !== 'frozen') throw new Error('Idle test Workspace must freeze.');
          try {
            await client.workspaceDeletion(
              `core:${coreDbPath(coreDb.dataRoot)}`,
              {
                stage: 'begin',
                actor: { kind: 'session', userId: ownerUserId },
                workspaceId: workspace.id,
                originalOwnerUserId: ownerUserId,
                expectedRegistryRevision: revision,
              },
              freeze
            );
          } finally {
            freeze.release();
          }
        }
        if (member === 'removed member' || member === 'deleting') {
          expect(
            manager.current().workspaceConfigs.some((entry) => entry.workspaceId === workspace.id)
          ).toBe(true);
          const refused = await app.request(
            ...operationRequest(
              'turn.start',
              {
                workspaceId: workspace.id,
                threadId: thread.id,
                agentId: manifest.id,
                input: 'Do not admit a revoked Workspace or member.',
              },
              { headers: { 'x-openkit-request-id': randomUUID() } }
            )
          );
          expect(refused.status, await refused.clone().text()).toBe(403);
          expect(await refused.json()).toMatchObject({ code: 'workspace_access_denied' });
          expect(native.effects.some((effect) => effect.kind === 'sandbox.create')).toBe(false);
          return;
        }
        const started = await app.request(
          ...operationRequest(
            'turn.start',
            {
              workspaceId: workspace.id,
              threadId: thread.id,
              input: 'Run the first default Worker Turn in this new Workspace.',
            },
            { headers: { 'x-openkit-request-id': randomUUID() } }
          )
        );
        expect(started.status, await started.clone().text()).toBe(202);
        const turn = (await started.json()) as { id: string };
        const entry = attemptActionOwners
          .listQueuedSchedulerAdmissionEntries(coreDb)
          .find((entry) => entry.turnId === turn.id);
        expect(entry).toBeDefined();
        expect(entry!.requestedAgentId).toBe(manifest.id);
        const launchId = testEntityId('launch', 'fresh_workspace_snapshot');
        admitted = await native.admitTurn(entry!, {
          attemptId: testEntityId('attempt', 'fresh_workspace_snapshot'),
          launchId,
          candidateLaunchId: launchId,
        });
        expect((await admitted.complete()).startedTurns).toHaveLength(1);
        expect(native.effects.some((effect) => effect.kind === 'sandbox.create')).toBe(true);
        expect(store.getTurnById(turn.id).status).toBe('completed');
      } finally {
        await admitted?.cleanup();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(coreDb.dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('admits canonical shared Thread storage without opening unrelated Knowledge', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-storage-no-knowledge-');
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    await admitFactoryNativeEnvironment(coreDb, manifest);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(coreDb.dataRoot),
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Storage audience fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    const backend = requireWorkerGovernanceBackend(native.executor.executionBackend);
    const materialize = backend.materialize.bind(backend);
    let openedNotebook = false;
    const materialization = vi.spyOn(backend, 'materialize').mockImplementation(async (...args) => {
      // Knowledge is a separate family; its content cannot decide storage audience eligibility.
      const notebook = vi.spyOn(KnowledgeNotebook.prototype, 'publishedRevision');
      notebook.mockImplementation(() => {
        openedNotebook = true;
        throw new Error('Unrelated Knowledge is unavailable.');
      });
      try {
        return await materialize(...args);
      } finally {
        notebook.mockRestore();
      }
    });
    let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
    try {
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue:storage-audience-metadata',
        requestId: '00000000-0000-4000-8000-00000000e800',
        requestedAgentId: manifest.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: testEntityId('tu', 'storage_audience_metadata'),
        text: 'Use the current shared Thread audience.',
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      const launchId = testEntityId('launch', 'storage_audience_metadata');
      const admission = native.admitTurn(entry, {
        attemptId: testEntityId('attempt', 'storage_audience_metadata'),
        launchId,
        candidateLaunchId: launchId,
      });
      admitted = await admission.catch(() => undefined);
      expect(openedNotebook, 'Storage audience admission opened unrelated Knowledge.').toBe(false);
      expect(admitted).toBeDefined();
      expect((await admitted!.complete()).startedTurns).toHaveLength(1);
      expect(store.getTurnById(entry.turnId).status).toBe('completed');
    } finally {
      await admitted?.cleanup();
      materialization.mockRestore();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    }
  });

  it('refuses retained storage after current named Thread Policy revokes the exact Agent', async () => {
    const fixture = await prepareNonmemberAdminWorkerStorage('resource_policy_revoked');
    const boundary = WorkspaceConfigSchema.parse({
      schemaVersion: 1,
      requiredFeatures: [WORKSPACE_RESOURCE_POLICY_FEATURE],
      workspace: {
        name: 'Managed retained storage',
        policy: {
          mediation: managedThreadPolicy({
            workspaceId: fixture.workspaceId,
            threadId: fixture.environmentPackage.scope.threadId,
            userId: fixture.adminUserId,
            agentId: fixture.environmentPackage.agent.agentId,
            operations: ['thread.read'],
          }),
        },
      },
    });
    fixture.currentConfiguration.workspaceConfigs.find(
      (entry) => entry.workspaceId === fixture.workspaceId
    )!.config = boundary;
    fixture.hooks.onInspect = () => {
      const policy = boundary.workspace.policy!.mediation;
      policy.statements = policy.statements.filter(
        (statement) => statement.kind === 'managed-boundary'
      );
    };
    await expect(
      fixture.backend.materialize(fixture.environmentPackage, {
        sandboxBindingRef: fixture.sandboxBindingRef,
        workspaceRoots: [],
      })
    ).rejects.toMatchObject({ code: 'authorization_denied', name: 'WorkerStorageBindingError' });
    expect(fixture.effects.map((effect) => effect.kind)).toEqual([
      'image.acquire',
      'image.inspect',
    ]);
  });

  it('rechecks contributor authority after the native storage reservation ACK', async () => {
    const fixture = await prepareNonmemberAdminWorkerStorage('admin_revoked_after_storage_ack');
    const createOwner = storageOwners.createAndReserveWorkerStorageAttachment;
    let reserved: Awaited<ReturnType<typeof createOwner>> | undefined;
    const create = vi
      .spyOn(storageOwners, 'createAndReserveWorkerStorageAttachment')
      .mockImplementation(async (...args) => {
        reserved = await createOwner(...args);
        revokeOpenKitAccessTokenRecord(fixture.coreDb, fixture.tokenId);
        return reserved;
      });
    try {
      await expect(
        fixture.backend.materialize(fixture.environmentPackage, {
          sandboxBindingRef: fixture.sandboxBindingRef,
          workspaceRoots: [],
        })
      ).rejects.toMatchObject({
        code: 'authorization_denied',
        message: 'Worker storage contributor audience is no longer authorized.',
        name: 'WorkerStorageBindingError',
      });
      expect(create).toHaveBeenCalledOnce();
      expect(reserved).toBeDefined();
      const incarnationId = nanoHostIncarnationIdFromBackendSessionId(
        fixture.planned.backendSessionId
      );
      const durable = await readAdmittedNanoHostNamed(fixture.coreDb, 'nanohost.durable-sandbox', [
        fixture.environmentPackage.snapshotId,
        incarnationId,
      ]);
      expect(durable.durableSandbox).toMatchObject({
        lifecycleState: 'closing',
        drainState: 'draining',
      });
      expect(await readFactoryStorageBinding(fixture.coreDb, reserved!.storageRef)).toEqual(
        reserved
      );
      expect(fixture.effects.map((effect) => effect.kind)).toEqual([
        'image.acquire',
        'image.inspect',
      ]);
      expect(fixture.effects.map((effect) => effect.kind)).not.toContain('sandbox.create');
      expect(fixture.effects.map((effect) => effect.kind)).not.toContain('bridge.open');
    } finally {
      create.mockRestore();
    }
  });
});
