import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker as NativeWorker } from 'node:worker_threads';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { HostObjectStatus } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  type WorkerLineage,
} from '@openkit/worker-protocol';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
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
import * as harnessOwner from '../runtime/nanohost-harness.js';
import type * as harnessRecords from '../runtime/nanohost-harness-records.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import * as productOwners from '../runtime/product-turn-start.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import {
  openAdmittedTestNanoHost,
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
import { createNativeFactoryCoreDb } from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { testImageInspected } from '../test-support/native-turn.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { stockCreateReceipt } from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { commandRequestExpiresAt, commandRequestKey } from './command-request-records.js';
import { commandInputHash } from './control-store-input.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openWorkspaceReadDb } from './db.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from './lifecycle-commit-p03.js';
import { retainedTurnAgent } from './workspace-agent-native.js';

const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('worker T1/L0 RC2 JOIN and first Host carriage', () => {
  it.each(['ordered', 'lost T1 ACK'] as const)(
    'T1/L0: a fresh RC2 JOIN and first Host carriage (%s)',
    async (scenario) => {
      const coreDb = await createNativeFactoryCoreDb(
        `openkit-t1-join-${scenario.replace(/\s+/g, '-')}-`
      );
      createdRoots.push(coreDb.dataRoot);
      const userId = ensureLocalUser(coreDb);
      const workspaceId = DEMO_WORKSPACE_ID;
      const threadId = DEMO_THREAD_ID;
      const scope = { workspaceId, threadId, actorId: userId };
      await createDemoStore({ dataRoot: coreDb.dataRoot });
      await shutdownControlStoreWorkerClient();
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
      await shutdownControlStoreWorkerClient();
      const store = new FsStore({ dataRoot: coreDb.dataRoot });

      const manifest = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }).manifest;
      const turnId = testEntityId('tu', `original-t1-placement-${scenario}`);
      const requestId = testEntityId('tu', `original-t1-command-${scenario}`).slice(3);
      const text = 'Only the original reserved run may reach this Harness.';
      const createdAt = new Date().toISOString();

      const cut = () => {
        const db = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
        try {
          const turn = db.sqlite
            .prepare('SELECT status, revision, record_json FROM control_turns WHERE id=?')
            .get(turnId) as { status: string; revision: number; record_json: string };
          const thread = db.sqlite
            .prepare(
              `SELECT json_extract(record_json, '$.threadBinding.currentRun') FROM control_threads WHERE id=?`
            )
            .pluck()
            .get(threadId);
          return {
            turn,
            thread,
            agent: retainedTurnAgent(db.sqlite, JSON.parse(turn.record_json))?.fact,
            t1: readDurableOriginalCommitByRequestId(db.sqlite, turnId),
          };
        } finally {
          db.sqlite.close();
        }
      };
      const readOriginal = (key: string) => {
        const reader = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
        try {
          return readDurableOriginalCommitByKey(reader.sqlite, key);
        } finally {
          reader.sqlite.close();
        }
      };

      if (scenario === 'lost T1 ACK') {
        const snapshot = createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(coreDb.dataRoot),
          dataRoot: coreDb.dataRoot,
          agentManifests: [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'T1 admission',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
        const native = await createNativeTaskAdmissionFixture(coreDb, store, {
          shareDesiredLifecycle: true,
          readRuntimeConfig: () => snapshot,
        });
        onTestFinished(async () => {
          await native.restore();
          await shutdownControlStoreWorkerClient();
          closeTestCoreDb(coreDb);
        });
        let published = false;
        const requests = new WeakMap<NativeWorker, number>();
        const lost = Promise.withResolvers<NonNullable<ReturnType<typeof cut>['t1']>>();
        let dropped = false;
        const post = NativeWorker.prototype.postMessage;
        const emit = NativeWorker.prototype.emit;
        const posts = vi.spyOn(NativeWorker.prototype, 'postMessage').mockImplementation(function (
          this: NativeWorker,
          ...args: Parameters<NativeWorker['postMessage']>
        ) {
          const frame = args[0]?.command;
          const tuple = frame?.transition ?? frame?.input;
          if (
            frame?.database?.startsWith('workspace:') &&
            ((frame.operation === 'journal' &&
              tuple?.kind === 'admit-sandbox-turn' &&
              tuple.reservation?.turnId === turnId) ||
              tuple?.products?.some(
                (item: { requestedTurnState?: string; record?: { id?: string } }) =>
                  item.requestedTurnState === 'Running' && item.record?.id === turnId
              ))
          )
            requests.set(this, args[0].id);
          return Reflect.apply(post, this, args);
        });
        const replies = vi.spyOn(NativeWorker.prototype, 'emit').mockImplementation(function (
          this: NativeWorker,
          event,
          ...args
        ) {
          const envelope = args[0];
          const reply = envelope?.reply;
          if (
            event === 'message' &&
            envelope?.kind === 'core-write-reply' &&
            envelope.ack.decisionState === 'COMMITTED' &&
            reply?.status === 'ok' &&
            typeof reply.id === 'number' &&
            requests.get(this) === reply.id &&
            !dropped
          ) {
            const committed = cut().t1;
            if (committed?.edgeId === 'T1') {
              dropped = true;
              lost.resolve(committed);
              return emit.call(this, event, {
                ...envelope,
                outcome: undefined,
                ack: {
                  ...envelope.ack,
                  decisionState: 'UNKNOWN',
                  productWritten: 'unknown',
                  auditWritten: 'unknown',
                  stages: [],
                },
                reply: {
                  version: reply.version,
                  id: reply.id,
                  status: 'error',
                  code: 'unavailable',
                  commit: 'unknown',
                },
              });
            }
          }
          return emit.call(this, event, ...args);
        });
        const pending = productOwners.startProductTurn({
          coreDb,
          store,
          snapshot,
          turnExecutor: native.executor,
          workerPlacement: 'remote',
          triggerActor: { kind: 'user', id: userId },
          requestActor: { kind: 'local', userId },
          providerCredentialResolver: () => null,
          reservedTurnId: turnId,
          onTurnCreated: () => {
            published = true;
          },
          input: { workspaceId, threadId, requestId, input: text, agentId: manifest.id },
          commandReceipt: {
            command: 'task.start',
            requestId,
            scope,
            key: commandRequestKey('task.start', requestId, scope),
            responseKind: 'turn',
            inputHash: commandInputHash({ input: text }),
            createdAt,
            expiresAt: commandRequestExpiresAt(createdAt),
          },
        });
        void pending.catch(() => undefined);
        try {
          await vi.waitFor(
            () => expect(dropped, 'Expected a real Workspace T1 COMMIT reply.').toBe(true),
            { timeout: 15_000 }
          );
          const committed = await lost.promise;
          await vi.waitFor(
            () =>
              expect(
                native.executor.nativeLineage?.turnId,
                'Original T1 committed but there was no recovered Host launch.'
              ).toBe(turnId),
            { timeout: 15_000 }
          );
          await native.executionFor(turnId).launched.promise;
          const selected = readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare('SELECT participant_id FROM sandbox_participants WHERE turn_id=?')
              .all(turnId)
          );
          expect(selected).toHaveLength(1);
          expect(native.executor.launches).toBe(1);
          expect(attempts.listSchedulerExecutionAttemptsByTurnId(coreDb, turnId)).toHaveLength(1);
          native.executionFor(turnId).completion.resolve();
          expect((await pending).turn.status).toBe('completed');
          const reopened = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
          try {
            expect(readDurableOriginalCommitByKey(reopened.sqlite, committed.originalKey)).toEqual(
              committed
            );
            expect(
              reopened.sqlite
                .prepare(`SELECT COUNT(*) AS count FROM lifecycle_original_commits
            WHERE edge_id='T1' AND request_id=?`)
                .get(turnId)
            ).toEqual({ count: 1 });
          } finally {
            reopened.sqlite.close();
          }
        } finally {
          if (published) native.executionFor(turnId).completion.resolve();
          if (native.executor.launches > 0) await pending.catch(() => undefined);
          replies.mockRestore();
          posts.mockRestore();
        }
        return;
      }

      // Ordered scenario: ONE connected NanoHost peer tenure for JOIN, pre-T1 poll check, and first carriage.
      const nanohostConfig = testNanoHostConfig(coreDb.dataRoot);
      const serverConfigRoot = join(coreDb.dataRoot, 'config');
      mkdirSync(serverConfigRoot, { recursive: true });
      writeFileSync(
        join(serverConfigRoot, 'server.jsonc'),
        JSON.stringify({ schemaVersion: 1, mode: 'local', nanohost: nanohostConfig }, null, 2)
      );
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
              displayName: 'T1 admission',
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

      const joined = Promise.withResolvers<harnessRecords.NanoHostHarnessCommand>();
      const releaseJoin = Promise.withResolvers<void>();
      const launched = Promise.withResolvers<{
        readonly lineage: WorkerLineage;
        readonly token: string;
      }>();
      const allowCompletion = Promise.withResolvers<void>();
      const queueOrig = harnessOwner.queueNanoHostHarnessOperation;
      const queueSpy = vi
        .spyOn(harnessOwner, 'queueNanoHostHarnessOperation')
        .mockImplementation(async (...args) => {
          const sequence = await queueOrig(...args);
          if (args[0] === coreDb && args[1].operation === 'session.open') {
            joined.resolve(args[1].prepared.command);
            await releaseJoin.promise;
          }
          return sequence;
        });

      const imageDigest = `sha256:${'a'.repeat(64)}`;
      const answered = new Set<string>();
      const createFacts = new Map<string, Record<string, unknown>>();
      const createStorage = new Map<
        string,
        { storageRef: string; scopeDigest: string; attachmentGeneration: number }
      >();
      let bindings: TestHarnessBindings | undefined;
      let sandboxAbsent = false;
      let aep: AgentEnvironmentPackage | undefined;
      let exportEventsJsonl = '';
      let allowHarnessPoll = false;
      let stopped = false;

      const report = (status: HostObjectStatus) => host.exchange([status]);
      const pollBody = { schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY };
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
          if (spec.storage) {
            createStorage.set(object.id, {
              storageRef: spec.storage.storageRef,
              scopeDigest: spec.storage.scopeDigest,
              attachmentGeneration: spec.storage.attachmentGeneration,
            });
          }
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
        } else if (object.kind === 'sandbox' && object.want === 'absent') {
          await report({
            id: object.id,
            kind: 'sandbox',
            phase: 'releasing',
            attempt: 1,
            step: 'bridge.close',
            startedAtMs: 0,
            deadlineMs: 0,
          });
          const epoch = host.host.physicalEpoch;
          const attachedStorage = createStorage.get(object.id);
          await report({
            id: object.id,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: object.spec.incarnationId,
              sandboxId: object.spec.sandboxId,
              originPhysicalEpoch: epoch,
              observingPhysicalEpoch: epoch,
              writerObservation: attachedStorage
                ? {
                    state: 'detached',
                    storageRef: attachedStorage.storageRef,
                    scopeDigest: attachedStorage.scopeDigest,
                    attachmentGeneration: attachedStorage.attachmentGeneration,
                  }
                : {},
            },
          });
          sandboxAbsent = true;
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
            await host.exchange();
            for (const object of host.desired) {
              const key = `${object.id}\u0000${object.want}\u0000${createFacts.has(object.id)}`;
              if (answered.has(key)) continue;
              answered.add(key);
              await answerObject(object);
            }
            if (bindings && allowHarnessPoll && !sandboxAbsent) {
              const reply = await host.harnessPoll(bindings, pollBody);
              if (reply.status === 200) {
                const command = JSON.parse(reply.body) as TestHarnessCommand;
                if (command.operation === 'session.open') {
                  await host.settleHarness(bindings, command, {
                    maxActiveTurns: command.body.maxActiveTurns,
                    nativeHandleDigest: null,
                    nativeHandleState: 'pending',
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
                    nativeHandleDigest: null,
                    nativeHandleState: 'pending',
                    state: 'started',
                  });
                  launched.resolve({ lineage, token });
                  await allowCompletion.promise;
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
                    nativeHandleDigest: null,
                    nativeHandleState: 'pending',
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

      const pending = productOwners.startProductTurn({
        coreDb,
        store,
        snapshot: configManager.current(),
        turnExecutor: runtime.turnExecutor,
        workerPlacement: 'remote',
        triggerActor: { kind: 'user', id: userId },
        requestActor: { kind: 'local', userId },
        providerCredentialResolver: () => null,
        reservedTurnId: turnId,
        input: { workspaceId, threadId, requestId, input: text, agentId: manifest.id },
        commandReceipt: {
          command: 'task.start',
          requestId,
          scope,
          key: commandRequestKey('task.start', requestId, scope),
          responseKind: 'turn',
          inputHash: commandInputHash({ input: text }),
          createdAt,
          expiresAt: commandRequestExpiresAt(createdAt),
        },
      });
      void pending.catch(() => undefined);

      try {
        const command = await Promise.race([
          joined.promise,
          pending.then(() => {
            throw new Error('The Turn ended before the original Native reservation was observed.');
          }),
        ]);
        const atJoin = cut();
        const members = readTestEvidence(
          coreDb,
          (sqlite) =>
            sqlite
              .prepare(
                `SELECT participant_id AS id, state, run_occurrence_id AS run,
        sandbox_incarnation AS incarnation, original_launch_ref AS launch
        FROM sandbox_participants WHERE turn_id=? ORDER BY participant_id`
              )
              .all(turnId) as {
              id: string;
              state: string;
              run: string;
              incarnation: string;
              launch: string;
            }[]
        );
        expect(members).toMatchObject([{ state: 'claimed', launch: command.operationId }]);
        const [claim] = members;
        expect.soft(atJoin).toMatchObject({
          turn: { status: 'Queued' },
          t1: null,
          agent: { state: 'Active', active_turn_id: turnId },
        });
        expect(bindings).toBeDefined();
        if (atJoin.turn.status === 'Queued') {
          const reply = await host.harnessPoll(bindings!, {
            schemaVersion: 2,
            releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
            harnesses: [
              {
                harnessInstanceId: command.harnessInstanceId,
                nextSequence: command.sequence,
              },
            ],
          });
          expect(reply).toEqual({ status: 204, body: '' });
          expect(cut()).toEqual(atJoin);
        }

        allowHarnessPoll = true;
        releaseJoin.resolve();
        const live = await Promise.race([
          launched.promise,
          pending.then(() => {
            throw new Error('The original reservation never reached the Host.');
          }),
        ]);
        const running = cut();
        expect(running.t1).toMatchObject({ edgeId: 'T1', committedState: 'Running' });
        expect.soft(running.thread).toBe(claim!.run);
        expect.soft(JSON.parse(running.t1!.intentJson)).toMatchObject({
          sandboxParticipantId: claim!.id,
          sandboxAdmission: { attemptId: claim!.run, incarnationId: claim!.incarnation, turnId },
        });
        expect(live.lineage).toMatchObject({ workspaceId, threadId, turnId });
        expect(attempts.listSchedulerExecutionAttemptsByTurnId(coreDb, turnId)).toMatchObject([
          { attemptId: claim!.run },
        ]);

        allowCompletion.resolve();
        expect((await pending).turn.status).toBe('completed');
        expect(readOriginal(running.t1!.originalKey)).toEqual(running.t1);
      } finally {
        allowHarnessPoll = true;
        releaseJoin.resolve();
        allowCompletion.resolve();
        await pending.catch(() => undefined);
        stopped = true;
        await loop.catch(() => undefined);
        queueSpy.mockRestore();
        await host.disconnect().catch(() => undefined);
        await transport.close().catch(() => undefined);
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
      }
    },
    120_000
  );
});
