import { mkdtempSync, rmSync } from 'node:fs';
import type { ClientHttp2Session } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { commandRequestExpiresAt, commandRequestKey } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import type * as harnessRecords from '../runtime/nanohost-harness.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target.js';
import * as productOwners from '../runtime/product-turn-start.js';
import { getWorkerStorageBindingForSandbox } from '../runtime/worker-storage-bindings.js';
import {
  currentAdmittedTestNanoHostOwner,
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
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import {
  postStockNanoHost,
  withStockNanoHostStopPeer,
} from '../test-support/stock-nanohost-peer.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { openCoreDb, openWorkspaceReadDb } from './db.js';
import { ensureLayout } from './fs-layout.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from './lifecycle-commit-p03.js';
import { applyMigrations } from './migrate.js';
import { retainedTurnAgent } from './workspace-agent-native.js';

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { nativeCommitWorker } = await import('../test-support/control-native-transport.js');
  return { ...actual, Worker: nativeCommitWorker(actual.Worker) };
});

const fixtureDatabases: ReturnType<typeof openCoreDb>[] = [];
afterAll(() => {
  for (const coreDb of fixtureDatabases.splice(0)) {
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(coreDb.dataRoot, { recursive: true, force: true });
  }
});

async function createFactoryCoreDb() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-turn-executor-factory-'));
  ensureLayout(dataRoot);
  const coreDb = openCoreDb(dataRoot);
  fixtureDatabases.push(coreDb);
  applyMigrations(coreDb);
  // Image evidence is retained by the admitted NanoHost file; the retired Core table is absent.
  for (const adapter of ['codex', 'pi', 'opencode'])
    await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup({ adapter }).manifest);
  for (const digit of ['1', '2', '3', '4', '5', '6', '7', 'a', 'f'])
    await admitTestNativeEnvironmentForRoot(
      coreDb,
      createTestAgentSetup({ imageRef: `sha256:${digit.repeat(64)}` }).manifest
    );
  return coreDb;
}

describe('desired-settle S6 bridge order', () => {
  async function settleBridgeOrder(bridgeCut: 'early' | 'releasing') {
    const modeled = await import('../test-support/modeled-nanohost-exchange.js');
    const witness = await import('../test-support/desired-settle-witness-modeled.js');
    let peerSession:
      | {
          dispatch: import('../runtime/nanohost-session-dispatch.js').NanoHostSessionDispatch;
          client: ClientHttp2Session;
          connectionId: string;
        }
      | undefined;
    const currentPeer = () => {
      if (!peerSession) throw new Error('Stock peer has not authenticated.');
      return peerSession;
    };
    const replace = vi
      .spyOn(modeled, 'createRealBackedModeledNanoHostExchange')
      .mockImplementation((config) =>
        witness.createRealBackedModeledNanoHostExchange(config, () => currentPeer().connectionId)
      );
    (globalThis as { reviewBridgeCut?: 'early' | 'releasing' }).reviewBridgeCut = bridgeCut;
    onTestFinished(() => {
      replace.mockRestore();
      delete (globalThis as { reviewBridgeCut?: 'early' | 'releasing' }).reviewBridgeCut;
    });
    const coreDb = await createFactoryCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const userId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    const scope = { workspaceId, threadId, actorId: userId };
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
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
    const joined = Promise.withResolvers<harnessRecords.NanoHostHarnessCommand>();
    const release = Promise.withResolvers<void>();
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      shareDesiredLifecycle: true,
      readIdlePeer: currentPeer,
      readRuntimeConfig: () => snapshot,
      afterHarnessQueue: async (command) => {
        if (command.operation !== 'session.open') return;
        joined.resolve(command);
        await release.promise;
      },
    });
    onTestFinished(() => native.restore());
    {
      // The peer authenticates on the fixture's own NanoHost opening. Opening another one here
      // would leave the Core exchange on an opening with no live Host connection.
      const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
      const read = await owner.readRuntimeTarget('target_local');
      const target = read.state === 'ready' ? read.value : null;
      if (!target?.physicalEpoch) throw new Error('Missing original Host readiness.');
      const ready = Promise.withResolvers<ClientHttp2Session>();
      const finish = Promise.withResolvers<void>();
      const peer = withStockNanoHostStopPeer(
        coreDb,
        { ...target, physicalEpoch: target.physicalEpoch },
        async (dispatch, client, _reconnect, authenticatedId) => {
          if (!authenticatedId) throw new Error('Missing stock peer connection ID.');
          peerSession = { dispatch, client, connectionId: authenticatedId };
          ready.resolve(client);
          await finish.promise;
        },
        {
          liveMounts: [],
          slotCount: target.slotCount,
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          nativeHarnessLifecycle: owner.harnessTurnLifecycle,
          harnessCommandDispatched: native.runtime.acceptNanoHostHarnessCommand,
          harnessResultSettled: native.runtime.acceptNanoHostHarnessResult,
          harnessCommandDeliveryFailed: native.runtime.failNanoHostHarnessDelivery,
        }
      );
      void peer.catch(ready.reject);
      onTestFinished(async () => {
        finish.resolve();
        await peer;
      });
      await ready.promise;
    }
    const turnId = testEntityId('tu', 'original-t1-placement-ordered');
    const requestId = testEntityId('tu', 'original-t1-command-ordered').slice(3);
    let published = false;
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
    const readOriginal = (key: string) => {
      const reader = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
      try {
        return readDurableOriginalCommitByKey(reader.sqlite, key);
      } finally {
        reader.sqlite.close();
      }
    };
    try {
      const command = await Promise.race([
        joined.promise,
        pending.then(() => {
          throw new Error('The Turn ended before the original Native reservation was observed.');
        }),
      ]);
      const atJoin = cut();
      const members = readAdmittedTestNanoHost(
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
      if (atJoin.turn.status === 'Queued') {
        const { sandbox, target, storage } = readAdmittedTestNanoHost(coreDb, (sqlite) => {
          const sandbox = sqlite
            .prepare(`SELECT runtime_target_id AS targetId, sandbox_binding_ref AS binding,
            sandbox_integration_binding_ref AS integration FROM sandbox_runtime_records WHERE sandbox_runtime_id=?`)
            .get(claim!.incarnation) as {
            targetId: string;
            binding: string;
            integration: string;
          };
          return {
            sandbox,
            target: getNanoHostRuntimeTarget({ sqlite }, sandbox.targetId),
            storage: getWorkerStorageBindingForSandbox(
              { sqlite },
              { sandboxBindingRef: sandbox.binding }
            ),
          };
        });
        if (!target?.physicalEpoch || !storage)
          throw new Error('Missing original Host or Volume readback.');
        const pollPeer = currentPeer().client;
        if (!pollPeer) throw new Error('Missing original Host poll connection.');
        const reply = await postStockNanoHost(
          pollPeer,
          '/worker-control/harness/poll',
          {
            schemaVersion: 2,
            releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
            harnesses: [
              {
                harnessInstanceId: command.harnessInstanceId,
                nextSequence: command.sequence,
              },
            ],
          },
          {
            'x-openkit-integration-binding': sandbox.integration,
            'x-openkit-sandbox-binding': sandbox.binding,
          }
        );
        expect(reply).toEqual({ status: 204, body: '' });
        expect(cut()).toEqual(atJoin);
      }
      release.resolve();
      await Promise.race([
        native.executionFor(turnId).launched.promise,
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
      expect(native.executor.nativeLineage).toMatchObject({ workspaceId, threadId, turnId });
      expect(attempts.listSchedulerExecutionAttemptsByTurnId(coreDb, turnId)).toMatchObject([
        { attemptId: claim!.run },
      ]);
      native.executionFor(turnId).completion.resolve();
      expect((await pending).turn.status).toBe('completed');
      expect(readOriginal(running.t1!.originalKey)).toEqual(running.t1);
    } finally {
      release.resolve();
      if (published) native.executionFor(turnId).completion.resolve();
      await pending.catch(() => undefined);
    }
  }

  it('S6 an exact Stop at bridge close still lets the required Delete settle', async () => {
    await settleBridgeOrder('early');
  }, 120_000);

  it('S6 a releasing report at bridge close still lets the required Delete settle', async () => {
    await settleBridgeOrder('releasing');
  }, 120_000);
});
