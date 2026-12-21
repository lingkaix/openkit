// Contract: docs/core/sandbox.md and docs/core/runtime-model.md: Sandbox cleanup resolves and
// acts only on the exact incarnation binding, and pre-dispatch cleanup or eviction failures
// close the incoming attempt without disturbing the untouched shared resident.
import { rmSync } from 'node:fs';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  planSessionWorkspaceMaterialization,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readAdmittedResidentEvidenceSnapshot,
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
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { fixtureSandboxIdentity as nanoHostBackendSessionId } from '../test-support/sandbox-identity.js';
import {
  createTestHarnessOnReadySandbox,
  setTestNanoHostSandboxSlots,
} from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  stockExactStopProof,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import * as attempts from './execution-attempt-records.js';
import { closeSchedulerExecutionAttemptWithoutEffects } from './execution-attempts.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
import * as harnessRecords from './nanohost-harness.js';
import { NanoHostCleanupFencePendingError } from './nanohost-runtime-target.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { recordWorkerBackendSessionMaterializing } from './worker-backend-sessions.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import {
  type WorkerGovernanceBackendSessionIdentity,
  WorkerGovernanceCapacityUnavailableError,
} from './worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';

describe('worker resident cleanup isolation and incarnation lineage', () => {
  it('findDurableSandboxBinding keeps the retained incarnation when the AgentSession or package points elsewhere', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-cleanup-lineage-');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });

    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    await recordTestNativeRuntimeTarget(coreDb, 'target_lookup', {
      identityId: 'identity_lookup',
      deploymentId: 'deployment_lookup',
      physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
    });
    await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
      setTestNanoHostSandboxSlots(sqlite, 'target_lookup', 5)
    );

    const effects: NanoHostSessionEffectRequest[] = [];
    const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
      effects.push(request);
      if (request.kind === 'bridge.close') return { state: 'closed' };
      if (request.kind === 'sandbox.delete') {
        return stockExactStopProof(request.input, TEST_NANOHOST_PHYSICAL_EPOCH);
      }
      throw new Error(`Unexpected cleanup lineage effect: ${request.kind}`);
    };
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
    const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
    const captureAnchorBindings: string[] = [];
    const readSnapshot = owner.readSnapshot;
    const observedOwner: typeof owner = {
      ...owner,
      readSnapshot: (name, params) => {
        if (name === 'nanohost.capture-anchors' && Array.isArray(params)) {
          captureAnchorBindings.push(String(params[0]));
        }
        return readSnapshot(name, params);
      },
    };
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      store,
      nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner: observedOwner } }),
      readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
      env: {},
      nanoHostSessionDispatch: sessionDispatch,
      workerControlGateway: new WorkerControlGateway(),
    });
    const backend = requireWorkerGovernanceBackend(runtime.turnExecutor.executionBackend);

    const seedCleanupAttempt = async (input: {
      readonly label: string;
      readonly launchId: string;
      readonly snapshotId: string;
      readonly sandboxBindingRef: string;
    }) => {
      const thread = await store.createThread(workspaceId, `Cleanup lineage ${input.label}`);
      const turnId = testEntityId('tu', `tu_lookup_${input.label}`);
      const attemptId = testEntityId('attempt', `att_lookup_${input.label}`);
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: null,
        requestedAgentId: 'agent_codex_host',
        workspaceId,
        threadId: thread.id,
        turnId,
        text: `Cleanup lineage ${input.label}`,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await withWorkerWorkspaceMembership(coreDb, { mode: 'workspace', workspaceId }, () =>
        recordTestExecutionAttempt(coreDb, {
          entry,
          attemptId,
          launchId: input.launchId,
          inputRef: input.snapshotId,
          bindingRef: input.sandboxBindingRef,
          sessionCompatibilityKey: 'c'.repeat(64),
          now: () => '2026-08-21T00:00:00.000Z',
        })
      );
      return { attemptId, threadId: thread.id, turnId };
    };

    const originalIncarnationA = testEntityId('sbxi', 'lookup_a');
    const originalIncarnationB = testEntityId('sbxi', 'lookup_b');
    const otherIncarnation = testEntityId('sbxi', 'lookup_unmatched');
    const dupIncarnation = testEntityId('sbxi', 'lookup_dup');
    const workerIncarnation = testEntityId('sbxi', 'lookup_worker');
    const agentIncarnation = testEntityId('sbxi', 'lookup_agent');

    await createTestHarnessOnReadySandbox(coreDb, owner, {
      adapterId: 'codex',
      adapterVersion: '0.153.4',
      harnessBindingRef: 'harness-binding-lookup-a',
      harnessCompatibilityKey: 'd'.repeat(64),
      harnessInstanceId: 'harness-lookup-a',
      imageDigest: `sha256:${'1'.repeat(64)}`,
      originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      sandboxBindingRef: 'sandbox-binding-lookup-a',
      sandboxCompatibilityKey: 'c'.repeat(64),
      sandboxIntegrationBindingRef: 'integration-sandbox-binding-lookup-a',
      sandboxRuntimeId: originalIncarnationA,
      runtimeTargetId: 'target_lookup',
      timestamp: '2026-08-21T00:00:00.000Z',
    });
    await createTestHarnessOnReadySandbox(coreDb, owner, {
      adapterId: 'codex',
      adapterVersion: '0.153.4',
      harnessBindingRef: 'harness-binding-lookup-b',
      harnessCompatibilityKey: 'd'.repeat(64),
      harnessInstanceId: 'harness-lookup-b',
      imageDigest: `sha256:${'5'.repeat(64)}`,
      originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      sandboxBindingRef: 'sandbox-binding-lookup-b',
      sandboxCompatibilityKey: 'f'.repeat(64),
      sandboxIntegrationBindingRef: 'integration-sandbox-binding-lookup-b',
      sandboxRuntimeId: originalIncarnationB,
      runtimeTargetId: 'target_lookup',
      timestamp: '2026-08-21T00:00:00.000Z',
    });
    await createTestHarnessOnReadySandbox(coreDb, owner, {
      adapterId: 'codex',
      adapterVersion: '0.153.4',
      harnessBindingRef: 'harness-binding-lookup-dup',
      harnessCompatibilityKey: 'd'.repeat(64),
      harnessInstanceId: 'harness-lookup-dup',
      imageDigest: `sha256:${'2'.repeat(64)}`,
      originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      sandboxBindingRef: 'sandbox-binding-lookup-dup',
      sandboxCompatibilityKey: 'd'.repeat(64),
      sandboxIntegrationBindingRef: 'integration-sandbox-binding-lookup-dup',
      sandboxRuntimeId: dupIncarnation,
      runtimeTargetId: 'target_lookup',
      timestamp: '2026-08-21T00:00:00.000Z',
    });
    const ambiguousAgent = testEntityId('launch', 'as_lookup_ambiguous');
    await harnessRecords.openNanoHostHarnessHandle(owner, {
      bindingCompatibilityKey: 'e'.repeat(64),
      launchId: ambiguousAgent,
      harnessHandleId: 'binding-lookup-dup',
      effectiveSetupGeneration: 1,
      harnessInstanceId: 'harness-lookup-dup',
      threadId: DEMO_THREAD_ID,
      timestamp: '2026-08-21T00:00:00.000Z',
      workspaceId,
    });

    // 1. Unmatched incarnation resolves null durable Sandbox (no Epoch anchor, zero sandbox.delete effects).
    const noneLaunchId = testEntityId('launch', 'as_lookup_none');
    await seedCleanupAttempt({
      label: 'none',
      launchId: noneLaunchId,
      snapshotId: 'aepsnap_lookup_none',
      sandboxBindingRef: 'sandbox-binding-lookup-a',
    });
    const nonProjectingIdentity: WorkerGovernanceBackendSessionIdentity = {
      launchId: noneLaunchId,
      backendKind: 'openshell',
      backendSessionId: nanoHostBackendSessionId(otherIncarnation, 'aepsnap_lookup_none'),
      deploymentId: 'deployment_lookup',
      packageSnapshotId: 'aepsnap_lookup_none',
      runtimeTargetId: 'target_lookup',
      stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_lookup_none',
      transientProviderInstanceId: null,
    };
    expect(
      (
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
          'aepsnap_lookup_none',
          otherIncarnation,
        ])
      ).durableSandbox
    ).toBeUndefined();
    captureAnchorBindings.length = 0;
    const noneError = await backend
      .cleanupSession(nonProjectingIdentity)
      .catch((error: unknown) => error);
    expect(noneError).toBeInstanceOf(Error);
    expect(noneError).not.toBeInstanceOf(NanoHostCleanupFencePendingError);
    expect((noneError as Error).message).toContain(
      'NanoHost cleanup physical Epoch anchor is unavailable.'
    );
    expect(captureAnchorBindings).toEqual([]);
    expect(effects.filter((effect) => effect.kind === 'sandbox.delete')).toEqual([]);

    // 2. Exact incarnation resolves sandbox-binding-lookup-a (passing findDurableSandboxBinding
    // and its Epoch anchor check without a handle or worker_backend_sessions anchor).
    expect(
      (
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
          'aepsnap_lookup_none',
          originalIncarnationA,
        ])
      ).durableSandbox?.sandboxBindingRef
    ).toBe('sandbox-binding-lookup-a');
    captureAnchorBindings.length = 0;
    const exactAError = await backend
      .cleanupSession({
        ...nonProjectingIdentity,
        backendSessionId: nanoHostBackendSessionId(originalIncarnationA, 'aepsnap_lookup_none'),
      })
      .catch((error: unknown) => error);
    expect(exactAError).toBeInstanceOf(Error);
    expect(exactAError).not.toBeInstanceOf(NanoHostCleanupFencePendingError);
    expect((exactAError as Error).message).toContain(
      'NanoHost Delete has no original Sandbox creator.'
    );
    expect(captureAnchorBindings.length).toBeGreaterThan(0);
    expect(new Set(captureAnchorBindings)).toEqual(new Set(['sandbox-binding-lookup-a']));
    expect(effects).toEqual([]);

    // 3. Even when launchId has an open handle on lookup-dup, cleanup resolves only the requested
    // incarnation (sandbox-binding-lookup-b) rather than following the AgentSession handle.
    await seedCleanupAttempt({
      label: 'ambiguous',
      launchId: ambiguousAgent,
      snapshotId: 'aepsnap_lookup_ambiguous',
      sandboxBindingRef: 'sandbox-binding-lookup-b',
    });
    expect(
      (
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
          'aepsnap_lookup_ambiguous',
          originalIncarnationB,
        ])
      ).durableSandbox?.sandboxBindingRef
    ).toBe('sandbox-binding-lookup-b');
    captureAnchorBindings.length = 0;
    const exactBError = await backend
      .cleanupSession({
        ...nonProjectingIdentity,
        launchId: ambiguousAgent,
        backendSessionId: nanoHostBackendSessionId(
          originalIncarnationB,
          'aepsnap_lookup_ambiguous'
        ),
        packageSnapshotId: 'aepsnap_lookup_ambiguous',
        stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_lookup_ambiguous',
      })
      .catch((error: unknown) => error);
    expect(exactBError).toBeInstanceOf(Error);
    expect(exactBError).not.toBeInstanceOf(NanoHostCleanupFencePendingError);
    expect((exactBError as Error).message).toContain(
      'NanoHost Delete has no original Sandbox creator.'
    );
    expect(captureAnchorBindings.length).toBeGreaterThan(0);
    expect(new Set(captureAnchorBindings)).toEqual(new Set(['sandbox-binding-lookup-b']));
    expect(captureAnchorBindings).not.toContain('sandbox-binding-lookup-dup');
    expect(
      (
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
          'aepsnap_lookup_ambiguous',
          dupIncarnation,
        ])
      ).durableSandbox?.sandboxBindingRef
    ).toBe('sandbox-binding-lookup-dup');
    expect(effects).toEqual([]);

    // 4. With an admitted worker_backend_sessions anchor: mismatched incarnation hits outer fence,
    // while the exact identity resolves sandbox-binding-lookup-worker past both outer fence and lineage.
    await createTestHarnessOnReadySandbox(coreDb, owner, {
      adapterId: 'codex',
      adapterVersion: '0.153.4',
      harnessBindingRef: 'harness-binding-lookup-worker',
      harnessCompatibilityKey: 'd'.repeat(64),
      harnessInstanceId: 'harness-lookup-worker',
      imageDigest: `sha256:${'3'.repeat(64)}`,
      originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      sandboxBindingRef: 'sandbox-binding-lookup-worker',
      sandboxCompatibilityKey: 'b'.repeat(64),
      sandboxIntegrationBindingRef: 'integration-sandbox-binding-lookup-worker',
      sandboxRuntimeId: workerIncarnation,
      runtimeTargetId: 'target_lookup',
      timestamp: '2026-08-21T00:00:00.000Z',
    });
    const workerLaunchId = testEntityId('launch', 'as_lookup_worker');
    const workerSeed = await seedCleanupAttempt({
      label: 'worker',
      launchId: workerLaunchId,
      snapshotId: 'aepsnap_lookup_worker',
      sandboxBindingRef: 'sandbox-binding-lookup-worker',
    });
    const workerIdentity: WorkerGovernanceBackendSessionIdentity = {
      ...nonProjectingIdentity,
      launchId: workerLaunchId,
      backendSessionId: nanoHostBackendSessionId(workerIncarnation, 'aepsnap_lookup_worker'),
      packageSnapshotId: 'aepsnap_lookup_worker',
      stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_lookup_worker',
    };
    await recordWorkerBackendSessionMaterializing(coreDb, {
      identity: workerIdentity,
      backendVersion: '0.0.99',
      backendLineage: { kind: 'reference', imageRef: 'registry.example/worker' },
      lineage: { workspaceId, threadId: workerSeed.threadId, turnId: workerSeed.turnId },
      sandboxBindingRef: 'sandbox-binding-lookup-worker',
      now: () => '2026-08-21T00:00:00.000Z',
    });
    effects.length = 0;
    await expect(
      backend.cleanupSession({
        ...workerIdentity,
        backendSessionId: nanoHostBackendSessionId(otherIncarnation, 'aepsnap_lookup_worker'),
      })
    ).rejects.toBeInstanceOf(NanoHostCleanupFencePendingError);
    expect(effects).toEqual([]);
    const workerSnapshot = await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
      'aepsnap_lookup_worker',
      workerIncarnation,
    ]);
    expect(workerSnapshot.anchor?.sandboxBindingRef).toBe('sandbox-binding-lookup-worker');
    expect(workerSnapshot.durableSandbox?.sandboxBindingRef).toBe('sandbox-binding-lookup-worker');
    captureAnchorBindings.length = 0;
    const exactWorkerError = await backend
      .cleanupSession(workerIdentity)
      .catch((error: unknown) => error);
    expect(exactWorkerError).toBeInstanceOf(Error);
    expect(exactWorkerError).not.toBeInstanceOf(NanoHostCleanupFencePendingError);
    expect((exactWorkerError as Error).message).toContain(
      'NanoHost Delete has no original Sandbox creator.'
    );
    expect(captureAnchorBindings.length).toBeGreaterThan(0);
    expect(new Set(captureAnchorBindings)).toEqual(new Set(['sandbox-binding-lookup-worker']));
    expect(effects).toEqual([]);

    // 5. Without an anchor: mismatched incarnation resolves null, while mismatched runtimeTargetId or
    // deploymentId fails specifically at findDurableSandboxBinding lineage validation (not outer fence).
    await createTestHarnessOnReadySandbox(coreDb, owner, {
      adapterId: 'codex',
      adapterVersion: '0.153.4',
      harnessBindingRef: 'harness-binding-lookup-agent',
      harnessCompatibilityKey: 'd'.repeat(64),
      harnessInstanceId: 'harness-lookup-agent',
      imageDigest: `sha256:${'4'.repeat(64)}`,
      originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      sandboxBindingRef: 'sandbox-binding-lookup-agent',
      sandboxCompatibilityKey: '9'.repeat(64),
      sandboxIntegrationBindingRef: 'integration-sandbox-binding-lookup-agent',
      sandboxRuntimeId: agentIncarnation,
      runtimeTargetId: 'target_lookup',
      timestamp: '2026-08-21T00:00:00.000Z',
    });
    const agentLaunchId = testEntityId('launch', 'as_lookup_agent');
    const agentSeed = await seedCleanupAttempt({
      label: 'agent',
      launchId: agentLaunchId,
      snapshotId: 'aepsnap_lookup_agent',
      sandboxBindingRef: 'sandbox-binding-lookup-agent',
    });
    await harnessRecords.openNanoHostHarnessHandle(owner, {
      bindingCompatibilityKey: 'e'.repeat(64),
      launchId: agentLaunchId,
      harnessHandleId: 'binding-lookup-agent',
      effectiveSetupGeneration: 1,
      harnessInstanceId: 'harness-lookup-agent',
      threadId: agentSeed.threadId,
      timestamp: '2026-08-21T00:00:00.000Z',
      workspaceId,
    });
    const agentIdentity: WorkerGovernanceBackendSessionIdentity = {
      ...nonProjectingIdentity,
      launchId: agentLaunchId,
      backendSessionId: nanoHostBackendSessionId(agentIncarnation, 'aepsnap_lookup_agent'),
      packageSnapshotId: 'aepsnap_lookup_agent',
      stagingDirectoryRef: 'server/runtime/worker-backend-sessions/aepsnap_lookup_agent',
    };
    effects.length = 0;
    const unmatchedAgentError = await backend
      .cleanupSession({
        ...agentIdentity,
        backendSessionId: nanoHostBackendSessionId(otherIncarnation, 'aepsnap_lookup_agent'),
      })
      .catch((error: unknown) => error);
    expect(unmatchedAgentError).toBeInstanceOf(Error);
    expect(unmatchedAgentError).not.toBeInstanceOf(NanoHostCleanupFencePendingError);
    expect((unmatchedAgentError as Error).message).toContain(
      'NanoHost cleanup physical Epoch anchor is unavailable.'
    );
    expect(effects).toEqual([]);

    const badTargetError = await backend
      .cleanupSession({
        ...agentIdentity,
        runtimeTargetId: 'target_lookup_missing',
      })
      .catch((error: unknown) => error);
    expect(badTargetError).toBeInstanceOf(Error);
    expect(badTargetError).not.toBeInstanceOf(NanoHostCleanupFencePendingError);
    expect((badTargetError as Error).message).toContain(
      'NanoHost cleanup lineage does not match the requested runtime owner.'
    );

    const badDeploymentError = await backend
      .cleanupSession({
        ...agentIdentity,
        deploymentId: 'deployment_lookup_mismatch',
      })
      .catch((error: unknown) => error);
    expect(badDeploymentError).toBeInstanceOf(Error);
    expect(badDeploymentError).not.toBeInstanceOf(NanoHostCleanupFencePendingError);
    expect((badDeploymentError as Error).message).toContain(
      'NanoHost cleanup lineage does not match the requested runtime owner.'
    );
    expect(effects).toEqual([]);

    expect(
      (
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
          'aepsnap_lookup_agent',
          agentIncarnation,
        ])
      ).durableSandbox?.sandboxBindingRef
    ).toBe('sandbox-binding-lookup-agent');
    captureAnchorBindings.length = 0;
    const exactAgentError = await backend
      .cleanupSession(agentIdentity)
      .catch((error: unknown) => error);
    expect(exactAgentError).toBeInstanceOf(Error);
    expect(exactAgentError).not.toBeInstanceOf(NanoHostCleanupFencePendingError);
    expect((exactAgentError as Error).message).toContain(
      'NanoHost Delete has no original Sandbox creator.'
    );
    expect(captureAnchorBindings.length).toBeGreaterThan(0);
    expect(new Set(captureAnchorBindings)).toEqual(new Set(['sandbox-binding-lookup-agent']));
    expect(effects).toEqual([]);
  });

  it.each(['cleanup', 'eviction'] as const)(
    'preserves the shared resident after a pre-dispatch %s failure',
    async (path) => {
      const label = `no_effect_${path}`;
      const coreDb = await createNativeFactoryCoreDb(`openkit-cleanup-isolation-${path}-`);
      const dataRoot = coreDb.dataRoot;
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
      const manifest = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      const configuration = createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(dataRoot),
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Resident fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
      const f = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => configuration,
      });
      let original: Awaited<ReturnType<typeof f.admitTurn>> | undefined;
      onTestFinished(async () => {
        await original?.cleanup();
        await f.restore();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      });

      const attemptId = testEntityId('attempt', `lease_${label}`);
      const launchId = testEntityId('launch', `as_${label}`);
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: testEntityId('tu', `request_${label}`).slice(3),
        requestedAgentId: manifest.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: testEntityId('tu', `turn_${label}`),
        text: 'Complete the original resident Turn',
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      original = await f.admitTurn(entry, {
        attemptId,
        launchId,
        candidateLaunchId: launchId,
      });
      await original.complete();

      const resident = original.pkg;
      const residentAnchor = (await readAdmittedBackendSession(coreDb, attemptId))!;
      const residentIncarnationId = nanoHostIncarnationIdFromBackendSessionId(
        residentAnchor.backendSessionId
      );
      const backend = requireWorkerGovernanceBackend(f.runtime.turnExecutor.executionBackend);
      const native = backend as typeof backend & {
        createCleanupRecoveryResult(...args: unknown[]): unknown;
        deleteSandbox(...args: unknown[]): Promise<void>;
      };
      const sibling = store.getTurnById(resident.scope.turnId);
      expect(sibling.status).toBe('completed');

      const incomingThread = await store.createThread(
        DEMO_WORKSPACE_ID,
        `Incoming ${path} isolation`
      );
      const incomingLaunchId = testEntityId('launch', `as_incoming_${path}`);
      const incomingTurnId = testEntityId('tu', `turn_incoming_${path}`);
      const incomingAttemptId = testEntityId('attempt', `lease_incoming_${path}`);
      const incomingBindingRef = `lease-binding:${incomingAttemptId}`;
      const incomingSetup = createTestAgentSetup({
        imageRef: path === 'eviction' ? `sha256:${'2'.repeat(64)}` : `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      if (path === 'eviction') {
        incomingSetup.manifest.runtime.image = {
          kind: 'reference',
          pullPolicy: 'never',
          ref: `sha256:${'2'.repeat(64)}`,
        };
      }
      await admitFactoryNativeEnvironment(coreDb, incomingSetup.manifest);
      const incomingTurn = await store.createTurn(
        DEMO_WORKSPACE_ID,
        incomingThread.id,
        `Incoming ${path} Turn`,
        resident.scope.triggerActor,
        null,
        {
          turnId: incomingTurnId,
          status: 'pending',
          agentId: incomingSetup.manifest.id,
          executorKind: 'worker',
          captureCoverage: { scope: 'server', value: 'off' },
          agentAdmission: {
            threadId: incomingThread.id,
            scopeKind: 'chat',
            scopeRef: incomingThread.id,
            originalKey: `chat:${incomingTurnId}`,
          },
        }
      );
      const resolvedIncoming = await resolveAgentEnvironmentPackage({
        coreDb,
        agentSetup: incomingSetup,
        backend: { kind: 'openshell' },
        captureCoverage: { scope: 'server', value: 'off' },
        createdAt: '2026-08-21T00:00:00.000Z',
        launchId: incomingLaunchId,
        requestId: null,
        triggerActor: resident.scope.triggerActor,
        turn: incomingTurn,
        turnInput: `Incoming ${path} Turn`,
        workspaceCwd: '/workspace',
        workspaceRoots: [],
      });
      const incomingWorkSlotRef = workerStorageDefaultWorkSlotRef(
        DEMO_WORKSPACE_ID,
        incomingThread.id
      );
      const incomingBase: AgentEnvironmentPackage = {
        ...resolvedIncoming,
        snapshotId: `snapshot_incoming_${path}`,
        extensions: {
          ...resolvedIncoming.extensions,
          openkit: {
            ...(resolvedIncoming.extensions.openkit as Record<string, unknown>),
            workerStorage: { workSlotRef: incomingWorkSlotRef },
          },
        },
      };
      const incomingSessionWorkspace = planSessionWorkspaceMaterialization({
        environmentPackage: incomingBase,
      });
      const incoming = AgentEnvironmentPackageSchema.parse({
        ...incomingBase,
        extensions: {
          ...incomingBase.extensions,
          openkit: {
            ...(incomingBase.extensions.openkit as Record<string, unknown>),
            sessionWorkspace: incomingSessionWorkspace,
          },
        },
      });
      const incomingEntry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${incomingAttemptId}`,
        requestId: null,
        requestedAgentId: incoming.agent.agentId,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: incomingThread.id,
        turnId: incomingTurnId,
        text: `Incoming ${path} Turn`,
        triggerActor: resident.scope.triggerActor,
      });
      await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
        () =>
          recordTestExecutionAttempt(coreDb, {
            entry: incomingEntry,
            attemptId: incomingAttemptId,
            launchId: incomingLaunchId,
            inputRef: incoming.snapshotId,
            bindingRef: incomingBindingRef,
            sessionCompatibilityKey: (
              incomingSessionWorkspace as SessionWorkspaceMaterializationPlan
            ).compatibilityKey.digest,
            retirementSelection: {
              version: 1 as const,
              queueEntryId: incomingEntry.queueEntryId,
              admissionHash: incomingEntry.inputHash,
              workspaceId: DEMO_WORKSPACE_ID,
              threadId: incomingThread.id,
              turnId: incomingTurnId,
              launchId: incomingLaunchId,
              packageSnapshotId: incoming.snapshotId,
              agentId: incoming.agent.agentId,
              workSlotRef: incomingWorkSlotRef,
              storageChoice: null,
              credentialDeclarations: [...incoming.credentials.declarations],
              capabilityIds: [...incoming.backend.requiredCapabilities],
              harnessLoginReferenceId: null,
            },
            now: () => new Date().toISOString(),
          })
      );
      const incomingPlanned = await backend.planSession(incoming);
      const wsDb = createTestWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
      try {
        await recordAgentEnvironmentPackageSnapshot(wsDb, {
          environmentPackage: incoming,
          createdAt: incoming.createdAt,
        });
        const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, incomingAttemptId);
        const journalIntents = await prepareWorkerTurnJournalIntents(wsDb, incoming, attempt, {
          backendKind: incomingPlanned.backendKind,
          targetId: incomingPlanned.runtimeTargetId,
          allocationRef: attempt.bindingRef,
        });
        await store.updateTurn(
          incomingTurnId,
          { agentId: incomingSetup.manifest.id },
          { journalIntents }
        );
      } finally {
        closeTestCoreDb(wsDb);
      }
      await recordWorkerBackendSessionMaterializing(coreDb, {
        identity: incomingPlanned,
        backendVersion: '0.0.99',
        backendLineage: {
          kind: 'reference',
          imageRef:
            incoming.runtime.image.kind === 'reference'
              ? incoming.runtime.image.ref
              : `sha256:${'a'.repeat(64)}`,
        },
        lineage: {
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: incomingThread.id,
          turnId: incomingTurnId,
        },
        sandboxBindingRef: incomingBindingRef,
        now: () => incoming.createdAt,
      });

      const own = attempts
        .listSchedulerExecutionAttemptsForTurn(coreDb, {
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: incomingThread.id,
          turnId: incomingTurnId,
        })
        .find((row) => row.attemptId === incomingAttemptId)!;
      const beforeEffects = f.effects.length;
      const readResidentLifecycle = async () => {
        const durable = (
          await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
            resident.snapshotId,
            residentIncarnationId,
          ])
        ).durableSandbox!;
        return {
          lifecycleState: durable.lifecycleState,
          healthState: durable.healthState,
          drainState: durable.drainState,
          cleanupState: durable.cleanupState,
        };
      };
      const residentLifecycle = await readResidentLifecycle();

      const failure = new Error('Cleanup failed before dispatch.');
      const injection =
        path === 'cleanup'
          ? vi.spyOn(native, 'createCleanupRecoveryResult').mockImplementation(() => {
              throw failure;
            })
          : vi.spyOn(native, 'deleteSandbox').mockRejectedValue(failure);
      try {
        if (path === 'eviction') {
          const materialization = backend.materialize(incoming, {
            sandboxBindingRef: incomingBindingRef,
            workspaceRoots: [],
          });
          await expect(materialization).rejects.toBeInstanceOf(
            WorkerGovernanceCapacityUnavailableError
          );
        }
        await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
          attemptId: own.attemptId,
          cause: 'turn-start-failed',
          noOutstandingEffects: true,
        });
        if (path === 'cleanup') {
          await backend.cleanupSession(incomingPlanned).catch((error) => {
            expect(error).toBe(failure);
          });
        }
        if (path === 'eviction') expect(injection).toHaveBeenCalledOnce();
        expect(
          f.effects
            .slice(beforeEffects)
            .filter((effect) => effect.kind === 'bridge.close' || effect.kind === 'sandbox.delete')
        ).toEqual([]);
        expect(await readResidentLifecycle()).toEqual(residentLifecycle);
        const afterSnapshot = await readAdmittedResidentEvidenceSnapshot(coreDb, undefined);
        expect(afterSnapshot.harnesses).toContainEqual(
          expect.objectContaining({
            sandbox_runtime_id: residentIncarnationId,
            lifecycle_state: 'open',
            drain_state: 'accepting',
          })
        );
        expect(store.getTurnById(sibling.id)).toEqual(sibling);
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, own.attemptId)).toMatchObject({
          phase: 'closed',
          disposition: 'not_accepted',
          operationId: null,
          terminalCause: 'turn-start-failed',
        });
      } finally {
        injection.mockRestore();
      }
    }
  );
});
