// Contract: docs/core/sandbox.md and docs/core/runtime-model.md: incompatible-idle Sandbox
// selection traverses past closing unproved-stop slots to select an open idle slot in either
// census order without mutating slot records or emitting peer effects.
import { rmSync } from 'node:fs';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import {
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { testVolumeAllocation } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';

interface ForcedIdleSandboxInspector extends WorkerGovernanceBackend {
  inspectIncompatibleIdleSandbox(
    pkg: unknown,
    forceRetirement: boolean,
    runtimeTargetId: string
  ): Promise<unknown>;
}

function requireForcedIdleSandboxInspector(executionBackend: unknown): ForcedIdleSandboxInspector {
  const backend = requireWorkerGovernanceBackend(executionBackend);
  const candidate = backend as Partial<ForcedIdleSandboxInspector>;
  if (typeof candidate.inspectIncompatibleIdleSandbox !== 'function') {
    throw new Error('Expected NanoHost forced idle Sandbox inspector on executionBackend.');
  }
  return backend as ForcedIdleSandboxInspector;
}

describe('worker idle Sandbox slot selection', () => {
  async function arrangeIdleSlotTraversal(heldId: string) {
    const coreDb = await createNativeFactoryCoreDb('openkit-idle-slot-selection-');
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(coreDb.dataRoot),
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Slot traversal',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
    });
    let idle: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
    onTestFinished(async () => {
      await idle?.cleanup();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });

    const turnId = testEntityId('tu', 'slot-traversal-idle');
    const attemptId = testEntityId('attempt', 'slot-traversal-idle');
    const launchId = testEntityId('launch', 'slot-traversal-idle');
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:slot-traversal-idle',
      requestId: testEntityId('tu', 'slot-traversal-request').slice(3),
      requestedAgentId: manifest.id,
      workspaceId,
      threadId: DEMO_THREAD_ID,
      turnId,
      text: 'Leave the original resident idle.',
      triggerActor: { kind: 'user', id: ownerUserId },
    });
    await publishFactoryAdmission(store, entry);
    idle = await native.admitTurn(entry, {
      attemptId,
      launchId,
      candidateLaunchId: launchId,
    });
    await idle.complete();
    expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase).toBe('closed');
    const record = (await readAdmittedBackendSession(coreDb, attemptId))!;
    const idleId = record.originalPlacement?.incarnationId;
    expect(idleId).toBeDefined();
    const timestamp = new Date().toISOString();
    const sibling = testVolumeAllocation(
      record.originPhysicalEpoch,
      timestamp,
      'unproved-original-stop-slot',
      heldId
    );
    // Simulate the admitted two-slot census. This does not enable dual physical provider Create.
    sandboxFixture(coreDb)('stage', {
      slots: 2,
      allocation: {
        ...sibling.sandboxAllocation,
        runtimeTargetId: record.runtimeTargetId,
        timestamp,
      },
      stop: { sandboxRuntimeId: heldId, stopRequestId: 'unproved-slot-stop', timestamp },
    });
    const slots = async () => {
      const rows =
        (await readAdmittedNanoHostNamed(coreDb, 'nanohost.sandbox-runtime-records', {
          targetId: record.runtimeTargetId,
        })) ?? [];
      const sorted = [...rows].sort((left, right) =>
        left.incarnationId.localeCompare(right.incarnationId)
      );
      return Promise.all(
        sorted.map(async (row) => {
          const { durableSandbox } = await readAdmittedNanoHostNamed(
            coreDb,
            'nanohost.durable-sandbox',
            ['', row.incarnationId]
          );
          return { id: row.incarnationId, state: durableSandbox?.lifecycleState };
        })
      );
    };
    const backend = requireForcedIdleSandboxInspector(native.executor.executionBackend);
    return { backend, idle, idleId: idleId!, native, record, slots };
  }

  it('Core looks past an occupied unproved Stop to the idle live slot', async () => {
    const firstId = 'sbxi_00000000-0000-7000-8000-000000000001';
    const { backend, idle, idleId, native, record, slots } =
      await arrangeIdleSlotTraversal(firstId);
    const before = await slots();
    expect(before).toEqual([
      { id: firstId, state: 'closing' },
      { id: idleId, state: 'open' },
    ]);
    const effects = native.effects.length;
    expect(
      await backend.inspectIncompatibleIdleSandbox(idle.pkg, true, record.runtimeTargetId)
    ).toMatchObject({
      sandboxRuntimeId: idleId,
      sandboxBindingRef: record.sandboxBindingRef,
    });
    expect(await slots()).toEqual(before);
    expect(native.effects).toHaveLength(effects);
  });

  it('the first idle slot remains selectable with a later held sibling', async () => {
    const heldId = 'sbxi_ffffffff-ffff-7000-8000-000000000001';
    const { backend, idle, idleId, native, record, slots } = await arrangeIdleSlotTraversal(heldId);
    const before = await slots();
    expect(before).toEqual([
      { id: idleId, state: 'open' },
      { id: heldId, state: 'closing' },
    ]);
    const effects = native.effects.length;
    expect(
      await backend.inspectIncompatibleIdleSandbox(idle.pkg, true, record.runtimeTargetId)
    ).toMatchObject({
      sandboxRuntimeId: idleId,
      sandboxBindingRef: record.sandboxBindingRef,
    });
    expect(await slots()).toEqual(before);
    expect(native.effects).toHaveLength(effects);
  });
});
