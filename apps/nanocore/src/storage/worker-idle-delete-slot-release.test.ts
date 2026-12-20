import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { HostObjectStatus } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  type WorkerLineage,
} from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp, createDefaultWorkerControlGateway } from '../app.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import {
  createExecutionStepJournalReader,
  retirementInspectionRef,
} from '../runtime/execution-journal.js';
import { readConsumedIdleDelete } from '../runtime/execution-reconciler.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import { runSchedulerDispatchLoop } from '../runtime/scheduler-dispatch-loop.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { readNanoHostCreatorForSession } from '../runtime/worker-backend-session-records.js';
import type { WorkerGovernanceBackendSessionIdentity } from '../runtime/worker-governance-backend.js';
import type { WorkerGovernanceTurnExecutor } from '../runtime/worker-governance-turn-executor.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
} from '../runtime/worker-storage-binding-records.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readTestEvidence,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  connectTestNanoHost,
  enrollTestNanoHost,
  serveTestNanoHostTransport,
  type TestHarnessBindings,
  type TestHarnessCommand,
  testNanoHostConfig,
} from '../test-support/nanohost-peer.js';
import {
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
} from '../test-support/native-factory-admission.js';
import { testImageInspected } from '../test-support/native-turn.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import {
  nanoHostIncarnationIdFromBackendSessionId,
  nanoHostIncarnationIdFromBackendSessionId as nanoHostSandboxIdFromBackendSessionId,
} from '../test-support/sandbox-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  stockCreateReceipt,
  stockReleasedWriterInspection,
} from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { commandInputHash } from './control-store-input.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openWorkspaceReadDb, serverStoragePath } from './db.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';
import { matchesNanoHostCleanupInspection } from './nanohost-recovery-native.js';

const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('worker idle delete and retained workspace run slot release', () => {
  it('8-05b: one original Delete and every retained Workspace run authorize the exact slot release', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-idle-delete-8-05b-');
    createdRoots.push(coreDb.dataRoot);
    const workspaceId = DEMO_WORKSPACE_ID;
    const userId = ensureLocalUser(coreDb);
    await createDemoStore({ dataRoot: coreDb.dataRoot });
    await shutdownControlStoreWorkerClient();
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    await shutdownControlStoreWorkerClient();
    const store = new FsStore({ dataRoot: coreDb.dataRoot });

    const nanohostConfig = testNanoHostConfig(coreDb.dataRoot);
    const serverConfigRoot = join(coreDb.dataRoot, 'config');
    mkdirSync(serverConfigRoot, { recursive: true });
    writeFileSync(
      join(serverConfigRoot, 'server.jsonc'),
      JSON.stringify({ schemaVersion: 1, mode: 'local', nanohost: nanohostConfig }, null, 2)
    );

    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const storage = await openAdmittedTestNanoHost(coreDb);
    const fileAdmission = new FileStorageAdmission(coreDb.dataRoot, () => 0n);
    const configManager = createRuntimeConfigManager({
      dataRoot: coreDb.dataRoot,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        dataRoot: coreDb.dataRoot,
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: '8-05b retained cleanup',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      }),
    });
    await configManager.bindNativePolicyPublication(coreDb);

    const sessionAuthority = createNanoHostTransportSessionAuthority();
    const nanoHostSessionDispatch = createNanoHostSessionDispatch({
      coreDb,
      nativeStorage: storage,
      sessionAuthority,
      fileAdmission,
    });
    const gateway = createDefaultWorkerControlGateway(coreDb, undefined, storage);
    const runtime = createConfiguredWorkerLifecycleRuntime({
      nanoHostRecovery: testNanoHostRecoveryJoins(storage),
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      fileAdmission,
      coreDb,
      store,
      readRuntimeConfig: () => configManager.current(),
      env: {},
      workerControlGateway: gateway,
      nanoHostSessionDispatch,
    });
    const app = createApp({
      coreDb,
      dataRoot: coreDb.dataRoot,
      store,
      mode: 'local',
      nanoHostStorage: storage,
      nanohostTransportSessionAuthority: sessionAuthority,
      nanoHostSessionDispatch,
      workerLifecycleRuntime: runtime,
      workerControlGateway: gateway,
      fileAdmission,
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      runtimeConfigManager: configManager,
    });
    runtime.executionReconciler.stop();
    const transport = await serveTestNanoHostTransport(app);
    const secret = await enrollTestNanoHost(storage.value, nanohostConfig, userId);
    const host = await connectTestNanoHost({ transport, secret });
    await host.open();

    const imageDigest = `sha256:${'a'.repeat(64)}`;
    const nativeHandleDigest = 'b'.repeat(64);
    const answered = new Set<string>();
    const createFacts = new Map<string, Record<string, unknown>>();
    let bindings: TestHarnessBindings | undefined;
    let sandboxAbsent = false;
    let aep: AgentEnvironmentPackage | undefined;
    let exportEventsJsonl = '';
    let stopped = false;
    let pauseHostLoop = false;
    const pollBody = { schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY };
    const report = (status: HostObjectStatus) => host.exchange([status]);

    const answerObject = async (object: (typeof host.desired)[number]) => {
      if (object.kind === 'image' && object.want === 'run') {
        await report(
          object.spec.operation === 'acquire'
            ? {
                id: object.id,
                kind: 'image',
                phase: 'succeeded',
                attempt: 1,
                result: { digest: imageDigest },
              }
            : testImageInspected(object.id, { digest: imageDigest })
        );
      } else if (
        object.kind === 'sandbox' &&
        object.want === 'run' &&
        !createFacts.has(object.id)
      ) {
        const spec = object.spec;
        const epoch = host.host.physicalEpoch;
        const facts: Record<string, unknown> = {
          requestId: spec.createRequestId,
          ...stockCreateReceipt(
            { ...(spec.createInput ?? {}), sandboxId: spec.sandboxId, storage: spec.storage },
            epoch
          ).live,
        };
        createFacts.set(object.id, facts);
        await report({
          id: object.id,
          kind: 'sandbox',
          phase: 'attempting',
          attempt: 1,
          step: 'bridge.open',
          startedAtMs: 0,
          deadlineMs: 0,
          facts,
        });
      } else if (object.kind === 'sandbox' && object.want === 'run') {
        await report({
          id: object.id,
          kind: 'sandbox',
          phase: 'running',
          attempt: 1,
          facts: { ...createFacts.get(object.id), bridgeOpen: true },
        });
        bindings = {
          integrationBindingRef: object.spec.sandboxIntegrationBindingRef,
          sandboxBindingRef: object.spec.sandboxBindingRef,
        };
      } else if (object.kind === 'transfer' && object.want === 'run') {
        const spec = object.spec;
        let result: Record<string, unknown>;
        if (spec.operation === 'import') {
          const source = await host.importSource(object.id);
          if (source.status !== 200)
            throw new Error(`Import ${spec.relativePath} refused ${source.status}.`);
          if (spec.slot === 'package-config') aep = JSON.parse(source.bytes.toString('utf8'));
          result = {
            requestId: object.id,
            byteLength: source.bytes.byteLength,
            reference: `sandbox://${spec.sandboxId}/${spec.slot}/${spec.relativePath}`,
          };
        } else if (spec.operation === 'collect') {
          result =
            spec.mode === 'baseline'
              ? {
                  requestId: object.id,
                  outcome: 'baseline',
                  head: {
                    tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                    manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
                  },
                }
              : { requestId: object.id, outcome: 'no_new_head', unstable: false };
        } else {
          const bytes = spec.relativePath.endsWith('events.jsonl')
            ? Buffer.from(exportEventsJsonl, 'utf8')
            : spec.relativePath.endsWith('items.jsonl') || spec.presence === 'required'
              ? Buffer.alloc(0)
              : null;
          if (bytes === null) {
            result = { requestId: object.id, state: 'absent' };
          } else {
            const upload = await host.exportUpload({
              objectId: object.id,
              slot: spec.slot,
              relativePath: spec.relativePath,
              bytes,
            });
            if (upload.status !== 204)
              throw new Error(`Export ${spec.relativePath} refused ${upload.status}.`);
            result = {
              requestId: object.id,
              byteLength: bytes.byteLength,
              sha256: upload.sha256,
              state: 'exported',
            };
          }
        }
        await report({ id: object.id, kind: 'transfer', phase: 'succeeded', attempt: 1, result });
      }
    };

    const loop = (async () => {
      try {
        while (!stopped) {
          if (pauseHostLoop) {
            await delay(10);
            continue;
          }
          await host.exchange();
          for (const object of host.desired) {
            if (object.kind === 'sandbox' && object.want === 'absent') continue;
            if (object.kind === 'storage') continue;
            const key = `${object.id}\u0000${object.want}\u0000${createFacts.has(object.id)}`;
            if (answered.has(key)) continue;
            answered.add(key);
            await answerObject(object);
          }
          if (bindings && !sandboxAbsent) {
            const reply = await host.harnessPoll(bindings, pollBody);
            if (reply.status === 200) {
              const command = JSON.parse(reply.body) as TestHarnessCommand;
              if (command.operation === 'session.open') {
                await host.settleHarness(bindings, command, {
                  maxActiveTurns: command.body.maxActiveTurns,
                  nativeHandleDigest,
                  nativeHandleState: 'ready',
                  state: 'open',
                });
              } else if (command.operation === 'turn.start') {
                if (!aep) throw new Error('turn.start arrived before package import.');
                const token = String(command.body.workerControlToken);
                const lineage: WorkerLineage = {
                  launchId: aep.scope.launchId,
                  packageSnapshotId: aep.snapshotId,
                  requestId: aep.scope.requestId,
                  threadId: aep.scope.threadId,
                  turnId: aep.scope.turnId,
                  workspaceId: aep.scope.workspaceId,
                };
                await host.settleHarness(bindings, command, {
                  nativeHandleDigest,
                  nativeHandleState: 'ready',
                  state: 'started',
                });
                exportEventsJsonl = `${JSON.stringify(
                  buildWorkerCanonicalTerminalEventRecord({
                    lineage,
                    sequence: 1,
                    data: { status: 'completed', stopReason: 'completed' },
                  })
                )}\n`;
                await gateway.recordFinalStatus({
                  authorization: `Bearer ${token}`,
                  lineage,
                  sequence: 1,
                  status: 'completed',
                  stopReason: 'completed',
                });
              } else if (command.operation === 'session.inspect') {
                await host.settleHarness(bindings, command, {
                  childState: 'absent',
                  cleanupState: 'clean',
                  nativeHandleDigest,
                  nativeHandleState: 'ready',
                  state: 'open',
                });
              } else if (command.operation === 'session.close') {
                await host.settleHarness(bindings, command, {
                  childState: 'absent',
                  privateState: 'absent',
                  state: 'closed',
                });
              }
            } else if (reply.status !== 204 && !sandboxAbsent && !stopped) {
              throw new Error(`Harness poll refused ${reply.status}: ${reply.body}`);
            }
          }
          await delay(5);
        }
      } catch (error) {
        if (!stopped) throw error;
      }
    })();
    void loop.catch(() => undefined);

    try {
      const run = async (label: string) => {
        const attemptId = testEntityId('attempt', `held-release-${label}`);
        const turnId = testEntityId('tu', `held-release-${label}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:held-release-${label}`,
          requestId: testEntityId('tu', `held-release-request-${label}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId: DEMO_THREAD_ID,
          turnId,
          text: `Original held run ${label}`,
          triggerActor: { kind: 'user', id: userId },
        });
        await publishFactoryAdmission(store, entry);
        const result = await runSchedulerDispatchLoop({
          coreDb,
          store,
          turnExecutor: runtime.turnExecutor,
          executionBackend: (runtime.turnExecutor as WorkerGovernanceTurnExecutor)
            .executionBackend!,
          ...configManager.current(),
          maxDispatches: 1,
          createAttemptId: () => attemptId,
          createLaunchId: () => testEntityId('launch', `held-release-fresh-${label}`),
        });
        expect(result.startedTurns).toHaveLength(1);
        await vi.waitFor(
          () => {
            expect(runtime.turnExecutor.isTurnExecutionActive(turnId)).toBe(false);
            expect(store.getTurnById(turnId).status).toBe('completed');
            expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase).toBe(
              'closed'
            );
          },
          { timeout: 20_000 }
        );
        await delay(50);
        return (await readAdmittedBackendSession(coreDb, attemptId))!;
      };

      const creatorRun = await run('first');
      const laterRun = await run('last');
      pauseHostLoop = true;
      await delay(30);

      const sandboxBindingRef = creatorRun.sandboxBindingRef;
      expect(laterRun.sandboxBindingRef).toBe(sandboxBindingRef);
      const creator = readTestEvidence(coreDb, (sqlite) =>
        readNanoHostCreatorForSession({ sqlite }, creatorRun)
      )!;
      const incarnationId = nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId);
      const census = async () => {
        const durable = await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
          creatorRun.packageSnapshotId,
          incarnationId,
        ]);
        const active = await readAdmittedNanoHostNamed(coreDb, 'nanohost.prebind-census', [
          { sandboxBindingRef },
        ]);
        const evidence = readTestEvidence(coreDb, (sqlite) => ({
          members: sqlite
            .prepare(
              'SELECT participant_id AS member, state FROM participant_launches WHERE sandbox_incarnation=? ORDER BY participant_id'
            )
            .all(incarnationId) as { member: string; state: string }[],
          runs: sqlite
            .prepare('SELECT attempt_id FROM worker_backend_sessions WHERE sandbox_binding_ref=?')
            .pluck()
            .all(sandboxBindingRef)
            .sort(),
        }));
        return {
          sandbox: { state: durable?.durableSandbox?.lifecycleState },
          members: active
            ? active.rows.map((row) => ({ member: row.participantId, state: row.participantState }))
            : evidence.members,
          runs: evidence.runs,
        };
      };

      const before = await census();
      expect(before.sandbox).toEqual({ state: 'open' });
      expect(before.members).toEqual([
        expect.objectContaining({ member: expect.any(String), state: 'claimed' }),
      ]);
      expect(before.runs).toEqual([creatorRun.attemptId, laterRun.attemptId].sort());

      const workspace = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
      const workspaceCleanupReceipts = (() => {
        try {
          return [creatorRun, laterRun].map((original) => {
            const rows = workspace.sqlite
              .prepare(`SELECT execution_id AS executionId, step_id AS stepId,
            json_extract(control_json, '$.invocationId') AS invocationId FROM control_execution_steps
            WHERE state='completed' AND json_extract(control_json, '$.attemptId')=?
            AND json_extract(control_json, '$.kind')='inspect-cleanup'`)
              .all(original.attemptId) as {
              executionId: string;
              stepId: string;
              invocationId: string;
            }[];
            const matches = rows
              .map(({ executionId, stepId, invocationId }) => ({
                kind: 'workspace-cleaned' as const,
                step: {
                  execution: { owner: { kind: 'workspace' as const, workspaceId }, executionId },
                  stepId,
                },
                invocationId,
              }))
              .filter((receipt) =>
                matchesNanoHostCleanupInspection(workspace, receipt, original, 'completed')
              );
            expect(matches).toHaveLength(1);
            return { attemptId: original.attemptId, receipt: matches[0]! };
          });
        } finally {
          workspace.sqlite.close();
        }
      })();

      const originalVolume = readTestEvidence(coreDb, (sqlite) =>
        getWorkerStorageBindingForSandbox({ sqlite }, creatorRun)
      );
      expect(originalVolume).toMatchObject({ state: 'attached' });
      const volume = originalVolume!;

      const backend = (runtime.turnExecutor as WorkerGovernanceTurnExecutor)
        .executionBackend as unknown as {
        durableBackendSessionIdentity(
          row: typeof creatorRun
        ): WorkerGovernanceBackendSessionIdentity;
        effect(
          identity: WorkerGovernanceBackendSessionIdentity,
          attemptId: string,
          kind: 'sandbox.delete',
          input: Record<string, unknown>,
          epoch: string
        ): Promise<unknown>;
      };
      const identity = backend.durableBackendSessionIdentity(creatorRun);
      const subject = {
        attemptId: creatorRun.attemptId,
        sandboxId: nanoHostSandboxIdFromBackendSessionId(creator.backendSessionId),
      };
      const originalDelete = createNanoHostEffectRequest(
        creator,
        creatorRun.attemptId,
        'sandbox.delete',
        subject
      );
      const owner = storage.value.owner;
      await owner.harnessLifecycle({
        kind: 'sandbox.fence',
        sandboxBindingRef,
        timestamp: new Date().toISOString(),
      });
      const target = (await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
        targetId: creatorRun.runtimeTargetId,
      }))!;
      expect(target.physicalEpoch).toBe(creatorRun.originPhysicalEpoch);

      // Execute idle Delete through the backend's actual desired-object exchange on the same connected Host.
      let deleteError: unknown;
      const deleting = backend
        .effect(
          identity,
          creatorRun.attemptId,
          'sandbox.delete',
          subject,
          creatorRun.originPhysicalEpoch
        )
        .catch((error: unknown) => {
          deleteError = error;
        });
      await vi.waitFor(async () => {
        if (deleteError) throw deleteError;
        await host.exchange();
        expect(
          host.desired.find(
            (entry) =>
              entry.id === incarnationId &&
              entry.kind === 'sandbox' &&
              entry.want === 'absent' &&
              entry.spec.deleteRequestId === originalDelete.requestId
          )
        ).toBeDefined();
      });
      await host.exchange([
        {
          id: incarnationId,
          kind: 'sandbox',
          phase: 'absent',
          proof: {
            kind: 'exact_stop',
            sandboxId: incarnationId,
            incarnationId,
            originPhysicalEpoch: creatorRun.originPhysicalEpoch,
            observingPhysicalEpoch: creatorRun.originPhysicalEpoch,
            writerObservation: {
              state: 'detached',
              storageRef: volume.storageRef,
              scopeDigest: volume.scopeDigest,
              attachmentGeneration: volume.attachmentGeneration,
            },
          },
        },
      ]);
      sandboxAbsent = true;
      await deleting;
      if (deleteError) throw deleteError;

      // Under W1-U3 / RB19, Core retains the pending exact-stop handoff and does not consume
      // the idle-delete occurrence until Native verifies and commits the slot release.
      expect(readConsumedIdleDelete(coreDb, creatorRun, creator)).toBeNull();
      const idleCandidates = await readAdmittedNanoHostNamed(
        coreDb,
        'nanohost.core-idle-candidates',
        [null]
      );
      const idleCandidate = idleCandidates.candidates.find(
        (entry) => entry.ref.execution.executionId === `idle-cleanup:${originalDelete.requestId}`
      );
      expect(idleCandidate).toBeDefined();
      const idleOwner = await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-idle-owner', [
        creatorRun.packageSnapshotId,
        idleCandidate!,
      ]);
      expect(idleOwner.release).toMatchObject({
        pending: true,
        stopped: false,
        observer: {
          identityId: target.identityId,
          connectionGeneration: target.connectionGeneration,
          physicalEpoch: creatorRun.originPhysicalEpoch,
        },
        result: {
          requestId: originalDelete.requestId,
          state: 'deleted',
          incarnationId,
          originPhysicalEpoch: creatorRun.originPhysicalEpoch,
          observingPhysicalEpoch: creatorRun.originPhysicalEpoch,
        },
      });
      const deleteReadback = idleOwner.release!;

      // V2 needs the independently retained readback of this original detached writer on the same Host.
      const inspection = await owner.admitRetirementInspection({
        workspaceId,
        incarnationId,
        targetId: creatorRun.runtimeTargetId,
        originPhysicalEpoch: creatorRun.originPhysicalEpoch,
        timestamp: new Date().toISOString(),
      });
      if (!inspection) throw new Error('The original detached writer did not admit inspection.');
      const nativeRead = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
        readonly: true,
        fileMustExist: true,
      });
      const request = {
        kind: 'storage.inspect' as const,
        requestId: inspection.requestId,
        input: {
          storageRef: volume.storageRef,
          attachmentGeneration: volume.attachmentGeneration,
        },
      };
      const controller = new AbortController();
      try {
        let inspectError: unknown;
        const inspected = nanoHostSessionDispatch.objectExchange.runStorageObject({
          operation: 'storage.inspect',
          objectId: inspection.requestId,
          spec: {
            operation: 'inspect',
            storageRef: volume.storageRef,
            attachmentGeneration: volume.attachmentGeneration,
          },
          retirementInspection: inspection,
          beforeDelivery: () => () => {
            expect(getWorkerStorageBinding({ sqlite: nativeRead }, volume)).toMatchObject({
              state: 'attached',
              revision: inspection.revision,
              attachmentGeneration: inspection.attachmentGeneration,
              currentSandboxBindingRef: sandboxBindingRef,
            });
            expect(
              getNanoHostRuntimeTarget({ sqlite: nativeRead }, creatorRun.runtimeTargetId)
            ).toMatchObject(inspection.target);
          },
          signal: controller.signal,
        });
        void inspected.catch((error: unknown) => {
          inspectError = error;
        });
        await vi.waitFor(async () => {
          if (inspectError) throw inspectError;
          await host.exchange();
          expect(
            host.desired.find(
              (entry) => entry.id === inspection.requestId && entry.kind === 'storage'
            )
          ).toMatchObject({
            id: inspection.requestId,
            kind: 'storage',
            want: 'run',
            spec: {
              operation: 'inspect',
              storageRef: volume.storageRef,
              attachmentGeneration: volume.attachmentGeneration,
            },
          });
        });
        await host.exchange([
          {
            id: inspection.requestId,
            kind: 'storage',
            phase: 'succeeded',
            attempt: 1,
            result: stockReleasedWriterInspection(request, volume),
          },
        ]);
        await inspected;
      } finally {
        controller.abort();
        nativeRead.close();
      }

      const storageInspectionRequestId = inspection.requestId;
      const inspectRef = retirementInspectionRef(storageInspectionRequestId);
      expect(
        await createExecutionStepJournalReader(coreDb, inspectRef.execution.owner).readInvocation(
          inspectRef
        )
      ).toMatchObject({
        state: 'completed',
        carriage: { operation: 'storage.inspect', requestId: storageInspectionRequestId },
      });
      const held = await census();
      expect(held.sandbox).toMatchObject({ state: expect.stringMatching(/^(open|closing)$/) });
      const command = {
        kind: 'sandbox.remove-by-binding' as const,
        sandboxBindingRef,
        proof: {
          hostDeleteReceipt: deleteReadback.result,
          workspaceCleanupReceipts,
          storageInspectionRequestId,
        },
      };
      const wrongObserver = {
        ...command,
        proof: {
          ...command.proof,
          hostDeleteReceipt: {
            ...deleteReadback.result,
            observingPhysicalEpoch: testEntityId('hepoch', 'not-the-delete-observer'),
          },
        },
      };
      await expect(owner.harnessLifecycle(wrongObserver)).resolves.toBe('incomplete');
      expect(await census()).toEqual(held);
      const lastRunOnly = {
        ...command,
        proof: { ...command.proof, workspaceCleanupReceipts: [workspaceCleanupReceipts[1]!] },
      };
      await expect(owner.harnessLifecycle(lastRunOnly)).resolves.toBe('incomplete');
      expect(await census()).toEqual(held);
      await expect(owner.harnessLifecycle(command)).resolves.toBe('released');
      // Once Native has committed the exact slot release, the Host exchange pumps the pending
      // sandbox-runtime outbox handoff and Core consumes the idle-delete occurrence.
      await host.exchange();
      const consumedDelete = readConsumedIdleDelete(coreDb, creatorRun, creator);
      expect(
        consumedDelete,
        'The Native sandbox-runtime handoff did not consume the exact idle Delete receipt.'
      ).toMatchObject({
        requestId: originalDelete.requestId,
        observer: {
          identityId: target.identityId,
          connectionGeneration: target.connectionGeneration,
          physicalEpoch: creatorRun.originPhysicalEpoch,
        },
        result: {
          state: 'deleted',
          incarnationId,
          originPhysicalEpoch: creatorRun.originPhysicalEpoch,
          observingPhysicalEpoch: creatorRun.originPhysicalEpoch,
        },
      });
      const { requestId, ...normalizedDelete } = deleteReadback.result;
      expect(
        readTestEvidence(coreDb, (sqlite) =>
          readDurableOriginalCommitByKey(sqlite, `stop-complete:${requestId}`)
        )
      ).toMatchObject({
        edgeId: 'S12',
        requestId,
        receiptDigest: commandInputHash(normalizedDelete),
      });
    } finally {
      stopped = true;
      await loop.catch(() => undefined);
      await host.disconnect().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
    }
  }, 120_000);
});
