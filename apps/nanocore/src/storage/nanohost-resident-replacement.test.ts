import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
  modelNativeTaskVolumeInspection,
} from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { isCurrentAgentSessionStatus } from './workspace-file-records.js';

async function assertJoinsOrdinarySameThreadResident(
  scenario:
    | 'compatible'
    | 'switch agent'
    | 'claim mismatch'
    | 'binding mismatch'
    | 'attachment generation changed'
    | 'unknown close'
) {
  const root = mkdtempSync(join(tmpdir(), 'resident-replacement-'));
  const coreDb = openCoreDb(root);
  let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
  let restoreVolumePeer: (() => void) | undefined;
  try {
    applyMigrations(coreDb);
    const userId = ensureLocalUser(coreDb);
    const actor = { kind: 'user', id: userId } as const;
    const manifests = ['agent_original', 'agent_successor'].map(
      (agentId) =>
        createTestAgentSetup({
          agentId,
          imageRef: `sha256:${'a'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }).manifest
    );
    for (const manifest of manifests) await admitTestNativeEnvironmentForRoot(coreDb, manifest);

    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    const store = await createDemoStore({ dataRoot: root, knowledge: [] });
    await shutdownControlStoreWorkerClient();
    const identityId = testEntityId('host', 'resident-replacement');
    const target = await recordTestNativeRuntimeTarget(coreDb, 'target_local', { identityId });
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    if (!owner) throw new Error('Replacement fixture requires the admitted NanoHost writer.');
    await owner.enrollTransport({
      kind: 'enroll',
      actor: { kind: 'local', userId },
      record: {
        tokenId: testEntityId('nhtok', 'resident-replacement'),
        tokenHash: `sha256:${'e'.repeat(64)}`,
        ownerNanoHostIdentityId: identityId,
        deploymentId: target.deploymentId,
        responsibleServerAdminActorId: userId,
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    });
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(root),
      agentManifests: manifests,
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Resident replacement fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    const inspect = modelNativeTaskVolumeInspection(
      native.sessionDispatch,
      target.connectionGeneration
    );
    const volumePeer = vi.spyOn(native.sessionDispatch, 'effect').mockImplementation(inspect);
    restoreVolumePeer = () => volumePeer.mockRestore();

    const publish = async (label: string, agentId: string) => {
      const text = `Ordinary ${label} Turn in the same Thread.`;
      const requestId = testEntityId('tu', `resident-${label}-request`).slice(3);
      const { turn } = await createNativeCommandTurn(
        store,
        { requestId, agentId },
        workspaceId,
        threadId,
        text,
        actor,
        undefined,
        { status: 'pending', executorKind: 'worker' }
      );
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        requestId,
        queueEntryId: `resident-${label}`,
        requestedAgentId: agentId,
        workspaceId,
        threadId,
        turnId: turn.id,
        text,
        triggerActor: actor,
      });
      return {
        entry,
        attemptId: testEntityId('attempt', `resident-${label}`),
        agentSessionId: testEntityId('as', `resident-${label}`),
      };
    };
    const first = await publish('original', manifests[0]!.id);
    await (
      await native.admitTurn(first.entry, {
        ...first,
        candidateAgentSessionId: first.agentSessionId,
      })
    ).complete();
    const original = store.getAgentSession(first.agentSessionId);
    const history = store.getTurnEvents(first.entry.turnId);
    const originalAttempt = requireSchedulerExecutionAttempt(coreDb, first.attemptId);
    expect(originalAttempt.phase).toBe('closed');
    expect(original).toMatchObject({
      status: 'idle',
      nativeHandleDigest: 'a'.repeat(64),
      retainedStorage: { attachmentGeneration: expect.any(Number) },
    });

    const compatible = scenario === 'compatible';
    const second = await publish('successor', manifests[compatible ? 0 : 1]!.id);
    const effectCount = native.effects.length;
    const commands: Array<{ operation: string; hasResume: boolean; agentSessionId: unknown }> = [];
    const unknownClose = scenario === 'unknown close';
    if (unknownClose) native.peerFaults.failSandboxDelete = true;
    const receive = native.runtime.acceptNanoHostHarnessCommand;
    const commandSpy = vi
      .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
      .mockImplementation(async (request) => {
        const actual = await receive(request);
        if (actual)
          commands.push({
            operation: actual.operation,
            hasResume: actual.body.resume != null,
            agentSessionId: actual.body.agentSessionId,
          });
        if (unknownClose && actual?.operation === 'session.close')
          throw new Error('Fixture loses the original close result after dispatch.');
        return actual;
      });
    const backend = native.executor.executionBackend as WorkerGovernanceBackend;
    const prepare = backend.prepareAgentSessionContinuity!;
    let retirementAttempted = false;
    const predecessorSpy = vi
      .spyOn(backend, 'prepareAgentSessionContinuity')
      .mockImplementation(async (input) => {
        if (input.reuseAllowed) return prepare.call(backend, input);
        retirementAttempted = true;
        if (scenario === 'claim mismatch')
          return prepare.call(backend, { ...input, admissionAttemptId: first.attemptId });
        if (scenario === 'binding mismatch')
          return prepare.call(backend, { ...input, agentSessionId: second.agentSessionId });
        if (scenario === 'attachment generation changed') {
          expect(
            mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite
                .prepare(
                  'UPDATE worker_storage_bindings SET attachment_generation = attachment_generation + 1 WHERE storage_ref = ?'
                )
                .run(original.retainedStorage!.storageRef)
            ).changes
          ).toBe(1);
        }
        return prepare.call(backend, input);
      });
    try {
      const agentSessionId = compatible ? first.agentSessionId : second.agentSessionId;
      const admission = native.admitTurn(second.entry, {
        ...second,
        agentSessionId,
        candidateAgentSessionId: second.agentSessionId,
      });
      const retiredEffects = () =>
        native!.effects
          .slice(effectCount)
          .filter(({ kind }) => ['bridge.close', 'sandbox.delete'].includes(kind));
      if (compatible || scenario === 'switch agent') {
        await (await admission).complete();
        expect(store.getTurnById(second.entry.turnId)).toMatchObject({
          status: 'completed',
          agentSessionId,
        });
        if (compatible) {
          expect(retirementAttempted).toBe(false);
          expect(commands.some(({ operation }) => operation === 'session.close')).toBe(false);
          expect(retiredEffects()).toEqual([]);
        } else {
          expect(retirementAttempted).toBe(true);
          expect(retiredEffects().filter(({ kind }) => kind === 'sandbox.delete')).toHaveLength(1);
          const closed = commands.findIndex(({ operation }) => operation === 'session.close');
          const opened = commands.findIndex(({ operation }) => operation === 'session.open');
          expect(closed).toBeGreaterThanOrEqual(0);
          expect(opened).toBeGreaterThan(closed);
          expect(commands[closed]?.agentSessionId).toBe(first.agentSessionId);
          expect(commands[opened]).toMatchObject({ agentSessionId, hasResume: false });
          expect(store.getAgentSession(first.agentSessionId)).toMatchObject({
            status: 'closed',
            nativeHandleDigest: original.nativeHandleDigest,
            retainedStorage: original.retainedStorage,
          });
        }
      } else {
        await expect(admission).rejects.toMatchObject({ code: 'recovery_required' });
        expect(retirementAttempted).toBe(true);
        if (unknownClose) {
          expect(commands.filter(({ operation }) => operation === 'session.close')).toEqual([
            {
              operation: 'session.close',
              hasResume: false,
              agentSessionId: first.agentSessionId,
            },
          ]);
          expect(commands.some(({ operation }) => operation === 'session.open')).toBe(false);
          expect(
            readAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite
                .prepare(`SELECT s.drain_state AS drain, h.operation_state AS operation
                FROM sandbox_runtime_records s JOIN harness_instance_records h
                  ON h.sandbox_runtime_id=s.sandbox_runtime_id
                JOIN agent_session_runtime_bindings b ON b.harness_instance_id=h.harness_instance_id
                WHERE b.agent_session_id=?`)
                .get(first.agentSessionId)
            )
          ).toEqual({ drain: 'draining', operation: 'unknown' });
        } else {
          expect(commands).toEqual([]);
          expect(retiredEffects()).toEqual([]);
        }
        expect(store.getAgentSession(first.agentSessionId)).toEqual(original);
      }
      expect(store.getTurnEvents(first.entry.turnId)).toEqual(history);
      expect(requireSchedulerExecutionAttempt(coreDb, first.attemptId)).toEqual(originalAttempt);
      expect(
        store
          .listThreadAgentSessions(workspaceId, threadId)
          .filter((session) => isCurrentAgentSessionStatus(session.status))
          .map(({ id }) => id)
      ).toEqual([scenario === 'switch agent' ? second.agentSessionId : first.agentSessionId]);
    } finally {
      predecessorSpy.mockRestore();
      commandSpy.mockRestore();
    }
  } finally {
    restoreVolumePeer?.();
    await native?.restore();
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it.each([
  'compatible',
  'claim mismatch',
  'binding mismatch',
  'attachment generation changed',
  'switch agent',
  'unknown close',
] as const)(
  'joins ordinary same-Thread admission to the original resident: %s',
  assertJoinsOrdinarySameThreadResident
);
