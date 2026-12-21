import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { createApp } from '../app.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import * as operationAuthorizer from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  openAdmittedTestNanoHost,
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
  testNanoHostConfig,
} from '../test-support/nanohost-peer.js';
import { createNativeFactoryCoreDb } from '../test-support/native-factory-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import * as attempts from './execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempts.js';
import { createNanoHostSessionDispatch } from './nanohost-session-dispatch.js';
import { admitCoreScheduler } from './scheduler-admission-operations.js';
import { stageSchedulerStartInput } from './scheduler-input-staging.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { WorkerControlGateway } from './worker-control-gateway.js';

const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('worker preparation acceptance before effect-capable materialization', () => {
  it('records possible preparation acceptance before effect-capable materialization', async () => {
    let testFinished = false;
    onTestFinished(() => {
      testFinished = true;
    });

    const coreDb = await createNativeFactoryCoreDb('openkit-prep-before-effect-');
    createdRoots.push(coreDb.dataRoot);
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    const ownerUserId = ensureLocalUser(coreDb);
    await createDemoStore({ dataRoot: coreDb.dataRoot });
    await shutdownControlStoreWorkerClient();
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    await shutdownControlStoreWorkerClient();
    const store = new FsStore({ dataRoot: coreDb.dataRoot });

    const nanohostConfig = testNanoHostConfig(coreDb.dataRoot);
    const serverConfigRoot = join(coreDb.dataRoot, 'config');
    mkdirSync(serverConfigRoot, { recursive: true });
    writeFileSync(
      join(serverConfigRoot, 'server.jsonc'),
      JSON.stringify({ schemaVersion: 1, mode: 'local', nanohost: nanohostConfig }, null, 2)
    );

    const agentSetup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const storage = await openAdmittedTestNanoHost(coreDb);
    const fileAdmission = new FileStorageAdmission(coreDb.dataRoot, () => 0n);
    const configManager = createRuntimeConfigManager({
      dataRoot: coreDb.dataRoot,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        dataRoot: coreDb.dataRoot,
        agentManifests: [agentSetup.manifest],
        gatewayConfig: createTestGatewayConfig(),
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
    const runtime = createConfiguredWorkerLifecycleRuntime({
      nanoHostRecovery: testNanoHostRecoveryJoins(storage),
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      fileAdmission,
      coreDb,
      store,
      readRuntimeConfig: () => configManager.current(),
      env: {},
      workerControlGateway: new WorkerControlGateway(),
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
      fileAdmission,
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      runtimeConfigManager: configManager,
    });
    runtime.executionReconciler.stop();
    const transport = await serveTestNanoHostTransport(app);
    const secret = await enrollTestNanoHost(storage.value, nanohostConfig, ownerUserId);
    const host = await connectTestNanoHost({ transport, secret });
    await host.open();

    const requestId = '00000000-0000-4000-8000-000000000270';
    const workerRequest = 'Prepare worker context before external image acquisition';
    const turn = await store.createTurn(
      workspaceId,
      threadId,
      workerRequest,
      { kind: 'user', id: ownerUserId },
      null,
      {
        status: 'pending',
        agentId: agentSetup.manifest.id,
        executorKind: 'worker',
        triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
      }
    );
    const launchId = testEntityId('launch', `as_prep_before_effect_${turn.id}`);
    const attemptId = testEntityId('attempt', `lease_${turn.id}`);
    const sandboxBindingRef = `lease-binding:${turn.id}`;
    const inputRef = await stageSchedulerStartInput(
      coreDb.dataRoot,
      { workspaceId, threadId, turnId: turn.id },
      requestId,
      workerRequest
    );
    const queued = await admitCoreScheduler(coreDb, {
      mode: 'create',
      entry: {
        backendId: 'nanohost',
        queueEntryId: `queue_${turn.id}`,
        requestId,
        requestedAgentId: agentSetup.manifest.id,
        timestamp: new Date().toISOString(),
        triggerActor: { kind: 'user', id: ownerUserId },
        workspaceId,
        threadId,
        turnId: turn.id,
        inputRef,
      },
    });
    if (queued.kind !== 'queue') throw new Error('Expected preparation queue entry.');
    await createSchedulerExecutionAttemptAsync(coreDb, {
      entry: queued.entry,
      attemptId,
      preparationInput: { turnInput: workerRequest },
      now: () => new Date().toISOString(),
    });
    await bindSchedulerExecutionAttemptSession(coreDb, {
      attemptId,
      launchId,
      now: () => new Date().toISOString(),
    });
    await finalizeSchedulerExecutionAttemptInput(coreDb, {
      attemptId,
      inputRef: `aepsnap_${turn.id}_${launchId}`,
      bindingRef: sandboxBindingRef,
      now: () => new Date().toISOString(),
    });

    const observations: Array<() => void> = [];
    const effects: string[] = [];
    const answered = new Set<string>();
    const report = (status: HostObjectStatus) => host.exchange([status]);
    let done = false;
    let failure: unknown;

    const running = withWorkerWorkspaceMembership(
      coreDb,
      { mode: 'workspace', workspaceId, memberUserIds: [ownerUserId] },
      () =>
        runtime.turnExecutor.startTurn(store, turn.id, workerRequest, {
          attemptId,
          launchId,
          agentSetup,
          requestId,
          sandboxBindingRef,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        })
    )
      .catch((error: unknown) => {
        failure = error;
      })
      .finally(() => {
        done = true;
      });

    try {
      while (!done && !testFinished) {
        await host.exchange();
        for (const object of host.desired) {
          const key = `${object.id}\u0000${object.want}`;
          if (answered.has(key)) continue;
          answered.add(key);
          if (object.kind === 'image' && object.want === 'run') {
            effects.push(object.spec.operation === 'acquire' ? 'image.acquire' : 'image.inspect');
            const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
            const authority = operationAuthorizer.currentWorkerLineageWorkspaceAuthority(
              coreDb,
              {
                launchId,
                packageSnapshotId: attempt.inputRef!,
                threadId,
                turnId: turn.id,
                workspaceId,
                triggerActor: turn.triggerActor,
              },
              'runtime.launch',
              true
            );
            observations.push(() => {
              expect(attempt).toMatchObject({
                phase: 'open',
                disposition: 'unknown',
                launchId,
                inputRef: `aepsnap_${turn.id}_${launchId}`,
              });
              expect(attempt.operationId).toEqual(expect.any(String));
              expect(attempt.preparationInputJson).toEqual(expect.any(String));
              expect(authority).toBeTruthy();
            });
            await report({
              id: object.id,
              kind: 'image',
              phase: 'failed',
              attempt: 1,
              cause: 'effect_failed',
              residue: 'none',
              detail: {
                message: 'Controlled image acquisition refusal at the external Native boundary.',
              },
            });
          }
        }
        if (!done) await Promise.race([running, delay(5)]);
      }

      await running;
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('NanoHost effect failed: effect_failed.');
      expect(effects).toEqual(['image.acquire']);
      expect(observations).toHaveLength(1);
      observations[0]!();
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).operationId).toEqual(
        expect.any(String)
      );
    } finally {
      await host.disconnect().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
    }
  }, 60_000);
});
