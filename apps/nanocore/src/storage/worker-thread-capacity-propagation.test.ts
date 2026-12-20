import { rmSync } from 'node:fs';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { schedulerExecutionCorrelation } from '../runtime/execution-attempt-records.js';
import type * as harnessRecords from '../runtime/nanohost-harness-records.js';
import { runSchedulerDispatchLoop } from '../runtime/scheduler-dispatch-loop.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-turn-executor.js';
import {
  mutateAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  originalLaunch,
  publishFactoryAdmission,
  readFactoryResidentWorker,
  readFactoryStorageBinding,
  threadProof,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { readNanoHostCleanupOnly } from './nanohost-recovery-native.js';
import { readPublishedTurnRun } from './work-turn-admission-read.js';

describe('worker thread capacity propagation and pre-submit refusal', () => {
  const createdRoots: string[] = [];

  afterAll(async () => {
    await shutdownControlStoreWorkerClient();
    for (const root of createdRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(
    [
      { authored: undefined, bound: 20 },
      { authored: 8, bound: 8 },
    ].flatMap((capacity) =>
      ['pre-submit', ...(capacity.bound === 8 ? ['pre-submit-stale-generation'] : [])].map(
        (fault) => ({ ...capacity, fault })
      )
    )
  )(
    'propagates authored/default capacity $bound through sequential Thread Turns and preserves command and release owners ($fault)',
    async ({ authored, bound, fault }) => {
      const coreDb = await createNativeFactoryCoreDb('openkit-capacity-prop-');
      const dataRoot = coreDb.dataRoot;
      createdRoots.push(dataRoot);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const threadIds = Array.from({ length: 1 }, (_, i) =>
        testEntityId('th', `bound_${bound}_${i}`)
      );
      for (const id of threadIds) await store.createThread(workspaceId, 'Bound cohort', id);
      const manifest = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      await admitFactoryNativeEnvironment(coreDb, manifest);
      const readRuntimeConfig = () => {
        const config = loadRuntimeConfig(dataRoot);
        return createInMemoryRuntimeConfigSnapshot({
          ...config,
          ...(authored === undefined
            ? {}
            : {
                openKitConfig: {
                  ...config.openKitConfig,
                  nanohost: {
                    ...config.openKitConfig.nanohost,
                    maxActiveTurnsPerSandbox: authored,
                  },
                },
              }),
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Bound fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
      };
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig,
        requireTerminalSessionClose: () => false,
      });
      const backend = native.executor.executionBackend as WorkerGovernanceBackend;
      const cohort: Array<Awaited<ReturnType<typeof native.admitTurn>>> = [];
      const joins: Promise<unknown>[] = [];
      const commands: harnessRecords.NanoHostHarnessCommand[] = [];
      const results: Parameters<typeof native.runtime.acceptNanoHostHarnessResult>[0][] = [];
      const supplied = new Map<string, AgentEnvironmentPackage>();
      const firstCleanup = Promise.withResolvers<void>();
      const continueFirst = Promise.withResolvers<void>();
      const firstReleasing = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      let firstProof: Parameters<typeof backend.release>[0]['proof'] | undefined;
      const materialize = backend.materialize.bind(backend);
      const materializations = vi
        .spyOn(backend, 'materialize')
        .mockImplementation(async (pkg, ...args) => {
          supplied.set(pkg.snapshotId, pkg);
          return materialize(pkg, ...args);
        });
      const accept = native.runtime.acceptNanoHostHarnessCommand;
      const sent = vi
        .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
        .mockImplementation(async (command) => {
          // Worker Control: the preceding exact result settles before this Harness dispatches again.
          expect(results.at(-1)?.operationId).toBe(commands.at(-1)?.operationId);
          if (commands.length > 0) expect(command.sequence).toBe(commands.at(-1)!.sequence + 1);
          const wire = await accept(command);
          const { launchId, harnessHandleId, turnId, leaseId, packageSnapshotId, maxActiveTurns } =
            wire.body;
          commands.push({
            ...wire,
            body: {
              launchId,
              harnessHandleId,
              turnId,
              leaseId,
              packageSnapshotId,
              maxActiveTurns,
            },
          });
          return wire;
        });
      const acceptResult = native.runtime.acceptNanoHostHarnessResult;
      const received = vi
        .spyOn(native.runtime, 'acceptNanoHostHarnessResult')
        .mockImplementation(async (result, ...settlement) => {
          expect(result).toMatchObject({
            harnessInstanceId: commands.at(-1)!.harnessInstanceId,
            operationId: commands.at(-1)!.operationId,
            sequence: commands.at(-1)!.sequence,
          });
          await acceptResult(result, ...settlement);
          results.push(result);
        });
      const cleanup = backend.cleanupSession.bind(backend);
      const cleanups = vi
        .spyOn(backend, 'cleanupSession')
        .mockImplementation(async (identity, ...args) => {
          if (identity.packageSnapshotId === cohort[0]?.pkg.snapshotId) {
            firstCleanup.resolve();
            await continueFirst.promise;
          }
          return cleanup(identity, ...args);
        });
      // Chain the fixture's existing real release observer; never change a held correlation.
      const release = vi.mocked(backend.release);
      const actualRelease = release.getMockImplementation()!;
      release.mockImplementation(async (input) => {
        if (input.attemptId === cohort[0]?.attempt.attemptId) {
          firstProof = input.proof;
          firstReleasing.resolve();
          await releaseFirst.promise;
        }
        return actualRelease(input);
      });
      /** Publishes ordinary work with the first binding's actual, currently revisioned association. */
      const entryFor = async (index: number, thread = index, selectCurrentStorage = true) => {
        const attemptId = testEntityId('attempt', `bound_${bound}_${index}`);
        const launchId = testEntityId('launch', `bound_${bound}_${index}`);
        const storage =
          selectCurrentStorage && cohort.length
            ? await readFactoryStorageBinding(
                coreDb,
                originalLaunch(coreDb, cohort[0]!.pkg.scope).retainedStorage!.storageRef
              )
            : null;
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `bound_request_${bound}_${index}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId: threadIds[thread]!,
          turnId: testEntityId('tu', `bound_${bound}_${index}`),
          text: `Bound ${bound} Turn ${index}`,
          triggerActor: { kind: 'user', id: ownerUserId },
          ...(storage
            ? {
                workerStorageChoice: {
                  kind: 'selected',
                  storageRef: storage.storageRef,
                  expectedRevision: storage.revision,
                  purpose: 'work',
                  goalId: null,
                  taskId: null,
                } as const,
              }
            : {}),
        });
        await publishFactoryAdmission(store, entry);
        return { entry, attemptId, launchId, candidateLaunchId: launchId };
      };
      const occupancy = () =>
        readTestEvidence(
          coreDb,
          (sqlite) =>
            sqlite
              .prepare(
                'SELECT COUNT(*) AS count, SUM(active_turn_count) AS active FROM harness_instance_records'
              )
              .get() as { count: number; active: number }
        );
      const physicalEffects = () =>
        native.effects.filter((e) => e.kind === 'bridge.close' || e.kind === 'sandbox.delete');
      try {
        const input = await entryFor(0);
        const admitted = await native.admitTurn(input.entry, input);
        cohort.push(admitted);
        expect(
          commands.find((c) => c.operation === 'turn.start' && c.body.turnId === input.entry.turnId)
            ?.body
        ).toMatchObject({
          launchId: input.launchId,
          leaseId: input.attemptId,
          packageSnapshotId: admitted.pkg.snapshotId,
        });
        expect(
          await backend.readThreadHandleLaunch?.({ workspaceId, threadId: input.entry.threadId })
        ).toMatchObject({ launchId: input.launchId });

        const first = cohort[0]!;
        expect(occupancy()).toEqual({ count: 1, active: 1 });
        expect(
          readTestEvidence(
            coreDb,
            (sqlite) =>
              sqlite
                .prepare(
                  'SELECT COUNT(*) AS count, MAX(max_active_turns) AS capacity FROM sandbox_runtime_records'
                )
                .get() as { count: number; capacity: number }
          )
        ).toEqual({ count: 1, capacity: bound });
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite.prepare('SELECT COUNT(*) AS count FROM harness_handles').get()
          )
        ).toEqual({ count: 1 });
        expect(
          new Set(
            commands
              .filter((c) => c.operation === 'session.open')
              .map((c) => c.body.harnessHandleId)
          ).size
        ).toBe(1);
        expect(new Set(cohort.map((c) => c.pkg.control.transcript?.root)).size).toBe(1);
        expect(native.effects.filter((e) => e.kind === 'sandbox.create')).toHaveLength(1);
        for (const open of commands.filter((c) => c.operation === 'session.open')) {
          expect(open.body.maxActiveTurns).toBe(bound);
          expect(results.find((r) => r.operationId === open.operationId)?.body).toMatchObject({
            maxActiveTurns: bound,
          });
        }
        // Accepted rc2 N=1 model: the active attempt holds the sole slot until custody release.
        expect(await backend.inspectMaterializationCapacity?.(first.pkg)).toBe(
          'capacity-saturated'
        );
        // Deliberate missed-observation fault after real acceptance; restore its exact prior facts.
        const inspected = first.attempt;
        const originalState = (await readAdmittedBackendSession(coreDb, inspected.attemptId))!
          .state;
        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare("UPDATE worker_backend_sessions SET state = 'launching' WHERE attempt_id = ?")
            .run(inspected.attemptId)
        );
        coreDb.sqlite
          .prepare(
            "UPDATE scheduler_execution_attempts SET disposition = 'unknown' WHERE attempt_id = ?"
          )
          .run(inspected.attemptId);
        try {
          expect(await backend.inspect!(schedulerExecutionCorrelation(inspected))).toMatchObject({
            disposition: 'accepted',
            execution: 'running',
          });
        } finally {
          await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare('UPDATE worker_backend_sessions SET state = ? WHERE attempt_id = ?')
              .run(originalState, inspected.attemptId)
          );
          coreDb.sqlite
            .prepare('UPDATE scheduler_execution_attempts SET disposition = ? WHERE attempt_id = ?')
            .run(inspected.disposition, inspected.attemptId);
        }
        const firstFinished = first.complete();
        joins.push(firstFinished);
        void firstFinished.catch(() => undefined);
        const firstClosed = firstFinished.then(() => {
          throw new Error('Native first Turn completed before its held closeout gate.');
        });
        await Promise.race([firstCleanup.promise, firstClosed]);
        const livePackage = supplied.get(first.pkg.snapshotId)!;
        const transcript = livePackage.control.transcript!;
        const beforeExports = native.effects.filter((e) => e.kind === 'file.export').length;
        livePackage.control.transcript = {
          ...transcript,
          eventsPath: `${workerSessionInputPaths(first.pkg.scope.launchId).root}/outputs/events.jsonl`,
        };
        try {
          await expect(backend.collectTranscript!(first.pkg.snapshotId, true)).rejects.toThrow(
            'Turn capture'
          );
        } finally {
          livePackage.control.transcript = transcript;
        }
        expect(native.effects.filter((e) => e.kind === 'file.export')).toHaveLength(beforeExports);
        continueFirst.resolve();
        await Promise.race([firstReleasing.promise, firstClosed]);
        expect(firstProof).toMatchObject({
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        });
        expect((await readAdmittedBackendSession(coreDb, first.attempt.attemptId))!.state).toBe(
          'cleaned'
        );
        expect(
          attempts.requireSchedulerExecutionAttempt(coreDb, first.attempt.attemptId)
        ).toMatchObject({ phase: 'closing', fenceRef: null });
        expect(occupancy()).toEqual({ count: 1, active: 0 });
        // Accepted rc2 N=1 model: the Closing original keeps its charge until custody release.
        expect(await backend.inspectMaterializationCapacity?.(first.pkg)).toBe(
          'capacity-saturated'
        );
        const incoming = await entryFor(bound, 0);
        const closingEffects = native.effects.length;
        const closingCommands = commands.length;
        const deferred = await runSchedulerDispatchLoop({
          coreDb,
          store,
          turnExecutor: native.executor,
          executionBackend: backend,
          ...readRuntimeConfig(),
          maxDispatches: 1,
        });
        expect(deferred).toMatchObject({
          startedTurns: [],
          terminalResult: { status: 'queued', reason: 'thread-busy' },
        });
        expect(native.effects).toHaveLength(closingEffects);
        expect(commands).toHaveLength(closingCommands);
        expect(store.getTurnById(incoming.entry.turnId).status).toBe('pending');
        expect(
          attempts.requireSchedulerExecutionAttempt(coreDb, first.attempt.attemptId)
        ).toMatchObject({ phase: 'closing', fenceRef: null });
        releaseFirst.resolve();
        await firstFinished;
        expect(
          attempts.requireSchedulerExecutionAttempt(coreDb, first.attempt.attemptId)
        ).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
        expect(await backend.inspectMaterializationCapacity?.(first.pkg)).toBe('available');
        const resident = (await readFactoryResidentWorker(coreDb, first.pkg.scope))!;
        expect(resident).toMatchObject({ id: first.pkg.scope.launchId, occupiedTurnId: null });
        const prior = threadProof(coreDb, first.pkg.scope);
        expect(prior?.launchId).toBe(resident.id);

        const completed = store.getTurnById(first.pkg.scope.turnId);
        const residentRows = readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT lifecycle_state, health_state, drain_state, cleanup_state FROM sandbox_runtime_records'
            )
            .all()
        );
        const refusal = new Error('Controlled pre-submit refusal.');
        const incomingFailure = native.executionFor(incoming.entry.turnId).execution.then(
          () => null,
          (error: unknown) => error
        );
        let faultEffects = -1;
        const beforeIncoming = commands.length;
        const readRelease = (db: ReturnType<typeof openWorkspaceDb>) =>
          db.sqlite
            .prepare(`SELECT s.state, e.revision,
            json_extract(s.control_json,'$.outputRefs') AS outputs
            FROM control_execution_steps s JOIN control_executions e ON e.id=s.execution_id
            WHERE e.work_id=? AND json_extract(s.invocation_json,'$.carriage.operation')='worker.release'`)
            .all(incoming.entry.turnId);
        const readAnchor = () =>
          readTestEvidence(coreDb, (sqlite) =>
            readNanoHostCleanupOnly(
              sqlite,
              attempts.requireSchedulerExecutionAttempt(coreDb, incoming.attemptId)
            )
          );
        const releaseReceipts = () =>
          coreDb.sqlite
            .prepare(`SELECT step_id FROM control_execution_steps
          WHERE execution_id=? AND step_id='worker-terminal-release' AND state='completed'`)
            .all(incoming.attemptId);
        const prepareFault = vi.spyOn(backend, 'prepareLaunch').mockImplementation(async () => {
          faultEffects = native.effects.length;
          if (fault === 'pre-submit-stale-generation') {
            await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite
                .prepare(`UPDATE worker_storage_bindings
              SET attachment_generation=attachment_generation+1 WHERE EXISTS (
                SELECT 1 FROM worker_storage_contributors AS c
                WHERE c.storage_ref=worker_storage_bindings.storage_ref
                  AND c.attachment_generation=worker_storage_bindings.attachment_generation
                  AND c.reservation_launch_id=?)`)
                .run(resident.id)
            );
          }
          throw refusal;
        });
        try {
          const rejected = native.admitTurn(incoming.entry, {
            ...incoming,
            launchId: resident.id,
          });
          await expect(rejected).rejects.toSatisfy(
            (error: unknown) => error instanceof AggregateError && error.errors[0] === refusal
          );
        } finally {
          prepareFault.mockRestore();
        }
        expect(faultEffects).toBeGreaterThanOrEqual(0);
        expect(await incomingFailure).toSatisfy(
          (error: unknown) => error instanceof AggregateError && error.errors[0] === refusal
        );
        expect(native.effects).toHaveLength(faultEffects);
        expect(commands).toHaveLength(beforeIncoming);
        expect(store.getTurnById(completed.id)).toEqual(completed);
        expect(await readFactoryResidentWorker(coreDb, first.pkg.scope)).toEqual(resident);
        expect(threadProof(coreDb, first.pkg.scope)).toEqual(prior);
        expect(
          readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT lifecycle_state, health_state, drain_state, cleanup_state FROM sandbox_runtime_records'
              )
              .all()
          )
        ).toEqual(residentRows);
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, incoming.attemptId)).toMatchObject(
          {
            phase: 'closed',
            disposition: 'not_accepted',
            fenceRef: null,
            operationId: null,
            deadline: null,
          }
        );
        // No T1 or cancellation receipt exists for the refused attempt. Only the first run owns the Thread.
        expect(occupancy()).toEqual({ count: 1, active: 0 });
        expect(physicalEffects()).toEqual([]);
        const workspace = openWorkspaceDb(dataRoot, workspaceId);
        let releaseRows: ReturnType<typeof readRelease>;
        try {
          releaseRows = readRelease(workspace);
          expect(releaseRows).toMatchObject([{ state: 'intent', outputs: '[]' }]);
          expect(readPublishedTurnRun(workspace.sqlite, incoming.entry)).toBeNull();
        } finally {
          workspace.sqlite.close();
        }
        const anchor = readAnchor();
        expect(anchor).toMatchObject({
          proof: null,
          session: {
            state: 'materialized',
            workspaceHandoffState: 'complete',
            physicalCleanedAt: null,
          },
        });
        expect(releaseReceipts()).toEqual([]);

        // The reopened fixture shares the outside effect log. The hold is that reopen adds none.
        const effectsBeforeReopen = native.effects.length;
        await native.restore();
        await shutdownControlStoreWorkerClient();
        const reopened = openCoreDb(dataRoot);
        const coldStore = await createDemoStore({ dataRoot });
        const cold = await createNativeTaskAdmissionFixture(
          reopened,
          coldStore,
          { readRuntimeConfig },
          native.outside
        );
        try {
          // The reopened runtime does not adopt the predecessor Sandbox or run restart cleanup.
          const coldBackend = cold.executor.executionBackend as WorkerGovernanceBackend;
          const capacity = async () => coldBackend.inspectMaterializationCapacity!(first.pkg);
          if (fault === 'pre-submit-stale-generation') {
            await expect(capacity()).rejects.toThrow('NanoHost runtime storage is unavailable.');
          } else {
            await expect(capacity()).resolves.toBe('capacity-saturated');
          }
          expect(cold.effects).toHaveLength(effectsBeforeReopen);
          expect(coldStore.getTurnById(completed.id)).toEqual(completed);
          expect(await readFactoryResidentWorker(reopened, first.pkg.scope)).toEqual(resident);
          expect(threadProof(reopened, first.pkg.scope)).toEqual(prior);
        } finally {
          await cold.restore();
          reopened.sqlite.close();
        }
      } finally {
        continueFirst.resolve();
        releaseFirst.resolve();
        await Promise.allSettled([...joins, ...cohort.map((c) => c.cleanup())]);
        release.mockImplementation(actualRelease);
        cleanups.mockRestore();
        materializations.mockRestore();
        sent.mockRestore();
        received.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    },
    180_000
  );
});
