// Contract: docs/core/credentials.md: contradictory runtime-file credential lineage and
// unsupported legacy inline providerCredentials are refused before any materialization effects
// or worker storage bindings are created.
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  planSessionWorkspaceMaterialization,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { describe, expect, it, onTestFinished } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedResidentEvidenceSnapshot,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  stockCreateReceipt,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { standardNanoHostImageInspection } from '../test-support/worker-supply-resident.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { recordWorkerBackendSessionMaterializing } from './worker-backend-sessions.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import { workerCredentialFileBinding } from './worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';

describe('worker credential preflight validation before materialization', () => {
  it('refuses contradictory runtime-file lineage and unsupported Providers before effects', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-credential-preflight-');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });

    const effects: NanoHostSessionEffectRequest[] = [];
    const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
      effects.push(request);
      if (request.kind === 'image.acquire') return { digest: `sha256:${'e'.repeat(64)}` };
      if (request.kind === 'image.inspect') return standardNanoHostImageInspection(request);
      if (request.kind === 'sandbox.create') {
        return stockCreateReceipt(request.input, TEST_NANOHOST_PHYSICAL_EPOCH).consumer;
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

    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    await recordTestNativeRuntimeTarget(coreDb, 'target_credentials', {
      identityId: 'identity_credentials',
      deploymentId: 'deployment_credentials',
      physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
    });

    const setup = createTestAgentSetup({ adapter: 'codex' });
    await admitFactoryNativeEnvironment(coreDb, setup.manifest);
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      store,
      ...(owner ? { nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }) } : {}),
      readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
      env: {},
      nanoHostSessionDispatch: sessionDispatch,
      workerControlGateway: new WorkerControlGateway(),
    });
    const backend = requireWorkerGovernanceBackend(runtime.turnExecutor.executionBackend);

    const grantId = testEntityId('grant', randomUUID());
    const referenceId = testEntityId('vault', randomUUID());
    const targetPath = `/sandbox/${randomUUID()}/${randomUUID()}`;
    const launchId = testEntityId('launch', 'agent-session-credentials');
    const turnId = testEntityId('tu', 'turn-credentials');
    const attemptId = testEntityId('attempt', 'lease-credentials');
    const sandboxBindingRef = `lease-binding:${attemptId}`;
    const triggerActor = { kind: 'user' as const, id: ownerUserId };
    const turn = await store.createTurn(
      workspaceId,
      threadId,
      'Validate runtime-file credential lineage',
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
      turnInput: 'Validate runtime-file credential lineage',
      workspaceCwd: '/workspace',
      workspaceRoots: [],
    });
    const workSlotRef = workerStorageDefaultWorkSlotRef(workspaceId, threadId);
    const basePackage: AgentEnvironmentPackage = {
      ...resolved,
      snapshotId: 'snapshot-credentials',
      credentials: {
        declarations: [
          { id: 'static_file', visibility: 'runtime-file', vaultGrantId: grantId, targetPath },
        ],
      },
      extensions: {
        ...resolved.extensions,
        openkit: {
          ...(resolved.extensions.openkit as Record<string, unknown>),
          workerStorage: { workSlotRef },
        },
      },
    };
    const sessionWorkspace = planSessionWorkspaceMaterialization({
      environmentPackage: basePackage,
    });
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

    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${attemptId}`,
      requestId: null,
      requestedAgentId: environmentPackage.agent.agentId,
      workspaceId,
      threadId,
      turnId,
      text: 'Validate runtime-file credential lineage',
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

    const prepared = {
      declarationId: 'static_file',
      grantId,
      planId: `plan_${environmentPackage.snapshotId}_static_file`,
      receiptId: `receipt_${environmentPackage.snapshotId}_static_file`,
      vaultReferenceId: referenceId,
      materialVersion: 1,
      targetPath,
    };
    // The accepted static-file feature replaces blanket refusal. Exact lineage and
    // the four required protections remain mandatory before any placement effect.
    expect(workerCredentialFileBinding(prepared)).toEqual({
      declarationId: prepared.declarationId,
      planId: prepared.planId,
      receiptId: prepared.receiptId,
      material: { referenceId, version: 1, format: 'utf8' },
      target: { kind: 'file', path: targetPath },
      access: 'read-only',
      requiredProtection: {
        ephemeral: true,
        outsideRetainedStorage: true,
        excludedFromCapture: true,
        excludedFromExport: true,
      },
    });
    for (const patch of [
      { declarationId: 'different_declaration' },
      { grantId: testEntityId('grant', randomUUID()) },
      { planId: `plan_${randomUUID()}` },
      { receiptId: `receipt_${randomUUID()}` },
      { targetPath: `/sandbox/${randomUUID()}/${randomUUID()}` },
      { materialVersion: 0 },
    ]) {
      await expect(
        backend.materialize(environmentPackage, {
          sandboxBindingRef,
          runtimeFileCredentials: [{ ...prepared, ...patch }],
          workspaceRoots: [],
        })
      ).rejects.toThrow();
      expect(effects).toEqual([]);
      expect(
        (await readAdmittedResidentEvidenceSnapshot(coreDb, undefined)).storageBindings
      ).toEqual([]);
    }

    await expect(
      backend.materialize(environmentPackage, {
        providerCredentials: [
          {
            credentialKey: 'EXAMPLE_TOKEN',
            credentialValue: 'provider-secret',
            providerInstanceId: 'provider-example',
            providerType: 'generic',
          },
        ],
        workspaceRoots: [],
      })
    ).rejects.toThrow('Provider credential materialization is not supported');
    expect(effects).toEqual([]);
  });
});
