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
import { readResidentWorker } from '../runtime/nanohost-attempt-records.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import {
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
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceReadDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { readOriginalTurnRun } from './turn-launch-records.js';

it.each([
  'compatible',
  'switch agent',
  'claim mismatch',
  'binding mismatch',
  'attachment generation changed',
  'unknown close',
] as const)(
  'joins ordinary same-Thread admission to the original resident: %s',
  async (scenario) => {
    const root = mkdtempSync(join(tmpdir(), 'resident-replacement-'));
    const coreDb = openCoreDb(root);
    let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
    try {
      applyMigrations(coreDb);
      const userId = ensureLocalUser(coreDb);
      const actor = { kind: 'user', id: userId } as const;
      const manifests = ['agent_original', 'agent_successor'].map(
        (agentId) =>
          createTestAgentSetup({
            agentId,
            // An Agent name alone no longer requires physical retirement under custody.
            imageRef: `sha256:${(scenario === 'switch agent' && agentId === 'agent_successor' ? 'b' : 'a').repeat(64)}`,
            requiredCapabilities: ['trusted-worker-inference-relay'],
          }).manifest
      );
      for (const manifest of manifests) await admitTestNativeEnvironmentForRoot(coreDb, manifest);

      const workspaceId = DEMO_WORKSPACE_ID;
      const threadId = DEMO_THREAD_ID;
      const store = await createDemoStore({ dataRoot: root, knowledge: [] });
      await shutdownControlStoreWorkerClient();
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
      const resident = () =>
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readResidentWorker(sqlite, { workspaceId, threadId })
        );
      const originalRun = (run: typeof first) => {
        const scoped = openWorkspaceReadDb(root, workspaceId);
        try {
          return readOriginalTurnRun(
            scoped.sqlite,
            workspaceId,
            threadId,
            run.entry.turnId,
            run.attemptId
          );
        } finally {
          scoped.sqlite.close();
        }
      };
      const original = resident()!;
      const admissionHistory = originalRun(first);
      expect(admissionHistory.launch).toMatchObject({
        launchId: first.agentSessionId,
        retainedStorage: original.retainedStorage,
      });
      const history = store.getTurnEvents(first.entry.turnId);
      const originalAttempt = requireSchedulerExecutionAttempt(coreDb, first.attemptId);
      expect(originalAttempt.phase).toBe('closed');
      expect(original).toMatchObject({
        state: 'claimed',
        occupiedTurnId: null,
        releasedAt: expect.any(String),
        runId: first.attemptId,
        nativeHandleDigest: 'a'.repeat(64),
        retainedStorage: { attachmentGeneration: expect.any(Number) },
      });

      const compatible = scenario === 'compatible';
      const second = await publish('successor', manifests[compatible ? 0 : 1]!.id);
      const effectCount = native.effects.length;
      const commands: Array<{ operation: string; hasResume: boolean; agentSessionId: unknown }> =
        [];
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
          });
          expect(originalRun(second).launch.launchId).toBe(agentSessionId);
          if (compatible) {
            expect(retirementAttempted).toBe(false);
            expect(commands.some(({ operation }) => operation === 'session.close')).toBe(false);
            expect(retiredEffects()).toEqual([]);
          } else {
            expect(retirementAttempted).toBe(true);
            expect(retiredEffects().filter(({ kind }) => kind === 'sandbox.delete')).toHaveLength(
              1
            );
            const closed = commands.findIndex(({ operation }) => operation === 'session.close');
            const opened = commands.findIndex(({ operation }) => operation === 'session.open');
            expect(closed).toBeGreaterThanOrEqual(0);
            expect(opened).toBeGreaterThan(closed);
            expect(commands[closed]?.agentSessionId).toBe(first.agentSessionId);
            expect(commands[opened]).toMatchObject({ agentSessionId, hasResume: false });
            expect(
              readAdmittedTestNanoHost(coreDb, (sqlite) =>
                sqlite
                  .prepare('SELECT 1 FROM harness_handles WHERE agent_session_id=?')
                  .get(first.agentSessionId)
              )
            ).toBeUndefined();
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
                JOIN harness_handles b ON b.harness_instance_id=h.harness_instance_id
                WHERE b.agent_session_id=?`)
                  .get(first.agentSessionId)
              )
            ).toEqual({ drain: 'draining', operation: 'unknown' });
          } else {
            expect(commands).toEqual([]);
            expect(retiredEffects()).toEqual([]);
          }
          expect(resident()).toMatchObject({
            id: original.id,
            runId: original.runId,
            participantId: original.participantId,
            nativeHandleDigest: original.nativeHandleDigest,
            retainedStorage: original.retainedStorage,
          });
        }
        expect(store.getTurnEvents(first.entry.turnId)).toEqual(history);
        expect(requireSchedulerExecutionAttempt(coreDb, first.attemptId)).toEqual(originalAttempt);
        expect(originalRun(first)).toEqual(admissionHistory);
        expect(resident()?.id).toBe(
          scenario === 'switch agent' ? second.agentSessionId : first.agentSessionId
        );
      } finally {
        predecessorSpy.mockRestore();
        commandSpy.mockRestore();
      }
    } finally {
      await native?.restore();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
