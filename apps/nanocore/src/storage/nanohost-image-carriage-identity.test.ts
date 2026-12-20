import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempts.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import { buildTurnSandboxObjectSpec } from '../runtime/nanohost-sandbox-objects.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import { admitCoreScheduler } from '../runtime/scheduler-admission-operations.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import type { WorkerGovernanceBackendSessionIdentity } from '../runtime/worker-governance-backend.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createTestGatewayConfig } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  connectTestNanoHost,
  enrollTestNanoHost,
  serveTestNanoHostTransport,
  testNanoHostConfig,
} from '../test-support/nanohost-peer.js';
import { createNativeFactoryCoreDb } from '../test-support/native-factory-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import {
  fixtureSandboxIdentity as nanoHostBackendSessionId,
  nanoHostIncarnationIdFromBackendSessionId,
  fixtureSandboxIdentity as nanoHostSandboxId,
} from '../test-support/sandbox-identity.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';

const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

describe('nanohost image inspection carriage and lifecycle effect identity', () => {
  it('keeps strict image inspection carriage closed while retaining lifecycle effect identity', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-image-carriage-identity-');
    createdRoots.push(coreDb.dataRoot);
    const ownerUserId = ensureLocalUser(coreDb);
    await createDemoStore({ dataRoot: coreDb.dataRoot });
    await shutdownControlStoreWorkerClient();
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
    await shutdownControlStoreWorkerClient();
    const nanohostConfig = testNanoHostConfig(coreDb.dataRoot);
    const serverConfigRoot = join(coreDb.dataRoot, 'config');
    mkdirSync(serverConfigRoot, { recursive: true });
    writeFileSync(
      join(serverConfigRoot, 'server.jsonc'),
      JSON.stringify({ schemaVersion: 1, mode: 'local', nanohost: nanohostConfig }, null, 2)
    );

    const storage = await openAdmittedTestNanoHost(coreDb);
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    const fileAdmission = new FileStorageAdmission(coreDb.dataRoot, () => 0n);
    const configManager = createRuntimeConfigManager({
      dataRoot: coreDb.dataRoot,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        dataRoot: coreDb.dataRoot,
        gatewayConfig: createTestGatewayConfig(),
      }),
    });
    await configManager.bindNativePolicyPublication(coreDb);

    const sessionAuthority = createNanoHostTransportSessionAuthority();
    const dispatch = createNanoHostSessionDispatch({
      coreDb,
      nativeStorage: storage,
      sessionAuthority,
      fileAdmission,
    });
    const app = createApp({
      coreDb,
      dataRoot: coreDb.dataRoot,
      store,
      mode: 'local',
      nanoHostStorage: storage,
      nanohostTransportSessionAuthority: sessionAuthority,
      nanoHostSessionDispatch: dispatch,
      fileAdmission,
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      runtimeConfigManager: configManager,
    });
    const transport = await serveTestNanoHostTransport(app);
    const secret = await enrollTestNanoHost(storage.value, nanohostConfig, ownerUserId);
    const host = await connectTestNanoHost({ transport, secret });
    await host.open();

    try {
      const target = await storage.value.owner.readRuntimeTarget(host.targetId);
      if (target.state !== 'ready' || !target.value)
        throw new Error('Expected admitted RuntimeTarget for connected Host.');
      const physicalEpoch = host.host.physicalEpoch;
      const identity: WorkerGovernanceBackendSessionIdentity = {
        launchId: testEntityId('launch', 'as_effect_carriage'),
        backendKind: 'openshell',
        backendSessionId: nanoHostBackendSessionId(
          testEntityId('sbxi', 'effect-carriage'),
          'aepsnap_effect_carriage'
        ),
        deploymentId: target.value.deploymentId,
        packageSnapshotId: 'aepsnap_effect_carriage',
        runtimeTargetId: host.targetId,
        stagingDirectoryRef: 'runtime-staging/effect-carriage',
        transientProviderInstanceId: null,
      };
      const imageDigest = `sha256:${'d'.repeat(64)}`;
      const imageInspection = createNanoHostEffectRequest(
        identity,
        testEntityId('attempt', 'lease_effect_carriage'),
        'image.inspect',
        { imageDigest }
      );
      const otherLeaseInspection = createNanoHostEffectRequest(
        identity,
        testEntityId('attempt', 'lease_effect_carriage_other'),
        'image.inspect',
        { imageDigest }
      );
      expect(imageInspection.input).toEqual({ imageDigest });
      expect(imageInspection.requestId).toMatch(/^[0-9a-f]{64}$/);
      expect(otherLeaseInspection.input).toEqual({ imageDigest });
      expect(otherLeaseInspection.requestId).not.toBe(imageInspection.requestId);

      let inspectionError: unknown;
      const pendingInspection = dispatch.objectExchange.runImageObject({
        operation: 'image.inspect',
        objectId: imageInspection.requestId!,
        spec: { operation: 'inspect', imageDigest },
      });
      void pendingInspection.catch((error: unknown) => {
        inspectionError = error;
      });
      await vi.waitFor(async () => {
        if (inspectionError) throw inspectionError;
        await host.exchange();
        expect(host.desired.find((entry) => entry.id === imageInspection.requestId)).toEqual({
          id: imageInspection.requestId,
          kind: 'image',
          want: 'run',
          spec: { operation: 'inspect', imageDigest },
        });
      });
      await host.exchange([
        {
          id: imageInspection.requestId!,
          kind: 'image',
          phase: 'succeeded',
          attempt: 1,
          result: { digest: imageDigest, releaseIdentity: null },
        },
      ]);
      await expect(pendingInspection).resolves.toEqual({
        digest: imageDigest,
        releaseIdentity: null,
      });

      const incarnationId = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
      const sandboxCreate = createNanoHostEffectRequest(
        identity,
        testEntityId('attempt', 'lease_effect_carriage'),
        'sandbox.create',
        {
          imageDigest,
          incarnationId,
          sandboxId: nanoHostSandboxId(incarnationId),
          policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
          storage: {
            attachmentGeneration: 1,
            layoutDigest: `sha256:${'a'.repeat(64)}`,
            scopeDigest: `sha256:${'b'.repeat(64)}`,
            storageRef: 'wst_00000000-0000-748a-8c09-e3eb26ff4e25',
            targets: [{ target: '/workspace', volumeRef: 'wsv_effect_carriage' }],
          },
        }
      );
      expect(sandboxCreate.input).toMatchObject({
        backendSessionId: identity.backendSessionId,
        leaseId: testEntityId('attempt', 'lease_effect_carriage'),
        packageSnapshotId: identity.packageSnapshotId,
        storage: { storageRef: 'wst_00000000-0000-748a-8c09-e3eb26ff4e25' },
      });
      const attemptId = testEntityId('attempt', 'lease_effect_carriage');
      const turnId = testEntityId('tu', 'effect_carriage');
      const requestId = '00000000-0000-4000-8000-000000000281';
      const inputRef = await stageSchedulerStartInput(
        coreDb.dataRoot,
        { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID, turnId },
        requestId,
        'Exercise strict image carriage'
      );
      const queued = await admitCoreScheduler(coreDb, {
        mode: 'create',
        entry: {
          backendId: 'nanohost',
          queueEntryId: `queue_${turnId}`,
          requestId,
          requestedAgentId: 'agent_codex_host',
          timestamp: new Date().toISOString(),
          triggerActor: { kind: 'user', id: ownerUserId },
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
          turnId,
          inputRef,
        },
      });
      if (queued.kind !== 'queue') throw new Error('Expected sandbox allocation queue entry.');
      await createSchedulerExecutionAttemptAsync(coreDb, {
        entry: queued.entry,
        attemptId,
        preparationInput: { turnInput: 'Exercise strict image carriage' },
        now: () => new Date().toISOString(),
      });
      await bindSchedulerExecutionAttemptSession(coreDb, {
        attemptId,
        launchId: identity.launchId,
        now: () => new Date().toISOString(),
      });
      await finalizeSchedulerExecutionAttemptInput(coreDb, {
        attemptId,
        inputRef: identity.packageSnapshotId,
        bindingRef: 'sandbox-binding-effect-carriage',
        now: () => new Date().toISOString(),
      });
      const sandboxSpec = buildTurnSandboxObjectSpec({
        identity,
        attemptId,
        originPhysicalEpoch: physicalEpoch,
        createRequestId: sandboxCreate.requestId!,
        carriage: sandboxCreate.input,
        binding: {
          sandboxBindingRef: 'sandbox-binding-effect-carriage',
          sandboxIntegrationBindingRef: 'integration-binding-effect-carriage',
        },
      });
      let startError: unknown;
      const pendingSandbox = dispatch.objectExchange.startSandboxObject({
        spec: sandboxSpec,
        consumeResult: async () => {},
      });
      void pendingSandbox.catch((error: unknown) => {
        startError = error;
      });
      await vi.waitFor(async () => {
        if (startError) throw startError;
        await host.exchange();
        expect(host.desired.find((entry) => entry.id === incarnationId)).toMatchObject({
          id: incarnationId,
          kind: 'sandbox',
          want: 'run',
          spec: { createInput: sandboxCreate.input, createRequestId: sandboxCreate.requestId },
        });
      });
      await host.exchange([
        {
          id: incarnationId,
          kind: 'sandbox',
          phase: 'failed',
          attempt: 1,
          cause: 'effect_failed',
          residue: 'none',
          detail: {
            message: 'NanoHost Create failed.',
            failureCode: 'effect_failed',
            outcomeDigest: `sha256:${'a'.repeat(64)}`,
            storageEvidence: { kind: 'unusable' },
          },
        },
      ]);
      await expect(pendingSandbox).rejects.toMatchObject({
        message: 'NanoHost Create cannot continue this Turn.',
        status: 409,
      });
    } finally {
      await host.disconnect().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
    }
  }, 60_000);
});
