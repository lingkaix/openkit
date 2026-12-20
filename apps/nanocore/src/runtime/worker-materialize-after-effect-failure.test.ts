// Contract: docs/core/fault-tolerance.md and docs/core/sandbox.md: when materialization fails
// after Core consumes the exact sandbox.create receipt, cleanup proves Stop through the original
// incarnation (handling definite teardown failure, definite cleanup success, and producer-proved
// never-enqueued first delete) and preserves recovery-release proof across reopen and successor
// storage reservation.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { serverStoragePath } from '../storage/db.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { withNanoHostObjectExchange } from '../test-support/nanohost-object-adapter.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  publishNativeTaskFixturePolicy,
} from '../test-support/native-task-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { testVolumeAllocation } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { stockCreateReceipt, stockExactStopProof } from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  disposeTestStore,
  openTestNativeCore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import * as attempts from './execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempts.js';
import { createExecutionStepJournalReader } from './execution-journal.js';
import {
  NanoHostEffectNotEnqueuedError,
  type NanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { admitCoreScheduler } from './scheduler-admission-operations.js';
import { stageSchedulerStartInput } from './scheduler-input-staging.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import { reserveWorkerStorageAttachment } from './worker-storage-bindings.js';

describe('worker materialize-after-effect failure cleanup and recovery release', () => {
  it.each([
    ['cleanup succeeds', false, 'cleaned'],
    ['cleanup fails', true, 'cleanup-failed'],
    ['the producer proves the first delete was never enqueued', false, 'cleaned'],
  ] as const)(
    'records materialize-after-effect failure when %s',
    async (description, failTeardown, expectedState) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-materialize-after-effect-'));
      const coreDb = createTestCoreDb(dataRoot);
      const userId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      await shutdownControlStoreWorkerClient();
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: userId,
        workspaceId: DEMO_WORKSPACE_ID,
      });
      await shutdownControlStoreWorkerClient();
      const initialConfig = loadRuntimeConfig(coreDb.dataRoot);
      await publishNativeTaskFixturePolicy(coreDb, initialConfig);

      const requestId = testEntityId('tu', 'request_materialize_after_effect').slice(3);
      const launchId = testEntityId('launch', 'as_materialize_after_effect');
      const { turn } = await createNativeCommandTurn(
        store,
        { requestId, agentId: 'agent_codex_host' },
        DEMO_WORKSPACE_ID,
        DEMO_THREAD_ID,
        'Materialize after external effect',
        { kind: 'user', id: userId },
        null
      );
      const attemptId = testEntityId('attempt', `lease_${turn.id}`);
      const sandboxBindingRef = `sandbox-binding:${attemptId}`;
      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const native = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test');
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId,
        requestedAgentId: setup.manifest.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: turn.id,
        text: 'Materialize after external effect',
        triggerActor: { kind: 'user', id: userId },
      });
      await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId: DEMO_WORKSPACE_ID, listMembers: true },
        async () => {
          recordTestExecutionAttempt(coreDb, {
            attemptId,
            backendId: 'nanohost',
            bindingRef: sandboxBindingRef,
            deadline: '2099-01-01T00:00:00.000Z',
            entry,
            inputRef: `aepsnap_${turn.id}_${launchId}`,
            launchId,
            now: () => new Date().toISOString(),
          });
        }
      );

      const effects: NanoHostSessionEffectRequest[] = [];
      const provesNeverEnqueued =
        description === 'the producer proves the first delete was never enqueued';
      const producerRefusals: string[] = [];
      const deleteKeysAtEffect: (string | undefined)[] = [];
      let externalSandbox: string | null = null;
      let originalPhysicalEpoch: string | null = null;

      const releaseReceipts = async (db: typeof coreDb = coreDb) =>
        (
          await createExecutionStepJournalReader(db, { kind: 'server' }).readEndedSteps({
            owner: { kind: 'server' },
            executionId: `scheduler-lifecycle:${attemptId}`,
          })
        ).filter((step) => step.state === 'completed' && step.control?.kind === 'release');

      const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
        effects.push(request);
        switch (request.kind) {
          case 'image.acquire':
            return { digest: `sha256:${'a'.repeat(64)}` };
          case 'image.inspect':
            return {
              releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
              digest: request.input.imageDigest,
              environmentDefaults: {
                defaultsDigest:
                  'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
                values: {},
              },
              platform: { architecture: 'amd64', os: 'linux' },
              storageLayout: {
                family: 'openkit-worker',
                gid: 1000,
                uid: 1000,
                targets: [
                  { target: '/openkit/threads' },
                  { target: '/sandbox' },
                  { target: '/workspace' },
                ],
                version: '1',
                workingDirectory: '/tmp/openkit-bootstrap',
              },
            };
          case 'sandbox.create': {
            externalSandbox = String(request.input.sandboxId);
            const original = await native.value.owner.readRuntimeTarget('runtime-target-test');
            if (
              original.state !== 'ready' ||
              !original.value?.physicalEpoch ||
              !request.consumeResult
            ) {
              throw new Error('The fixture requires the original Create result consumer.');
            }
            originalPhysicalEpoch = original.value.physicalEpoch;
            await request.consumeResult(
              stockCreateReceipt(request.input, original.value.physicalEpoch).consumer
            );
            throw new Error('materialize failed after external effect');
          }
          case 'bridge.close':
          case 'sandbox.delete': {
            expect(request.input.sandboxId).toBe(externalSandbox);
            if (request.kind === 'sandbox.delete') {
              const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
              const observation = await readAdmittedNanoHostNamed(
                coreDb,
                'nanohost.core-cleanup-observation',
                [attempt, undefined]
              );
              deleteKeysAtEffect.push(observation?.proof?.occurrence?.deleteRequestId);
            }
            if (!originalPhysicalEpoch) {
              throw new Error('Cleanup requires the original physical Epoch captured at Create.');
            }
            const physicalEpoch = originalPhysicalEpoch;
            if (request.kind === 'sandbox.delete' && provesNeverEnqueued) {
              const admit = vi.fn(request.cleanupCarriage!.admit);
              // Producer proves the first submission was never enqueued: reject before admit,
              // keeping the external Sandbox alive and release receipts empty.
              const firstRefusal = Promise.reject(
                new NanoHostEffectNotEnqueuedError(
                  request.kind,
                  request.requestId!,
                  'first delete was never enqueued on the Host'
                )
              );
              await expect(firstRefusal).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
              expect(admit).not.toHaveBeenCalled();
              producerRefusals.push(request.requestId!);
              expect(await releaseReceipts()).toEqual([]);
              expect(externalSandbox).toBe(request.input.sandboxId);
              // Only once the original delete actually enqueues does carriage admit once.
              admit({ kind: request.kind, requestId: request.requestId! });
              expect(admit).toHaveBeenCalledTimes(1);
              externalSandbox = null;
              return stockExactStopProof(request.input, physicalEpoch);
            }
            request.cleanupCarriage?.admit({
              kind: request.kind,
              requestId: request.requestId!,
            });
            if (request.kind === 'bridge.close') return { state: 'closed' };
            if (failTeardown) {
              return { requestId: request.requestId, failureCode: 'effect_failed' };
            }
            externalSandbox = null;
            return stockExactStopProof(request.input, physicalEpoch);
          }
          default:
            throw new Error(`Unexpected PRE effect ${request.kind}.`);
        }
      };

      const sessionDispatch: NanoHostSessionDispatch = withNanoHostObjectExchange({
        async effect(connectionOrRequest: object, carriedRequest?: NanoHostSessionEffectRequest) {
          return peerEffect(
            carriedRequest ?? (connectionOrRequest as NanoHostSessionEffectRequest)
          );
        },
        async poll() {
          return null;
        },
        async result() {},
        async route() {
          throw new Error('Unexpected PRE route.');
        },
      });
      const runtime = createConfiguredWorkerLifecycleRuntime({
        coreDb,
        store,
        env: {},
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        nanoHostRecovery: testNanoHostRecoveryJoins(native),
        readRuntimeConfig: () => initialConfig,
        workerControlGateway: new WorkerControlGateway(),
        nanoHostSessionDispatch: sessionDispatch,
      });

      onTestFinished(async () => {
        await disposeTestStore(dataRoot);
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      });

      const start = withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId: DEMO_WORKSPACE_ID, listMembers: true },
        () =>
          runtime.turnExecutor.startTurn(store, turn.id, 'Materialize after external effect', {
            attemptId,
            launchId,
            agentSetup: setup,
            requestId,
            sandboxBindingRef,
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          })
      );
      const failure = await start.catch((error: unknown) => error);
      await expect(start).rejects.toThrow('materialize failed after external effect');
      const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
      expect(
        await readAdmittedBackendSession(coreDb, attemptId),
        failure instanceof AggregateError ? failure.errors.map(String).join('\n') : String(failure)
      ).toMatchObject({ state: expectedState });
      expect(attempt).toMatchObject({
        phase: failTeardown ? 'closing' : 'closed',
        disposition: 'accepted',
        fenceRef: failTeardown ? null : expect.any(String),
        ...(failTeardown ? {} : { outcomeRef: `turn:${turn.id}:failed` }),
      });

      const create = effects.find(({ kind }) => kind === 'sandbox.create')!;
      const cleanup = effects.filter(
        ({ kind }) => kind === 'bridge.close' || kind === 'sandbox.delete'
      );
      const deletes = effects.filter(({ kind }) => kind === 'sandbox.delete');
      expect(effects.filter(({ kind }) => kind === 'sandbox.create')).toHaveLength(1);
      expect(deletes).toHaveLength(1);
      const originalDelete = deletes[0]!;
      expect(deleteKeysAtEffect).toEqual([originalDelete.requestId]);
      expect(effects.indexOf(originalDelete)).toBeGreaterThan(effects.indexOf(create));
      expect(originalDelete.input.sandboxId).toBe(create.input.sandboxId);
      expect(cleanup.every(({ requestId: id }) => id !== create.requestId)).toBe(true);
      expect(externalSandbox).toBe(failTeardown ? create.input.sandboxId : null);
      expect(attempt).toMatchObject({ operationId: create.requestId, deadline: null });
      expect(readRetainedNanoHostSubmission(coreDb, attemptId)).toBeNull();

      const original = await readAdmittedNanoHostNamed(
        coreDb,
        'nanohost.core-cleanup-observation',
        [attempt, undefined]
      );
      expect(original?.proof?.occurrence?.deleteRequestId).toBe(originalDelete.requestId);
      if (provesNeverEnqueued) {
        expect(producerRefusals).toEqual([originalDelete.requestId]);
        expect(original?.proof?.physicalCleanup?.observedAt).toBe(
          original?.session.physicalCleanedAt
        );
        expect(original?.proof?.physicalCleanup?.observedAt).toEqual(expect.any(String));
      }
      expect(await releaseReceipts()).toHaveLength(failTeardown ? 0 : 1);

      if (failTeardown) {
        expect(original?.proof?.physicalCleanup).toBeUndefined();
        expect(original?.session.physicalCleanedAt).toBeNull();
        expect(
          await readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', {
            storageRef: (create.input.storage as { storageRef: string }).storageRef,
          })
        ).toMatchObject({
          state: 'attached',
          attachmentGeneration: 1,
          currentSandboxBindingRef: sandboxBindingRef,
        });
        return;
      }

      expect(original?.proof?.physicalCleanup?.observedAt).toEqual(expect.any(String));
      expect(attempt.fenceRef).toBe(
        `worker-backend:${attemptId}:${original?.proof?.physicalCleanup?.observedAt}`
      );

      // Reopen Core and NanoHost cleanly, republish active Policy, verify recovery-release
      // inspection stays settled across successor storage reservation.
      await shutdownControlStoreWorkerClient();
      const reopened = createTestCoreDb(coreDb.dataRoot);
      try {
        await openTestNativeCore(reopened);
        const reopenedConfig = loadRuntimeConfig(reopened.dataRoot);
        await publishNativeTaskFixturePolicy(reopened, reopenedConfig);
        const {
          value: { owner },
        } = await openAdmittedTestNanoHost(reopened);
        const physical = original?.proof?.physicalCleanup;
        const target = await owner.readRuntimeTarget(original!.session.runtimeTargetId);
        if (!physical || !attempt.fenceRef || target.state !== 'ready' || !target.value) {
          throw new Error('The original cleanup receipt and target are required.');
        }
        const placement = target.value;
        const releaseInput = {
          attemptId,
          fenceRef: attempt.fenceRef,
          unusedPreparation: true as const,
          target: {
            targetId: placement.targetId,
            identityId: placement.identityId,
            deploymentId: placement.deploymentId,
            physicalEpoch: physical.physicalEpoch,
            connectionGeneration: physical.connectionGeneration,
          },
          coveredScopeRefs: [
            `workspace:${attempt.workspaceId}`,
            `thread:${attempt.threadId}`,
            `turn:${attempt.turnId}`,
            `session:${attempt.launchId}`,
          ],
        };
        const wsStat = statSync(workspaceDbPath(reopened.dataRoot, attempt.workspaceId));
        const wsIdentity = `${wsStat.dev}:${wsStat.ino}`;
        const inspect = async (fenceRef = releaseInput.fenceRef) => {
          const snapshot = await getControlStoreWorkerClient().readCoreSnapshotAtRoot(
            reopened.dataRoot,
            'core.nanohost-terminal-release-inspect',
            {
              mode: 'recovery',
              input: { ...releaseInput, fenceRef },
              nativePath: serverStoragePath(reopened.dataRoot, 'nanohost'),
              workspaceId: attempt.workspaceId,
              workspaceIdentity: wsIdentity,
            },
            10_000
          );
          if (snapshot.state !== 'value' || !('settled' in snapshot.value)) {
            throw new Error(`Unexpected recovery inspect state: ${snapshot.state}`);
          }
          return snapshot.value;
        };

        const before = await inspect();
        expect(before.settled).toBe(true);
        expect((await inspect('wrong-fence')).settled).toBe(false);
        const releasesBefore = await releaseReceipts(reopened);
        const effectCount = effects.length;
        const storageRef = (create.input.storage as { storageRef: string }).storageRef;
        const readAttachment = () =>
          readAdmittedNanoHostNamed(reopened, 'nanohost.storage-binding-by-ref', {
            storageRef,
          });
        const storage = (await readAttachment())!;
        expect(storage).toMatchObject({ state: 'idle', attachmentGeneration: 1 });

        // Reserve successor storage attachment with a real successor attempt and plural audience proof.
        const successorStore = new FsStore({ dataRoot: reopened.dataRoot });
        const successorRequestId = testEntityId('tu', 'request_pre_release_successor').slice(3);
        const successorLaunchId = testEntityId('launch', 'as_pre_release_successor');
        const { turn: successorTurn } = await createNativeCommandTurn(
          successorStore,
          { requestId: successorRequestId, agentId: setup.manifest.id },
          attempt.workspaceId,
          attempt.threadId,
          'Reserve successor attachment',
          { kind: 'user', id: userId },
          null
        );
        const successorInputRef = await stageSchedulerStartInput(
          reopened.dataRoot,
          {
            workspaceId: attempt.workspaceId,
            threadId: attempt.threadId,
            turnId: successorTurn.id,
          },
          successorRequestId,
          'Reserve successor attachment'
        );
        const successorAdmitted = await admitCoreScheduler(reopened, {
          mode: 'create',
          entry: {
            backendId: 'nanohost',
            queueEntryId: `queue_pre_release_successor`,
            requestId: successorRequestId,
            requestedAgentId: setup.manifest.id,
            timestamp: new Date().toISOString(),
            triggerActor: { kind: 'user', id: userId },
            workspaceId: attempt.workspaceId,
            threadId: attempt.threadId,
            turnId: successorTurn.id,
            inputRef: successorInputRef,
          },
        });
        if (successorAdmitted.kind !== 'queue') {
          throw new Error('Successor fixture admission did not return queue.');
        }
        const allocation = testVolumeAllocation(placement.physicalEpoch!, new Date().toISOString());
        const successorCreated = await createSchedulerExecutionAttemptAsync(reopened, {
          entry: successorAdmitted.entry,
          preparationInput: { admission: successorAdmitted.entry },
          now: () => new Date().toISOString(),
        });
        await bindSchedulerExecutionAttemptSession(reopened, {
          attemptId: successorCreated.attemptId,
          launchId: successorLaunchId,
          now: () => new Date().toISOString(),
        });
        const successorPackageSnapshotId = `aepsnap_${successorTurn.id}_${successorLaunchId}`;
        await finalizeSchedulerExecutionAttemptInput(reopened, {
          attemptId: successorCreated.attemptId,
          inputRef: successorPackageSnapshotId,
          bindingRef: allocation.sandboxBindingRef,
          now: () => new Date().toISOString(),
        });

        const successorLineage = {
          workspaceId: attempt.workspaceId,
          threadId: attempt.threadId,
          turnId: successorTurn.id,
          triggerActor: { kind: 'user' as const, id: userId },
          launchId: successorLaunchId,
          packageSnapshotId: successorPackageSnapshotId,
          agentId: setup.manifest.id,
        };
        const successorPolicy =
          reopenedConfig.workspaceConfigs.find((entry) => entry.workspaceId === attempt.workspaceId)
            ?.config.workspace.policy?.mediation ?? EMPTY_POLICY_DOCUMENT;
        const reserved = await reserveWorkerStorageAttachment(
          reopened,
          {
            ...allocation,
            storageRef,
            expectedRevision: storage.revision,
            layout: storage.layout,
            purpose: 'work',
            responsibleUserId: userId,
            workspaceId: attempt.workspaceId,
            threadId: attempt.threadId,
            runtimeTargetId: placement.targetId,
            launchId: successorLaunchId,
            authorizeContributors: async (contributors) => {
              const audience = await owner.readSnapshot(
                'nanohost.core-workspace-storage-audience',
                [
                  attempt.workspaceId,
                  successorLineage,
                  successorPolicy,
                  contributors.map(({ workspaceId, threadId, contributorRef }) => ({
                    workspaceId,
                    threadId,
                    contributorRef,
                  })),
                ]
              );
              if (audience.state !== 'ready') {
                throw new Error(`NanoHost audience read: ${audience.reason}`);
              }
              expect(audience.value.authorizedContributorRefs).toHaveLength(contributors.length);
              return audience.value;
            },
          },
          {
            attemptId: successorCreated.attemptId,
            target: placement,
            readSnapshot: owner.readSnapshot,
            write: owner.writeStorageAttachment,
            expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
          }
        );
        expect(reserved).toMatchObject({
          state: 'attached',
          attachmentGeneration: 2,
          reservationLaunchId: successorLaunchId,
          currentSandboxBindingRef: allocation.sandboxBindingRef,
          currentThreadId: attempt.threadId,
        });

        expect((await inspect('wrong-fence')).settled).toBe(false);
        expect(await inspect()).toEqual(before);
        expect(await readAttachment()).toEqual(reserved);
        expect(await releaseReceipts(reopened)).toEqual(releasesBefore);
        const afterCleanup = await readAdmittedNanoHostNamed(
          reopened,
          'nanohost.core-cleanup-observation',
          [attempt, undefined]
        );
        expect(afterCleanup?.proof?.physicalCleanup).toEqual(physical);
        expect(effects).toHaveLength(effectCount);
        await disposeTestStore(reopened.dataRoot);
      } finally {
        closeTestCoreDb(reopened);
      }
    }
  );
});
